#!/usr/bin/env bash
# homeline phase3 — Docker sticky gateways (JP/KR/US/RU/TH + UK/HK if candidates exist)
# Runs ON the Sydney VPS after phase1/phase2. Idempotent, does NOT touch x-ui.
#   1. fetch gateway-v2 Dockerfile/entrypoint/scan.sh templates into gateways/
#      (compose uses `build: .`, Dockerfile COPYs entrypoint.sh + scan.sh)
#   2. pick one TCP VPN Gate candidate per country (skip public-vpn/SoftEther),
#      write gateways/<cc>/client.ovpn + auth.txt (vpn/vpn); keep existing valid
#      client.ovpn unless FORCE=1 (sticky). Countries with no candidate are
#      skipped and their service is not started.
#   3. docker compose up -d --build <services with ovpn> (fallback: docker
#      build/run replicating compose if the compose plugin is absent)
#   4. verify each gateway SOCKS exit via ip-api; restart homeline-refresh so
#      the Docker sticky line enters the Mihomo fallback; recheck 5-country
#      local SOCKS exits. Secrets are never printed.
set -uo pipefail

BASE="${HOMELINE_DIR:-/opt/homeline}"
GW="$BASE/gateways"
RAW="https://raw.githubusercontent.com/free-dam-man/homeline-residential-exit-skill/main"
FORCE="${FORCE:-0}"
log() { echo "[phase3] $*"; }
SUDO=""; [ "$(id -u)" -ne 0 ] && SUDO="sudo"

[ -f "$GW/docker-compose.yml" ] || { echo "missing $GW/docker-compose.yml (run phase2 first)"; exit 1; }
command -v docker >/dev/null 2>&1 || { echo "docker missing (run phase1 first)"; exit 1; }
log "start $(date -Is) host=$(hostname) force=${FORCE}"

# --- 1. gateway templates (names must match compose build:. + Dockerfile COPY) ---
fetch_tpl() { # $1=upstream template path  $2=dest filename  $3=mode
  local tmp; tmp="$(mktemp)"
  if curl -fsSL --retry 3 -o "$tmp" "$RAW/$1"; then
    $SUDO install -m "$3" "$tmp" "$GW/$2" && log "template $2 ok"
  elif [ -f "$GW/$2" ]; then
    log "WARN fetch $1 failed, keeping existing $2"
  else
    echo "fetch $1 failed and $GW/$2 absent, abort"; rm -f "$tmp"; exit 1
  fi
  rm -f "$tmp"
}
fetch_tpl templates/gateway-v2.Dockerfile.example     Dockerfile    0644
fetch_tpl templates/gateway-v2-entrypoint.sh.example  entrypoint.sh 0755
fetch_tpl templates/scan.sh.example                   scan.sh       0755
# sanity: Dockerfile must COPY the files we just placed
grep -q 'COPY entrypoint.sh' "$GW/Dockerfile" && grep -q 'COPY scan.sh' "$GW/Dockerfile" \
  || log "WARN Dockerfile COPY lines differ from expectation, check $GW/Dockerfile"

# --- 2. pick candidates + write client.ovpn/auth.txt (python, stdlib only) ---
# Prints one line per country: CC<TAB>service<TAB>gw_port<TAB>status
# status: kept|picked|none   (service/port parsed from docker-compose.yml)
PICK_OUT="$($SUDO python3 - "$BASE" "$FORCE" <<'PY'
import base64, csv, io, os, re, sys, urllib.request

base, force = sys.argv[1], sys.argv[2] == "1"
gw = os.path.join(base, "gateways")
compose = open(os.path.join(gw, "docker-compose.yml"), encoding="utf-8").read()

# parse services: name -> (cc, host socks port) from compose blocks
services = {}
for m in re.finditer(r"^  ([\w-]+):\n((?:    .*\n?)+)", compose, re.M):
    name, block = m.group(1), m.group(2)
    vol = re.search(r"-\s*\./([a-z]{2}):/vpn", block)
    port = re.search(r'127\.0\.0\.1:(\d+):1080', block)
    if vol and port:
        services[vol.group(1).upper()] = (name, int(port.group(1)))

