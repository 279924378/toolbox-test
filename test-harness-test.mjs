// Local test harness for toolbox_worker.js
// Stubs fetch + caches, feeds the worker a fake front subscription
// (vless-ws / vless-xhttp / trojan / vmess / ss / one unknown transport)
// and a fake VPNGate CSV (comma-in-Message row / UDP row / TCP row),
// then calls the handler with different User-Agents and ?format=
// overrides and asserts on the outputs.
//
// Run: node test-harness.mjs   (exit code 0 = all assertions passed)

const results = [];
function assert(name, cond, detail = "") {
  results.push({ name, pass: !!cond, detail });
  console.log(`${cond ? "[PASS]" : "[FAIL]"} ${name}${cond ? "" : "  -- " + detail}`);
}

// ---------------------------------------------------------------- stubs
const FRONT_URL = "https://front.example/sub";
const TEST_KEY = "testkey123";

const vmessJson = {
  v: "2", ps: "VMessOne", add: "d.example.com", port: "443",
  id: "cccccccc-1111-2222-3333-444444444444", aid: "0",
  net: "ws", type: "none", host: "d.example.com", path: "/vm",
  tls: "tls", sni: "d.example.com",
};
const vmessLink = "vmess://" + Buffer.from(JSON.stringify(vmessJson), "utf8").toString("base64");
const ssLink = "ss://" + Buffer.from("aes-256-gcm:sspassword", "utf8").toString("base64url") + "@e.example.com:8388#SSOne";

const FRONT_LINKS = [
  "vless://aaaaaaaa-1111-2222-3333-444444444444@a.example.com:443?security=tls&type=ws&path=%2Fws&host=a.example.com&sni=a.example.com#Alpha",
  "vless://bbbbbbbb-1111-2222-3333-444444444444@b.example.com:443?security=tls&type=xhttp&path=%2Fxh&host=b.example.com&mode=auto#Beta",
  "trojan://trojanpass@c.example.com:443?sni=c.example.com#Alpha", // duplicate name on purpose
  vmessLink,
  ssLink,
  "vless://dddddddd-1111-2222-3333-444444444444@f.example.com:443?security=tls&type=hysteria#SkipMe", // unknown transport
];
const FRONT_TEXT = FRONT_LINKS.join("\n");

