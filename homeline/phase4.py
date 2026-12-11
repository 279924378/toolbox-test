#!/usr/bin/env python3
"""homeline phase4 — add RU + TH pools to the existing 5-country deployment.

Runs ON the VPS with sudo, after phase1/2/3. Idempotent: existing UUIDs and
Reality keys are reused (only RU/TH UUIDs are added if missing), backups with
a timestamp suffix are taken before any file is rewritten, and the new
7-link subscription is printed at the end for delivery to the owner.
Does NOT touch x-ui.

Layout after phase4:
  client -> VLESS+Reality :18443 (standalone xray-homeline)
         -> per-country user hl-<cc>@hub -> socks outbound 127.0.0.1:<CC_SOCKS>
         -> Mihomo <CC>-HOME fallback (Docker sticky gateway -> OVPN hot pool)
  JP 21080 / KR 28084 / US 28085 / UK 28086 / HK 28087 / RU 28088 / TH 28089
"""
import base64
import json
import os
import shutil
import subprocess
import sys
import time
import urllib.parse
import uuid
from datetime import datetime

BASE = os.environ.get("HOMELINE_DIR", "/opt/homeline")
PRIV = os.path.join(BASE, "private")
STATE = os.path.join(PRIV, "state.json")
ENV_PATH = os.path.join(BASE, "homeline.env")
XRAY_BIN = "/usr/local/bin/xray-homeline"
REALITY_DEST = os.environ.get("HOMELINE_REALITY_DEST", "www.amazon.com:443")
REALITY_SNI = REALITY_DEST.split(":")[0]

COUNTRIES = [  # code, mihomo SOCKS port, docker gateway host port, display name
    ("JP", 21080, 11081, "🇯🇵 日本家宽"),
    ("KR", 28084, 11082, "🇰🇷 韩国家宽"),
    ("US", 28085, 11083, "🇺🇸 美国家宽"),
    ("UK", 28086, 11084, "🇬🇧 英国家宽"),
    ("HK", 28087, 11085, "🇭🇰 香港家宽"),
    ("RU", 28088, 11086, "🇷🇺 俄罗斯家宽"),
    ("TH", 28089, 11087, "🇹🇭 泰国家宽"),
]
NEW = ["RU", "TH"]


def log(msg):
    print(f"[phase4] {msg}", flush=True)


def write600(path, text):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write(text)
    os.chmod(path, 0o600)


def xray_uuid():
    try:
        out = subprocess.run([XRAY_BIN, "uuid"], capture_output=True, text=True, timeout=10)
        u = out.stdout.strip()
        uuid.UUID(u)
        return u
    except Exception:
        return str(uuid.uuid4())


def backup(paths, stamp):
    for p in paths:
        if os.path.exists(p):
            dst = f"{p}.bak-{stamp}"
            shutil.copy2(p, dst)
            os.chmod(dst, 0o600)
            log(f"backup {p} -> {dst}")
        else:
            log(f"backup skip (missing): {p}")


def update_env_socks():
    """Add RU/TH to HOMELINE_COUNTRY_SOCKS in homeline.env (JSON value)."""
    if not os.path.exists(ENV_PATH):
        sys.exit(f"{ENV_PATH} missing; run phase1 first")
    want = {cc: socks for cc, socks, _, _ in COUNTRIES}
    lines = open(ENV_PATH, encoding="utf-8").read().splitlines()
    out, found, changed = [], False, False
    for line in lines:
        if line.startswith("HOMELINE_COUNTRY_SOCKS="):
            found = True
            raw = line.split("=", 1)[1].strip().strip('"').strip("'")
            try:
                cur = json.loads(raw)
            except Exception:
                cur = {}
            merged = {**cur, **want}
            # keep canonical country order
            merged = {cc: merged[cc] for cc, _, _, _ in COUNTRIES if cc in merged}
            new_line = "HOMELINE_COUNTRY_SOCKS=" + json.dumps(merged)
            if new_line != line:
                changed = True
            out.append(new_line)
        else:
            out.append(line)
    if not found:
        out.append("HOMELINE_COUNTRY_SOCKS=" + json.dumps(want))
        changed = True
    if changed:
        write600(ENV_PATH, "\n".join(out) + "\n")
        log("homeline.env HOMELINE_COUNTRY_SOCKS updated (7 countries)")
    else:
        log("homeline.env HOMELINE_COUNTRY_SOCKS already 7 countries, untouched")