COUNTRIES = ["JP", "KR", "US", "UK", "HK", "RU", "TH"]  # UK/HK often have no candidate
need = []
for cc in COUNTRIES:
    cdir = os.path.join(gw, cc.lower())
    os.makedirs(cdir, exist_ok=True)
    with open(os.path.join(cdir, "auth.txt"), "w") as f:
        f.write("vpn\nvpn\n")
    os.chmod(os.path.join(cdir, "auth.txt"), 0o600)
    ovpn_path = os.path.join(cdir, "client.ovpn")
    valid = False
    if os.path.exists(ovpn_path):
        txt = open(ovpn_path, encoding="utf-8", errors="ignore").read()
        valid = bool(re.search(r"^remote\s+\S+", txt, re.M)) and "placeholder" not in txt
    if valid and not force:
        svc, port = services.get(cc, ("hl-gw-" + cc.lower(), 0))
        print(f"{cc}\t{svc}\t{port}\tkept")
    else:
        need.append(cc)

if need:
    req = urllib.request.Request("https://www.vpngate.net/api/iphone/",
                                 headers={"User-Agent": "homeline-phase3"})
    raw = urllib.request.urlopen(req, timeout=60).read().decode("utf-8", "ignore")
    lines = [l for l in raw.splitlines() if l and not l.startswith("*")]
    if lines and lines[0].startswith("#"):
        lines[0] = lines[0][1:]
    rows = list(csv.DictReader(io.StringIO("\n".join(lines))))
    for cc in need:
        cands = []
        for r in rows:
            if (r.get("CountryShort") or "").upper() != cc:
                continue
            host = (r.get("HostName") or "").lower()
            ip = r.get("IP") or ""
            if host.startswith("public-vpn") or ip.startswith("219.100.37."):
                continue  # SoftEther operator space, not volunteer home
            try:
                ovpn = base64.b64decode(r["OpenVPN_ConfigData_Base64"]).decode("utf-8", "ignore")
            except Exception:
                continue
            if not re.search(r"^proto\s+tcp", ovpn, re.M):
                continue  # TCP only
            remote = re.search(r"^remote\s+(\S+)", ovpn, re.M)
            if not remote or remote.group(1).lower().startswith("public-vpn"):
                continue
            try:
                ping = int(r.get("Ping") or 99999)
            except ValueError:
                ping = 99999
            try:
                speed = int(r.get("Speed") or 0)
            except ValueError:
                speed = 0
            cands.append((ping, -speed, ovpn))
        svc, port = services.get(cc, ("hl-gw-" + cc.lower(), 0))
        if not cands:
            print(f"{cc}\t{svc}\t{port}\tnone")
            continue
        cands.sort(key=lambda x: (x[0], x[1]))  # lowest handshake ping first
        path = os.path.join(gw, cc.lower(), "client.ovpn")
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w") as f:
            f.write(cands[0][2])
        os.chmod(path, 0o600)
        print(f"{cc}\t{svc}\t{port}\tpicked")
PY
)" || { echo "candidate picker failed"; exit 1; }
echo "$PICK_OUT" | while IFS=$'\t' read -r cc svc port status; do
  log "candidate ${cc}: service=${svc} gw_socks=127.0.0.1:${port} status=${status}"
done

START_SVCS=()
declare -A GW_PORT=()
while IFS=$'\t' read -r cc svc port status; do
  [ -n "$cc" ] || continue
  GW_PORT[$cc]="$port"
  [ "$status" != "none" ] && START_SVCS+=("$svc")
done <<< "$PICK_OUT"
[ "${#START_SVCS[@]}" -gt 0 ] || { echo "no country has a candidate, nothing to start"; exit 1; }
log "starting services: ${START_SVCS[*]} (countries without candidate skipped)"