function ovpnCfg(remote, proto) {
  return [
    "client", "dev tun", `proto ${proto}`, `remote ${remote}`,
    "cipher AES-128-CBC", "auth SHA1",
    "<ca>", "-----BEGIN CERTIFICATE-----", "CA-CERT-DATA", "-----END CERTIFICATE-----", "</ca>",
    "<cert>", "-----BEGIN CERTIFICATE-----", "CLIENT-CERT-DATA", "-----END CERTIFICATE-----", "</cert>",
    "<key>", "-----BEGIN PRIVATE KEY-----", "CLIENT-KEY-DATA", "-----END PRIVATE KEY-----", "</key>",
  ].join("\n");
}
const b64 = (s) => Buffer.from(s, "utf8").toString("base64");
const CSV_HEADER = "#HostName,IP,Score,Ping,Speed,CountryLong,CountryShort,NumVpnSessions,Uptime,TotalUsers,TotalTraffic,LogType,Operator,Message,OpenVPN_ConfigData_Base64";
const CSV_TEXT = [
  "* vpngate api banner line",
  CSV_HEADER,
  // Message column contains a comma -> naive column indexing would break
  `hostA,203.0.113.10,100,10,50000000,Japan,JP,5,1000,10,1000,2,OperatorA,hello, world,${b64(ovpnCfg("203.0.113.10 1194", "tcp"))}`,
  // UDP server -> must be filtered out
  `hostB,203.0.113.99,90,20,40000000,United States,US,5,1000,10,1000,2,OperatorB,plain message,${b64(ovpnCfg("203.0.113.99 1194", "udp"))}`,
  // normal TCP server
  `hostC,203.0.113.20,95,15,30000000,South Korea,KR,5,1000,10,1000,2,OperatorC,another message,${b64(ovpnCfg("203.0.113.20 443", "tcp"))}`,
  // fastest line of all, but measured ping is pathological -> must be dropped
  `hostD,203.0.113.30,999,5000,90000000,Japan,JP,5,1000,10,1000,2,OperatorD,fast but stale,${b64(ovpnCfg("203.0.113.30 1194", "tcp"))}`,
  // extra JP TCP servers (descending speeds) to exercise the per-country cap
  `hostE,203.0.113.41,90,12,48000000,Japan,JP,5,1000,10,1000,2,OperatorE,extra jp,${b64(ovpnCfg("203.0.113.41 1194", "tcp"))}`,
  `hostF,203.0.113.42,90,12,46000000,Japan,JP,5,1000,10,1000,2,OperatorF,extra jp,${b64(ovpnCfg("203.0.113.42 1194", "tcp"))}`,
  `hostG,203.0.113.43,90,12,44000000,Japan,JP,5,1000,10,1000,2,OperatorG,extra jp,${b64(ovpnCfg("203.0.113.43 1194", "tcp"))}`,
  `hostH,203.0.113.44,90,12,42000000,Japan,JP,5,1000,10,1000,2,OperatorH,extra jp,${b64(ovpnCfg("203.0.113.44 1194", "tcp"))}`,
  `hostI,203.0.113.45,90,12,40000000,Japan,JP,5,1000,10,1000,2,OperatorI,extra jp,${b64(ovpnCfg("203.0.113.45 1194", "tcp"))}`,
  `hostJ,203.0.113.46,90,12,20000000,Japan,JP,5,1000,10,1000,2,OperatorJ,extra jp,${b64(ovpnCfg("203.0.113.46 1194", "tcp"))}`,
  // fastest line of all, but ping column is empty (unknown) -> must be
  // kept as a fallback spare, never ranked into the fast tier
  `hostK,203.0.113.50,95,,95000000,Japan,JP,5,1000,10,1000,2,OperatorK,unknown ping,${b64(ovpnCfg("203.0.113.50 1194", "tcp"))}`,
  // public-vpn public relay, fastest of all -> must be excluded outright
  `public-vpn-999,203.0.113.60,999,5,99000000,Japan,JP,9999,9999999,10,1000,2,Tsukuba,public relay,${b64(ovpnCfg("203.0.113.60 1194", "tcp"))}`,
].join("\n");

globalThis.fetch = async (input, init) => {
  const u = typeof input === "string" ? input : input.url;
  if (u.startsWith("http://ip-api.com/batch")) {
    const ips = JSON.parse(init.body);
    const verdict = {
      "203.0.113.41": { proxy: false, hosting: true },  // datacenter -> dropped
      "203.0.113.42": { proxy: true, hosting: false },  // proxy-flagged -> demoted
    };
    return new Response(JSON.stringify(ips.map((ip) => ({
      status: "success", query: ip,
      proxy: !!(verdict[ip] && verdict[ip].proxy),
      hosting: !!(verdict[ip] && verdict[ip].hosting),
    }))), { status: 200, headers: { "Content-Type": "application/json" } });
  }
  if (u === FRONT_URL) return new Response(FRONT_TEXT, { status: 200 });
  if (u.startsWith("https://www.vpngate.net/api/iphone/")) return new Response(CSV_TEXT, { status: 200 });

  if (u.startsWith("https://cloudflare-dns.com/dns-query")) {
    const name = new URL(u).searchParams.get("name");
    const ipMap = { "yx1.test": "104.21.1.1", "yx2.test": "203.0.113.5", "yx3.test": "172.67.1.1" };
    const ip = ipMap[name];
    const body = ip ? { Answer: [{ type: 1, data: ip }] } : { Answer: [] };
    return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/dns-json" } });
  }
  if (u === "https://yx1.test/") return new Response("ok", { status: 200 });
  if (u === "https://yx3.test/") return new Response("nope", { status: 404 });
  throw new Error("unexpected fetch: " + u);
};

