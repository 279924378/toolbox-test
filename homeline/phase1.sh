#!/usr/bin/env bash
# homeline phase1 — Sydney EC2 (Ubuntu 24.04 x86_64, ~909MB RAM, ~3.2G disk free)
# Idempotent. Does NOT touch x-ui (443/2096/8443-8463) or any existing service.
# Steps: 1G swap -> Docker (official apt repo) -> Mihomo v1.19.34 -> Xray v26.11.9
#        -> /opt/homeline + refresh_pool.py + homeline.env -> refresh --dry-run
set -euo pipefail

MIHOMO_VER="v1.19.34"
MIHOMO_ASSET="mihomo-linux-amd64-compatible-${MIHOMO_VER}.gz"
XRAY_VER="v26.11.9"
BASE="/opt/homeline"
RAW="https://raw.githubusercontent.com/free-dam-man/homeline-residential-exit-skill/main"

log() { echo "[phase1] $*"; }
SUDO=""; [ "$(id -u)" -ne 0 ] && SUDO="sudo"

log "start $(date -Is) host=$(hostname) arch=$(uname -m)"
[ "$(uname -m)" = "x86_64" ] || { echo "arch not x86_64, abort"; exit 1; }
[ -e /dev/net/tun ] || { echo "TUN missing, abort"; exit 1; }
df -h / | tail -1; free -m | head -2

# --- 1. swap 1G (new file only; skip if any swap already active) ---
log "step1 swap"
if [ "$(swapon --show --noheadings | wc -l)" -eq 0 ]; then
  if [ ! -f /swapfile-homeline ]; then
    $SUDO fallocate -l 1G /swapfile-homeline || $SUDO dd if=/dev/zero of=/swapfile-homeline bs=1M count=1024 status=none
    $SUDO chmod 600 /swapfile-homeline
    $SUDO mkswap /swapfile-homeline >/dev/null
  fi
  $SUDO swapon /swapfile-homeline
  grep -q '/swapfile-homeline' /etc/fstab || echo '/swapfile-homeline none swap sw 0 0' | $SUDO tee -a /etc/fstab >/dev/null
else
  log "swap already active, skip"
fi
free -m | head -3

# --- 2. Docker via official apt repository (no curl|bash) ---
log "step2 docker"
if command -v docker >/dev/null 2>&1; then
  log "docker present: $(docker --version), skip install"
else
  $SUDO apt-get update -qq
  $SUDO apt-get install -y -qq ca-certificates curl gnupg unzip >/dev/null
  $SUDO install -m 0755 -d /etc/apt/keyrings
  if [ ! -f /etc/apt/keyrings/docker.asc ]; then
    curl -fsSL https://download.docker.com/linux/ubuntu/gpg | $SUDO tee /etc/apt/keyrings/docker.asc >/dev/null
    $SUDO chmod a+r /etc/apt/keyrings/docker.asc
  fi
  CODENAME="$(. /etc/os-release && echo "$VERSION_CODENAME")"
  echo "deb [arch=amd64 signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu ${CODENAME} stable" \
    | $SUDO tee /etc/apt/sources.list.d/docker.list >/dev/null
  $SUDO apt-get update -qq
  # engine + cli + containerd only (skip buildx/compose plugins to save disk)
  $SUDO DEBIAN_FRONTEND=noninteractive apt-get install -y -qq docker-ce docker-ce-cli containerd.io >/dev/null
  $SUDO systemctl enable --now docker >/dev/null 2>&1 || true
  log "docker installed: $(docker --version)"
fi
$SUDO docker info --format 'docker server {{.ServerVersion}}' 2>/dev/null || log "WARN docker daemon not responding yet"

# --- 3. Mihomo (pinned; >=1.19.34 for type: openvpn) ---
log "step3 mihomo ${MIHOMO_VER}"
if [ -x /usr/local/bin/mihomo ] && /usr/local/bin/mihomo -v 2>/dev/null | grep -q "${MIHOMO_VER#v}"; then
  log "mihomo already ${MIHOMO_VER}, skip"
else
  TMP="$(mktemp -d)"
  curl -fsSL --retry 3 -o "$TMP/mihomo.gz" \
    "https://github.com/MetaCubeX/mihomo/releases/download/${MIHOMO_VER}/${MIHOMO_ASSET}"
  gunzip -f "$TMP/mihomo.gz"
  $SUDO install -m 0755 "$TMP/mihomo" /usr/local/bin/mihomo
  rm -rf "$TMP"
fi
/usr/local/bin/mihomo -v | head -1

# --- 4. standalone Xray (pinned; separate from x-ui's xray) ---
log "step4 xray ${XRAY_VER}"
if [ -x /usr/local/bin/xray-homeline ] && /usr/local/bin/xray-homeline version 2>/dev/null | grep -q "${XRAY_VER#v}"; then
  log "xray-homeline already ${XRAY_VER}, skip"