# --- 3. build + start only services that have a real ovpn ---
if $SUDO docker compose version >/dev/null 2>&1; then
  (cd "$GW" && $SUDO docker compose up -d --build "${START_SVCS[@]}") \
    || { echo "docker compose up failed"; exit 1; }
else
  log "compose plugin absent, fallback to docker build/run (same params as compose)"
  $SUDO docker build -t hl-gateway "$GW" || { echo "docker build failed"; exit 1; }
  # gate creds live in compose environment; read without printing
  read -r GATE_USER GATE_PASS <<< "$($SUDO python3 - "$GW/docker-compose.yml" <<'PY'
import re, sys
t = open(sys.argv[1], encoding="utf-8").read()
u = re.search(r'GATE_USER:\s*"?([^"\n]+)"?', t)
p = re.search(r'GATE_PASS:\s*"?([^"\n]+)"?', t)
print((u.group(1) if u else "") + " " + (p.group(1) if p else ""))
PY
)"
  [ -n "${GATE_USER:-}" ] && [ -n "${GATE_PASS:-}" ] || { echo "gate creds not found in compose"; exit 1; }
  while IFS=$'\t' read -r cc svc port status; do
    [ "$status" = "none" ] && continue
    $SUDO docker rm -f "$svc" >/dev/null 2>&1 || true
    $SUDO docker run -d --name "$svc" --restart unless-stopped \
      --cap-add NET_ADMIN --device /dev/net/tun:/dev/net/tun --dns 8.8.8.8 \
      --memory 64m -e GATE_USER="$GATE_USER" -e GATE_PASS="$GATE_PASS" \
      -v "$GW/${cc,,}:/vpn:ro" -p "127.0.0.1:${port}:1080" hl-gateway >/dev/null \
      && log "started $svc (fallback run)" || log "WARN start $svc failed"
  done <<< "$PICK_OUT"
  unset GATE_USER GATE_PASS
fi
$SUDO docker ps --format '{{.Names}} {{.Status}} {{.Ports}}' | grep -E 'hl-gw-' || true

# --- creds for SOCKS checks: homeline.env first, else private/state.json ---
read -r CK_USER CK_PASS <<< "$($SUDO python3 - "$BASE" <<'PY'
import json, os, sys
base = sys.argv[1]
user = pw = ""
env = os.path.join(base, "homeline.env")
if os.path.exists(env):
    for line in open(env, encoding="utf-8"):
        if line.startswith("HOMELINE_DOCKER_GW_USER="):
            user = line.split("=", 1)[1].strip()
        elif line.startswith("HOMELINE_DOCKER_GW_PASS="):
            pw = line.split("=", 1)[1].strip()
if not user or not pw:
    try:
        st = json.load(open(os.path.join(base, "private", "state.json")))
        user, pw = st.get("gate_user", ""), st.get("gate_pass", "")
    except Exception:
        pass
print(user + " " + pw)
PY
)"

# curl via SOCKS with creds passed on stdin config (not argv, not printed)
socks_ipapi() { # $1=port $2=user $3=pass(may be empty)
  if [ -n "${2:-}" ]; then
    printf 'socks5-hostname = "%s:%s@127.0.0.1:%s"\n' "$2" "$3" "$1" \
      | curl -s -m 15 -K - "http://ip-api.com/json?fields=status,countryCode,city,isp,as,hosting,proxy,query" 2>/dev/null
  else
    curl -s -m 15 --socks5-hostname "127.0.0.1:$1" \
      "http://ip-api.com/json?fields=status,countryCode,city,isp,as,hosting,proxy,query" 2>/dev/null
  fi
}
fmt_ipapi() { # stdin json -> one line, or empty
  python3 -c 'import json,sys
try:
    d=json.load(sys.stdin)
    print("%s %s %s %s hosting=%s proxy=%s ip=%s"%(d.get("countryCode"),d.get("city"),d.get("isp"),d.get("as"),d.get("hosting"),d.get("proxy"),d.get("query"))) if d.get("status")=="success" else print("")
except Exception:
    print("")'
}