const cacheStore = new Map();
globalThis.caches = {
  default: {
    async put(req, res) { cacheStore.set(req.url, res); },
    async match(req) {
      const r = cacheStore.get(req.url);
      return r ? r.clone() : undefined;
    },
  },
};

// ---------------------------------------------------------------- run
const worker = (await import("./toolbox_worker_test.js")).default;
const env = { FRONT_SUB: FRONT_URL, KEY: TEST_KEY };

async function call({ ua = "", extra = "" } = {}) {
  const pending = [];
  const ctx = { waitUntil(p) { pending.push(Promise.resolve(p).catch(() => {})); } };
  const req = new Request(`https://toolbox.test/sub?key=${TEST_KEY}${extra}`, {
    headers: { "User-Agent": ua },
  });
  const res = await worker.fetch(req, env, ctx);
  await Promise.all(pending);
  return res;
}

// --- mihomo via UA
const rMihomo = await call({ ua: "ClashMeta/1.19" });
const yaml = await rMihomo.text();
assert("mihomo: HTTP 200", rMihomo.status === 200, "status=" + rMihomo.status);
assert("mihomo: content-type is yaml", (rMihomo.headers.get("Content-Type") || "").includes("text/yaml"), rMihomo.headers.get("Content-Type"));
assert("mihomo: YAML contains an xhttp node", yaml.includes("network: xhttp") && yaml.includes("xhttp-opts"));
assert("mihomo: duplicate front name got a -2 suffix", /name: Alpha-2/.test(yaml));
const proxyNames = [...yaml.matchAll(/^\s+- name: (.+)$/gm)].map((m) => m[1].replace(/^"|"$/g, ""));
assert("mihomo: all proxy/group names unique", new Set(proxyNames).size === proxyNames.length, JSON.stringify(proxyNames));
const homeCount = (yaml.match(/type: openvpn/g) || []).length;
assert("mihomo: home node count within limit (1..40)", homeCount >= 1 && homeCount <= 40, "count=" + homeCount);
assert("mihomo: comma-in-Message row was parsed (203.0.113.10 present)", yaml.includes("203.0.113.10"));
assert("mihomo: UDP row filtered out (203.0.113.99 absent)", !yaml.includes("203.0.113.99"));
assert("mihomo: unknown-transport node skipped (SkipMe absent)", !yaml.includes("SkipMe") && !yaml.includes("f.example.com"));
assert("mihomo: vmess node present", yaml.includes("VMessOne") && yaml.includes("type: vmess"));
assert("mihomo: ss node present", yaml.includes("SSOne") && yaml.includes("type: ss"));
assert("mihomo: cert anchors shared (&jkca)", yaml.includes("&jkca") && yaml.includes("*jkca"));
assert("mihomo: no ech-opts by default (no link carried ech, ECH unset)", !yaml.includes("ech-opts"));
assert("mihomo: high-ping row dropped despite top speed (203.0.113.30 absent)", !yaml.includes("203.0.113.30"));
assert("mihomo: unknown-ping row kept as a spare (203.0.113.50 present)", yaml.includes("203.0.113.50"));
assert("ip-tier: public-vpn relay excluded (203.0.113.60 absent)", !yaml.includes("203.0.113.60"));
assert("ip-tier: hosting=true exit tagged 机房备胎 when pool cannot fill limit", yaml.includes("203.0.113.41") && yaml.includes("·机房备胎"));
assert("ip-tier: proxy-flagged exit kept but tagged", yaml.includes("203.0.113.42") && yaml.includes("·代理标记"));
assert("ip-tier: clean exits tagged ·净", yaml.includes("·净"));
assert("ip-tier: clean ranked before proxy-flagged", yaml.indexOf("·净") < yaml.indexOf("·代理标记"));

