#!/usr/bin/env python3
"""homeline phase2 — generate standalone Xray ingress + subscription + gateway compose.

Runs ON the VPS (after phase1). Everything secret is generated locally and
written mode 600 under /opt/homeline/private/; nothing is printed except file
paths and counts. Idempotent: existing private/state.json is reused, so UUIDs
and Reality keys stay stable across re-runs (delete state.json to rotate).

Layout:
  client -> VLESS+Reality :18443 (standalone xray-homeline, NOT x-ui)
         -> per-country user hl-<cc>@hub -> socks outbound 127.0.0.1:<CC_SOCKS>
         -> Mihomo <CC>-HOME fallback (Docker sticky gateway -> OVPN hot pool)

Also writes:
  gateways/docker-compose.yml   one gateway-v2 container per country
  gateways/<cc>/                client.ovpn placeholder dir + auth.txt (vpn/vpn)
  docker_gws.local.json         sticky SOCKS map consumed by refresh_pool.py
  homeline.env                  GATE creds filled in (only if still empty)
"""
import base64
import json
import os
import secrets
import subprocess
import sys
import urllib.parse
import uuid

BASE = os.environ.get("HOMELINE_DIR", "/opt/homeline")
PRIV = os.path.join(BASE, "private")
STATE = os.path.join(PRIV, "state.json")
XRAY_BIN = "/usr/local/bin/xray-homeline"
ENTRY_PORT = int(os.environ.get("HOMELINE_ENTRY_PORT", "18443"))
ENTRY_HOST = os.environ.get("HOMELINE_ENTRY_HOST", "")  # default: public IP lookup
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


def xray_x25519():
    try:
        out = subprocess.run([XRAY_BIN, "x25519"], capture_output=True, text=True, timeout=10)
    except FileNotFoundError:
        sys.exit(f"{XRAY_BIN} not found; run phase1 first")
    priv = pub = ""
    for line in out.stdout.splitlines():
        low = line.lower()
        if "private" in low:
            priv = line.split(":", 1)[1].strip()
        elif "public" in low or "password" in low:
            pub = line.split(":", 1)[1].strip()
    if not priv or not pub:
        sys.exit("cannot parse `xray x25519` output; aborting without writing secrets")
    return priv, pub


def public_ip():
    if ENTRY_HOST:
        return ENTRY_HOST
    for url in ("https://ifconfig.me", "https://api.ipify.org"):
        try:
            out = subprocess.run(["curl", "-s4", "-m", "8", url],
                                 capture_output=True, text=True, timeout=12)
            ip = out.stdout.strip()
            if ip:
                return ip
        except Exception:
            pass
    sys.exit("cannot determine public IP; set HOMELINE_ENTRY_HOST and re-run")


def load_or_create_state():
    if os.path.exists(STATE):
        with open(STATE, encoding="utf-8") as f:
            return json.load(f)
    priv, pub = xray_x25519()
    state = {
        "entry_host": public_ip(),
        "entry_port": ENTRY_PORT,
        "reality_private": priv,
        "reality_public": pub,
        "short_id": secrets.token_hex(4),
        "gate_user": "hl-" + secrets.token_hex(4),
        "gate_pass": secrets.token_urlsafe(18),
        "uuids": {cc: xray_uuid() for cc, _, _, _ in COUNTRIES},
    }
    write600(STATE, json.dumps(state, indent=2) + "\n")
    return state


def build_xray_config(state):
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
    return len(links)


def build_gateways(state):
    """One gateway-v2 container per country; SOCKS published on 127.0.0.1 only."""
    gw_dir = os.path.join(BASE, "gateways")
    services = []
    gws = {}
    for cc, _socks, gw_port, _name in COUNTRIES:
        cdir = os.path.join(gw_dir, cc.lower())
        os.makedirs(cdir, exist_ok=True)
        write600(os.path.join(cdir, "auth.txt"), "vpn\nvpn\n")
        ovpn = os.path.join(cdir, "client.ovpn")
        if not os.path.exists(ovpn):
            write600(ovpn, "# placeholder: put a verified TCP OpenVPN config for "
                           f"{cc} here (from VPN Gate API), then restart hl-gw-{cc.lower()}\n")
        gws[cc] = [[f"{cc}-DOCKER-STICKY", gw_port]]
        services.append(f"""  hl-gw-{cc.lower()}:
    build: .
    container_name: hl-gw-{cc.lower()}
    restart: unless-stopped
    cap_add: [NET_ADMIN]
    devices: ["/dev/net/tun:/dev/net/tun"]
    dns: ["8.8.8.8"]
    mem_limit: 64m
    environment:
      GATE_USER: "{state['gate_user']}"
      GATE_PASS: "{state['gate_pass']}"
    volumes:
      - ./{cc.lower()}:/vpn:ro
    ports:
      - "127.0.0.1:{gw_port}:1080\"""")
    compose = "services:\n" + "\n".join(services) + "\n"
    write600(os.path.join(gw_dir, "docker-compose.yml"), compose)
    write600(os.path.join(BASE, "docker_gws.local.json"), json.dumps(gws) + "\n")
    return gw_dir


def fill_env_gate_creds(state):
    env_path = os.path.join(BASE, "homeline.env")
    if not os.path.exists(env_path):
        return "homeline.env missing (run phase1 first); creds only in state.json"
    lines = open(env_path, encoding="utf-8").read().splitlines()
    out, changed = [], False
    for line in lines:
        if line.startswith("HOMELINE_DOCKER_GW_USER=") and not line.split("=", 1)[1].strip():
            line = "HOMELINE_DOCKER_GW_USER=" + state["gate_user"]; changed = True
        elif line.startswith("HOMELINE_DOCKER_GW_PASS=") and not line.split("=", 1)[1].strip():
            line = "HOMELINE_DOCKER_GW_PASS=" + state["gate_pass"]; changed = True
        out.append(line)
    if changed:
        write600(env_path, "\n".join(out) + "\n")
        return "homeline.env gate creds filled"
    return "homeline.env gate creds already set, untouched"


def main():
    os.makedirs(PRIV, exist_ok=True)
    os.chmod(PRIV, 0o700)
    state = load_or_create_state()
    cfg_path = os.path.join(PRIV, "xray-homeline.json")
    write600(cfg_path, json.dumps(build_xray_config(state), indent=2) + "\n")
    # validate with the real binary if present (config contains secrets: path only in output)
    if os.path.exists(XRAY_BIN):
        r = subprocess.run([XRAY_BIN, "run", "-test", "-c", cfg_path],
                           capture_output=True, text=True, timeout=30,
                           env={**os.environ, "XRAY_LOCATION_ASSET": "/usr/local/share/xray-homeline"})
        print("xray config test:", "OK" if r.returncode == 0 else "FAIL")
        if r.returncode != 0:
            print((r.stdout + r.stderr)[-500:])
            sys.exit(1)
    n = build_subscription(state)
    gw_dir = build_gateways(state)
    print(fill_env_gate_creds(state))
    print(f"wrote {cfg_path}")
    print(f"wrote {PRIV}/subscription.txt + subscription.base64 ({n} links, mode 600)")
    print(f"wrote {gw_dir}/docker-compose.yml ({len(COUNTRIES)} gateways, loopback SOCKS 11081-11087)")
    print("secrets stay in private/state.json (600); not printed here")


if __name__ == "__main__":
    main()