# --- 4. wait up to ~60s, verify each started gateway exit country ---
log "waiting for gateways (poll up to 60s)"
PASS=0
declare -A GW_OK=()
for attempt in 1 2 3 4 5 6; do
  sleep 10
  while IFS=$'\t' read -r cc svc port status; do
    [ "$status" = "none" ] && continue
    [ -n "${GW_OK[$cc]:-}" ] && continue
    out="$(socks_ipapi "$port" "$CK_USER" "$CK_PASS" | fmt_ipapi)"
    if [ -n "$out" ]; then
      GW_OK[$cc]=1
      if [ "${out%% *}" = "$cc" ]; then
        log "gateway ${cc} PASS exit: ${out}"; PASS=$((PASS+1))
      else
        log "gateway ${cc} MISMATCH want=${cc} exit: ${out}"
      fi
    fi
  done <<< "$PICK_OUT"
  [ "${#GW_OK[@]}" -ge "${#START_SVCS[@]}" ] && break
  log "  attempt ${attempt}: ${#GW_OK[@]}/${#START_SVCS[@]} gateways answering"
done
while IFS=$'\t' read -r cc svc port status; do
  if [ "$status" = "none" ]; then
    log "gateway ${cc} SKIP (no candidate this round)"
  elif [ -z "${GW_OK[$cc]:-}" ]; then
    log "gateway ${cc} FAIL (no exit via 127.0.0.1:${port} in 60s; check: docker logs ${svc})"
  fi
done <<< "$PICK_OUT"
unset CK_USER CK_PASS

# --- 5. restart refresh so Docker sticky enters fallback, recheck local SOCKS ---
if systemctl list-unit-files homeline-refresh.service >/dev/null 2>&1 \
   && systemctl cat homeline-refresh.service >/dev/null 2>&1; then
  $SUDO systemctl restart homeline-refresh && log "homeline-refresh restarted"
else
  log "WARN homeline-refresh.service not found, skip restart (refresh manually)"
fi
sleep 20

# seven-country Mihomo local SOCKS ports from homeline.env (fallback defaults)
read -r P_JP P_KR P_US P_UK P_HK P_RU P_TH <<< "$($SUDO python3 - "$BASE" <<'PY'
import json, os, sys
ports = {"JP": 21080, "KR": 28084, "US": 28085, "UK": 28086, "HK": 28087, "RU": 28088, "TH": 28089}
env = os.path.join(sys.argv[1], "homeline.env")
if os.path.exists(env):
    for line in open(env, encoding="utf-8"):
        if line.startswith("HOMELINE_COUNTRY_SOCKS="):
            try:
                ports.update(json.loads(line.split("=", 1)[1].strip()))
            except Exception:
                pass
print(" ".join(str(ports[c]) for c in ["JP", "KR", "US", "UK", "HK", "RU", "TH"]))
PY
)"
log "recheck seven-country local SOCKS exits $(date -Is)"
for pair in "JP:$P_JP" "KR:$P_KR" "US:$P_US" "UK:$P_UK" "HK:$P_HK" "RU:$P_RU" "TH:$P_TH"; do
  cc="${pair%%:*}"; port="${pair##*:}"
  out="$(socks_ipapi "$port" "" "" | fmt_ipapi)"
  if [ -n "$out" ]; then log "local ${cc} (127.0.0.1:${port}) exit: ${out}"
  else log "local ${cc} (127.0.0.1:${port}) no exit (pool empty or still warming)"; fi
done

log "x-ui untouched check:"; ss -lnt | grep -E ':(443|2096|8443|8463)\b' || true
log "done gateway_pass=${PASS}/${#START_SVCS[@]}"
[ "$PASS" -gt 0 ]