// --- per-country cap: home_limit=6 -> cap is max(5, ceil(6/3)) = 5 JP + 1 KR
const rCap = await call({ ua: "ClashMeta/1.19", extra: "&format=mihomo&home_limit=6" });
const yamlCap = await rCap.text();
const jpRelay = (yamlCap.match(/- name: 🏠 JP-家宽-\d+/g) || []).length;
assert("cap: JP relays capped at 5 when home_limit=6", jpRelay === 5, "jp=" + jpRelay);
assert("cap: KR relay fills a remaining slot", yamlCap.includes("203.0.113.20"));
assert("cap: JP beyond the cap excluded (203.0.113.46 absent)", !yamlCap.includes("203.0.113.46"));
assert("ip-tier: hosting=true dropped when clean pool fills limit (203.0.113.41 absent at home_limit=6)", !yamlCap.includes("203.0.113.41"));

// --- sing-box via UA
const rSing = await call({ ua: "sing-box/1.11.0" });
const singText = await rSing.text();
let sing = null;
try { sing = JSON.parse(singText); } catch {}
assert("singbox: HTTP 200", rSing.status === 200, "status=" + rSing.status);
assert("singbox: body is valid JSON", !!sing);
if (sing) {
  const proxies = sing.outbounds.filter((o) => !["selector", "direct"].includes(o.type));
  assert("singbox: front outbound count == 5", proxies.length === 5, "count=" + proxies.length + " types=" + proxies.map((p) => p.type).join(","));
  assert("singbox: has selector group", sing.outbounds.some((o) => o.type === "selector" && o.tag === "🚀 节点选择"));
  assert("singbox: xhttp transport mapped", proxies.some((o) => o.transport && o.transport.type === "xhttp"));
  assert("singbox: no openvpn outbound (front only)", !sing.outbounds.some((o) => o.type === "openvpn"));
}

// --- links via UA (v2rayNG)
const rLinks = await call({ ua: "v2rayNG/1.8.5" });
const linksB64 = await rLinks.text();
assert("links: HTTP 200", rLinks.status === 200, "status=" + rLinks.status);
assert("links: content-type text/plain", (rLinks.headers.get("Content-Type") || "").includes("text/plain"), rLinks.headers.get("Content-Type"));
const decoded = Buffer.from(linksB64.trim(), "base64").toString("utf8");
const decodedLines = decoded.split("\n").filter(Boolean);
assert("links: decoded line count == 5", decodedLines.length === 5, "count=" + decodedLines.length);
assert("links: decoded lines are the raw original links", FRONT_LINKS.slice(0, 5).every((l) => decodedLines.includes(l)), decoded);
assert("links: skipped node not in output", !decoded.includes("SkipMe"));

// --- ?format= overrides UA
const rOverride1 = await call({ ua: "sing-box/1.11.0", extra: "&format=mihomo" });
assert("override: sing-box UA + ?format=mihomo -> yaml", (rOverride1.headers.get("Content-Type") || "").includes("text/yaml"), rOverride1.headers.get("Content-Type"));
const rOverride2 = await call({ ua: "ClashMeta/1.19", extra: "&format=links" });
const override2Body = Buffer.from((await rOverride2.text()).trim(), "base64").toString("utf8");
assert("override: clash UA + ?format=links -> raw links", override2Body.includes("trojan://trojanpass@c.example.com"), override2Body.slice(0, 80));

// --- KEY enforcement on every format
const ctxStub = { waitUntil() {} };
const rBad = await worker.fetch(new Request("https://toolbox.test/sub?key=wrong&format=mihomo", { headers: { "User-Agent": "ClashMeta" } }), env, ctxStub);
assert("key: wrong key -> 404", rBad.status === 404, "status=" + rBad.status);
const rNone = await worker.fetch(new Request("https://toolbox.test/sub", { headers: { "User-Agent": "v2rayNG" } }), env, ctxStub);
assert("key: missing key -> 404", rNone.status === 404, "status=" + rNone.status);