def load_state_add_uuids():
    if not os.path.exists(STATE):
        sys.exit(f"{STATE} missing; run phase2 first")
    with open(STATE, encoding="utf-8") as f:
        state = json.load(f)
    uuids = state.setdefault("uuids", {})
    added = []
    for cc, _, _, _ in COUNTRIES:
        if cc not in uuids or not uuids[cc]:
            uuids[cc] = xray_uuid()
            added.append(cc)
    if added:
        write600(STATE, json.dumps(state, indent=2) + "\n")
        log(f"state.json uuids added: {','.join(added)} (existing reused, not rotated)")
    else:
        log("state.json uuids already complete, untouched")
    return state


def build_xray_config(state):
    # identical logic to phase2.py, COUNTRIES now 7
    clients = [{"id": state["uuids"][cc], "flow": "xtls-rprx-vision",
                "email": f"hl-{cc.lower()}@hub"} for cc, _, _, _ in COUNTRIES]
    outbounds = [{"tag": f"out-hl-{cc.lower()}", "protocol": "socks",
                  "settings": {"servers": [{"address": "127.0.0.1", "port": socks}]}}
                 for cc, socks, _, _ in COUNTRIES]
    outbounds.append({"tag": "block", "protocol": "blackhole"})
    rules = [{"type": "field", "inboundTag": ["hl-in"],
              "user": [f"hl-{cc.lower()}@hub"], "outboundTag": f"out-hl-{cc.lower()}"}
             for cc, _, _, _ in COUNTRIES]
    rules.append({"type": "field", "inboundTag": ["hl-in"], "outboundTag": "block"})
    return {
        "log": {"loglevel": "warning"},
        "inbounds": [{
            "tag": "hl-in", "listen": "0.0.0.0", "port": state["entry_port"],
            "protocol": "vless",
            "settings": {"clients": clients, "decryption": "none"},
            "streamSettings": {
                "network": "tcp", "security": "reality",
                "realitySettings": {
                    "show": False, "dest": REALITY_DEST, "xver": 0,
                    "serverNames": [REALITY_SNI],
                    "privateKey": state["reality_private"],
                    "shortIds": [state["short_id"]],
                },
            },
            "sniffing": {"enabled": True, "destOverride": ["http", "tls"]},
        }],
        "outbounds": outbounds,
        "routing": {"domainStrategy": "AsIs", "rules": rules},
    }


def build_subscription(state):
    params = urllib.parse.urlencode({
        "encryption": "none", "flow": "xtls-rprx-vision", "security": "reality",
        "sni": REALITY_SNI, "fp": "chrome", "pbk": state["reality_public"],
        "sid": state["short_id"], "type": "tcp",
    })
    links = [
        f"vless://{state['uuids'][cc]}@{state['entry_host']}:{state['entry_port']}"
        f"?{params}#{urllib.parse.quote(name)}"
        for cc, _, _, name in COUNTRIES
    ]
    text = "\n".join(links) + "\n"
    write600(os.path.join(PRIV, "subscription.txt"), text)
    write600(os.path.join(PRIV, "subscription.base64"),
             base64.b64encode(text.encode()).decode() + "\n")
    return links


def systemctl(*args):
    r = subprocess.run(["systemctl", *args], capture_output=True, text=True, timeout=60)
    return r.returncode, (r.stdout + r.stderr).strip()


def listening_ports():
    r = subprocess.run(["ss", "-lnt"], capture_output=True, text=True, timeout=15)
    ports = set()
    for line in r.stdout.splitlines():
        parts = line.split()
        if len(parts) >= 4 and ":" in parts[3]:
            try:
                ports.add(int(parts[3].rsplit(":", 1)[1]))
            except ValueError:
                pass
    return ports


def curl_via_socks(port, url, timeout=25):
    r = subprocess.run(
        ["curl", "-s", "-m", str(timeout), "-x", f"socks5h://127.0.0.1:{port}", url],
        capture_output=True, text=True, timeout=timeout + 10)
    return r.stdout.strip()


def verify_exit(cc, socks_port):
    out = curl_via_socks(
        socks_port,
        "http://ip-api.com/json/?fields=country,city,isp,as,hosting,proxy,query")
    if not out:
        log(f"exit {cc} (127.0.0.1:{socks_port}): no exit yet (pool empty or warming)")
        return False
    try:
        d = json.loads(out)
    except Exception:
        log(f"exit {cc}: unparsable response: {out[:120]}")
        return False
    log(f"exit {cc}: {d.get('country')} {d.get('city')} {d.get('isp')} "
        f"{d.get('as')} hosting={d.get('hosting')} proxy={d.get('proxy')} ip={d.get('query')}")
    return True