else
  command -v unzip >/dev/null 2>&1 || { $SUDO apt-get update -qq && $SUDO apt-get install -y -qq unzip >/dev/null; }
  TMP="$(mktemp -d)"
  curl -fsSL --retry 3 -o "$TMP/xray.zip" \
    "https://github.com/XTLS/Xray-core/releases/download/${XRAY_VER}/Xray-linux-64.zip"
  (cd "$TMP" && unzip -oq xray.zip xray geoip.dat geosite.dat)
  $SUDO install -m 0755 "$TMP/xray" /usr/local/bin/xray-homeline
  $SUDO mkdir -p /usr/local/share/xray-homeline
  $SUDO install -m 0644 "$TMP/geoip.dat" "$TMP/geosite.dat" /usr/local/share/xray-homeline/
  rm -rf "$TMP"
fi
/usr/local/bin/xray-homeline version | head -1

# --- 5. /opt/homeline + refresh_pool.py + homeline.env ---
log "step5 ${BASE}"
$SUDO mkdir -p "$BASE/logs" "$BASE/gateways"
if [ ! -f "$BASE/refresh_pool.py" ]; then
  curl -fsSL --retry 3 -o /tmp/refresh_pool.py.example "$RAW/templates/refresh_pool.py.example"
  $SUDO install -m 0755 /tmp/refresh_pool.py.example "$BASE/refresh_pool.py"
  log "refresh_pool.py fetched from upstream template"
else
  log "refresh_pool.py exists, keep (delete to refetch)"
fi
# upstream template maps only JP/KR/US/UK/HK; without RU/TH entries their
# candidates are dropped at fetch (measured 2026-12-12). Patch idempotently.
$SUDO python3 - "$BASE/refresh_pool.py" <<'PY'
import sys
path = sys.argv[1]
src = open(path, encoding="utf-8").read()
if '"Russian Federation": "RU"' in src:
    print("[phase1] refresh_pool.py RU/TH mapping already present, skip")
else:
    src = src.replace(
        '    "Hong Kong": "HK", "HK": "HK",\n}',
        '    "Hong Kong": "HK", "HK": "HK",\n'
        '    "Russian Federation": "RU", "Russia": "RU", "RU": "RU",\n'
        '    "Thailand": "TH", "TH": "TH",\n}',
        1,
    )
    src = src.replace(
        '"HK": {"HK"}}',
        '"HK": {"HK"}, "RU": {"RU"}, "TH": {"TH"}}',
        1,
    )
    assert '"Russian Federation": "RU"' in src and '"TH": {"TH"}' in src, \
        "RU/TH patch anchor not found in refresh_pool.py"
    open(path, "w", encoding="utf-8").write(src)
    print("[phase1] refresh_pool.py patched: COUNTRY_MAP + EXPECT_CC RU/TH")
PY
python3 -m py_compile "$BASE/refresh_pool.py" && log "refresh_pool.py syntax OK"

if [ ! -f "$BASE/homeline.env" ]; then
  $SUDO tee "$BASE/homeline.env" >/dev/null <<EOF
HOMELINE_DIR=${BASE}
HOMELINE_RUNTIME=${BASE}/runtime.yaml
HOMELINE_MIHOMO_BIN=/usr/local/bin/mihomo
HOMELINE_CTRL_PORT=29090
HOMELINE_COUNTRY_SOCKS={"JP": 21080, "KR": 28084, "US": 28085, "UK": 28086, "HK": 28087, "RU": 28088, "TH": 28089}
HOMELINE_DOCKER_GWS_FILE=${BASE}/docker_gws.local.json
HOMELINE_DOCKER_GW_USER=
HOMELINE_DOCKER_GW_PASS=
HOMELINE_REFRESH_INTERVAL=900
HOMELINE_SPARSE_INTERVAL=180
HOMELINE_HOT_STANDBY_DEPTH=8
HOMELINE_PRECHECK_TOP=35
HOMELINE_ALLOW_SOFTETHER=0
HOMELINE_CDN_OFFLOAD=0
EOF
  $SUDO chmod 600 "$BASE/homeline.env"
  log "homeline.env written (JP 21080, KR/US/UK/HK/RU/TH 28084-28089)"
else
  log "homeline.env exists, keep"
fi

# --- 6. dry-run: fetch + probe + verify only, writes nothing ---
log "step6 refresh --dry-run (may take several minutes)"
LOG="$BASE/logs/dry-run-$(date +%Y%m%d-%H%M%S).log"
set +e
$SUDO python3 "$BASE/refresh_pool.py" --dry-run 2>&1 | $SUDO tee "$LOG"
RC=${PIPESTATUS[0]}
set -e
log "dry-run exit=${RC} log=${LOG}"
grep -E '\[fetch\]|\[verify\]|PASS|summary' "$LOG" | tail -30 || true

log "done. disk:"; df -h / | tail -1
log "x-ui untouched check:"; ss -lnt | grep -E ':(443|2096|8443|8463)\b' || true