// --- youxuan rewrite (separate env with a fake candidate pool)
async function callEnv(envObj, { ua = "", extra = "" } = {}) {
  const pending = [];
  const ctx = { waitUntil(p) { pending.push(Promise.resolve(p).catch(() => {})); } };
  const req = new Request(`https://toolbox.test/sub?key=${TEST_KEY}${extra}`, { headers: { "User-Agent": ua } });
  const res = await worker.fetch(req, envObj, ctx);
  await Promise.all(pending);
  return res;
}
const envYx = { FRONT_SUB: FRONT_URL, KEY: TEST_KEY, YX_DOMAINS: "yx1.test,yx2.test,yx3.test" };
const rYx = await callEnv(envYx, { ua: "ClashMeta/1.19", extra: "&format=mihomo" });
const yamlYx = await rYx.text();
assert("yx: HTTP 200", rYx.status === 200, "status=" + rYx.status);
assert("yx: front rebuilt on alive domain yx1.test", yamlYx.includes("server: yx1.test"), yamlYx.slice(0, 400));
assert("yx: front rebuilt on alive domain yx3.test (404 probe still alive)", yamlYx.includes("server: yx3.test"));
assert("yx: non-CF domain yx2.test screened out", !yamlYx.includes("yx2.test"));
assert("yx: original front servers replaced (no server: a.example.com; SNI/Host stay by design)", !yamlYx.includes("server: a.example.com") && yamlYx.includes("servername: a.example.com"));
const yxFrontNames = [...yamlYx.matchAll(/- name: (优选·[^\n"]+)/g)].map((m) => m[1]);
assert("yx: front node count == 10 (2 alive domains x 5 templates)", yxFrontNames.length === 10, "count=" + yxFrontNames.length + " " + JSON.stringify(yxFrontNames));
assert("yx: relay exits still present behind yx front", (yamlYx.match(/type: openvpn/g) || []).length >= 1);
const rYxOff = await callEnv(envYx, { ua: "ClashMeta/1.19", extra: "&format=mihomo&yx=off" });
const yamlYxOff = await rYxOff.text();
assert("yx: ?yx=off restores the original front", yamlYxOff.includes("a.example.com") && !yamlYxOff.includes("server: yx1.test"));
const rYxSing = await callEnv(envYx, { ua: "sing-box/1.11.0", extra: "&format=singbox" });
const singYx = JSON.parse(await rYxSing.text());
const singServers = new Set(singYx.outbounds.filter((o) => !["selector", "direct"].includes(o.type)).map((o) => o.server));
assert("yx: singbox front servers are only the alive domains", [...singServers].every((s) => s === "yx1.test" || s === "yx3.test") && singServers.size === 2, JSON.stringify([...singServers]));
const rYxLinks = await callEnv(envYx, { ua: "v2rayNG/1.8.5", extra: "&format=links" });
const yxLinksDecoded = Buffer.from((await rYxLinks.text()).trim(), "base64").toString("utf8");
assert("yx: links format rewrites vless hosts to alive domains", yxLinksDecoded.includes("@yx1.test:443") && yxLinksDecoded.includes("@yx3.test:443"), yxLinksDecoded.slice(0, 200));
assert("yx: links format rewrites the ss host too", yxLinksDecoded.includes("@yx1.test:8388"), yxLinksDecoded.slice(0, 300));
const yxVmess = yxLinksDecoded.split("\n").find((l) => l.startsWith("vmess://"));
let vmessOk = false;
try { vmessOk = JSON.parse(Buffer.from(yxVmess.slice("vmess://".length), "base64").toString("utf8")).add === "yx1.test"; } catch {}
assert("yx: links format rewrites the vmess payload server", vmessOk, yxVmess || "no vmess link");

// ---------------------------------------------------------------- summary
const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} assertions passed`);
process.exit(failed.length ? 1 : 0);