def verify_ingress_loopback(state, cc):
    """Temp xray client -> 127.0.0.1:<entry_port> with cc uuid, 3x generate_204."""
    cfg = {
        "log": {"loglevel": "warning"},
        "inbounds": [{"port": 10899, "listen": "127.0.0.1", "protocol": "socks",
                      "settings": {"udp": True}}],
        "outbounds": [{
            "protocol": "vless",
            "settings": {"vnext": [{
                "address": "127.0.0.1", "port": state["entry_port"],
                "users": [{"id": state["uuids"][cc], "encryption": "none",
                           "flow": "xtls-rprx-vision"}]}]},
            "streamSettings": {
                "network": "tcp", "security": "reality",
                "realitySettings": {
                    "serverName": REALITY_SNI, "fingerprint": "chrome",
                    "publicKey": state["reality_public"],
                    "shortId": state["short_id"], "spiderX": "/"},
            },
        }],
    }
    cfg_path = os.path.join(PRIV, ".phase4-client.json")
    write600(cfg_path, json.dumps(cfg))
    proc = subprocess.Popen(
        [XRAY_BIN, "run", "-c", cfg_path],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        env={**os.environ, "XRAY_LOCATION_ASSET": "/usr/local/share/xray-homeline"})
    try:
        time.sleep(2)
        codes = []
        for _ in range(3):
            r = subprocess.run(
                ["curl", "-s", "-m", "20", "-x", "socks5h://127.0.0.1:10899",
                 "-o", "/dev/null", "-w", "%{http_code}",
                 "https://www.gstatic.com/generate_204"],
                capture_output=True, text=True, timeout=30)
            codes.append(r.stdout.strip() or "000")
        log(f"ingress {cc} generate_204 codes={','.join(codes)}")
        return codes
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except Exception:
            proc.kill()
        try:
            os.remove(cfg_path)
        except OSError:
            pass


def main():
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    cfg_path = os.path.join(PRIV, "xray-homeline.json")

    # 1. backups
    backup([ENV_PATH, STATE, cfg_path,
            os.path.join(PRIV, "subscription.txt")], stamp)

    # 2. env: add RU/TH SOCKS
    update_env_socks()

    # 3. state: add RU/TH uuids (reuse existing)
    state = load_state_add_uuids()

    # 4. regenerate xray config (7 users) + subscription (7 links), validate
    write600(cfg_path, json.dumps(build_xray_config(state), indent=2) + "\n")
    if os.path.exists(XRAY_BIN):
        r = subprocess.run([XRAY_BIN, "run", "-test", "-c", cfg_path],
                           capture_output=True, text=True, timeout=30,
                           env={**os.environ,
                                "XRAY_LOCATION_ASSET": "/usr/local/share/xray-homeline"})
        log("xray config test: " + ("OK" if r.returncode == 0 else "FAIL"))
        if r.returncode != 0:
            print((r.stdout + r.stderr)[-500:])
            sys.exit(1)
    links = build_subscription(state)
    log(f"subscription regenerated: {len(links)} links (JP KR US UK HK RU TH)")

    # 5. restart services, wait for refresh round -> new SOCKS listening
    for svc in ("xray-homeline", "homeline-refresh"):
        rc, out = systemctl("restart", svc)
        log(f"systemctl restart {svc}: rc={rc}" + (f" {out}" if out else ""))
    for svc in ("xray-homeline", "homeline-refresh", "mihomo-homeline"):
        rc, out = systemctl("is-active", svc)
        log(f"{svc}: {out or rc}")

    want_ports = {cc: socks for cc, socks, _, _ in COUNTRIES if cc in NEW}
    deadline = time.time() + 300
    while time.time() < deadline:
        ports = listening_ports()
        if all(p in ports for p in want_ports.values()):
            break
        time.sleep(10)
    ports = listening_ports()
    for cc, p in want_ports.items():
        log(f"socks {cc} 127.0.0.1:{p}: {'LISTEN' if p in ports else 'NOT listening yet'}")

    # 6. verify RU/TH exits + ingress loopback
    for cc, socks, _, _ in COUNTRIES:
        if cc in NEW:
            verify_exit(cc, socks)
    for cc in NEW:
        verify_ingress_loopback(state, cc)

    # x-ui untouched check
    ports = listening_ports()
    log("x-ui ports check: " + ", ".join(
        f"{p}={'LISTEN' if p in ports else 'MISSING'}" for p in (443, 2096, 8443, 8463)))

    # 7. print new subscription for the owner
    print("\n=== subscription (7 links) ===")
    for link in links:
        print(link)
    log("done")


if __name__ == "__main__":
    main()
