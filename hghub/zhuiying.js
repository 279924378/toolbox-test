// 追影 (zhuiying) HGhub 插件 —— HPP protocol 1
// 源站机制: ajax 列表/搜索、详情页选集、player_api 取链
// (baseKey+timestamp+UA 的 md5 token, data 反序 base64 -> m3u8)
// 多域名容灾: zhuiying3/2/1/4.cc

export const meta = {
  id: "zhuiying",
  name: "追影",
  version: "1.0.0",
  protocol: 1,
  description: "追影影视源：电影/电视剧/综艺/动漫/短剧，搜索与播放",
  defaultHeaders: {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    "Referer": "https://zhuiying3.cc/",
  },
  timeouts: { read: 25, playback: 45 },
  linkDomains: ["zhuiying3.cc", "zhuiying2.cc", "zhuiying1.cc", "zhuiying4.cc"],
  settings: [
    { key: "host", type: "select", label: "站点线路", default: "zhuiying3.cc",
      options: [
        { value: "zhuiying3.cc", label: "zhuiying3.cc" },
        { value: "zhuiying2.cc", label: "zhuiying2.cc" },
        { value: "zhuiying1.cc", label: "zhuiying1.cc" },
        { value: "zhuiying4.cc", label: "zhuiying4.cc" },
      ] },
  ],
};

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
const HOSTS = ["zhuiying3.cc", "zhuiying2.cc", "zhuiying1.cc", "zhuiying4.cc"];
// [数字id, slug, 名称, MediaType]
const CLASSES = [
  ["1", "dianying", "电影", "movie"],
  ["2", "dianshiju", "电视剧", "series"],
  ["3", "zongyi", "综艺", "variety"],
  ["4", "dongman", "动漫", "anime"],
  ["26", "duanju", "短剧", "short"],
];
const SORTS = [["", "综合排序"], ["id", "最新上线"], ["hits_week", "热度最高"], ["douban_score", "最好评"]];
const AREAS = ["中国大陆", "中国香港", "中国台湾", "美国", "韩国", "日本", "英国", "泰国", "法国", "德国"];
const GENRES = ["动作", "喜剧", "爱情", "科幻", "恐怖", "悬疑", "剧情", "动画", "冒险", "犯罪", "奇幻", "战争", "惊悚", "纪录", "武侠", "古装"];

export default function (hg) {
  let host = HOSTS[0];
  try {
    const h = hg.settings && hg.settings.get("host");
    if (h && HOSTS.includes(h)) host = h;
  } catch (e) { /* 设置不可用时用默认线路 */ }

  const hosts = () => [host, ...HOSTS.filter((h) => h !== host)];
  const strip = (s) => String(s || "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  const clean = (s) => strip(s).replace(/[$#]/g, "").replace(/@@/g, "");

  async function req(path, opts = {}) {
    let lastErr = null;
    for (const h of hosts()) {
      try {
        const headers = {
          "User-Agent": UA,
          "Referer": "https://" + h + (opts.referer || "/"),
          "Accept-Language": "zh-CN,zh;q=0.9",
        };
        if (opts.ajax) headers["X-Requested-With"] = "XMLHttpRequest";
        const res = await hg.http.fetch({
          url: "https://" + h + path,
          method: opts.method || "GET",
          headers,
          body: opts.form ? { form: opts.form } : undefined,
          responseType: "text",
          timeoutMs: 18000,
          signal: opts.signal,
        });
        if (res && res.ok && typeof res.data === "string" && res.data.length > 0) {
          host = h;
          return res.data;
        }
        lastErr = new Error("HTTP " + (res && res.status));
      } catch (e) {
        lastErr = e;
        if (e && e.code === "CANCELLED") throw e;
      }
    }
    hg.log && hg.log.warn("[zhuiying] request failed", path, String(lastErr));
    return "";
  }

  const qs = (obj) => Object.entries(obj)
    .map(([k, v]) => encodeURIComponent(k) + "=" + encodeURIComponent(v == null ? "" : v))
    .join("&");

  function cards(html) {
    const out = [], seen = new Set();
    const pat = /<a href="\/video\/(\w+)\.html" class="card js-card-item">([\s\S]*?)(?=<a href="\/video\/|$)/g;
    let m;
    while ((m = pat.exec(html || "")) !== null) {
      const vid = m[1], body = m[2];
      if (seen.has(vid)) continue;
      const pm = body.match(/<div class="card-cover">[\s\S]*?<img src="(https?:\/\/[^"]+)"/);
      const tm = body.match(/<div class="card-title">([^<]{1,80})<\/div>/);
      const sm = body.match(/class="card-status">([^<]{0,30})</);
      if (!pm || !tm) continue;
      seen.add(vid);
      const item = { id: vid, title: clean(tm[1]), cover: pm[1] };
      if (sm && clean(sm[1])) item.badge = clean(sm[1]).slice(0, 8);
      out.push(item);
    }
    return out;
  }

  function ajaxItems(r, type) {
    const out = [];
    for (const it of (r && r.list) || []) {
      const vid = String(it.vod_url || "").split("/video/").pop().replace(".html", "").trim();
      if (!vid) continue;
      const item = { id: vid, title: clean(it.vod_name || vid) };
      if (type) item.type = type;
      if (it.vod_pic) item.cover = it.vod_pic;
      const remarks = clean(it.vod_remarks || "");
      if (remarks) item.badge = remarks.slice(0, 8);
      out.push(item);
    }
    return out;
  }

  const pageOf = (cursor) => {
    const p = parseInt(cursor || "1", 10);
    return Number.isFinite(p) && p > 0 ? p : 1;
  };

  async function listByClass(num, slug, type, pg, filters, sort, signal) {
    const f = filters || {};
    const first = (k) => (Array.isArray(f[k]) && f[k][0]) || "";
    const q = {
      id: num, "class": first("class"), area: first("area"),
      year: first("year"), by: sort || first("by") || "", page: pg, limit: 27,
    };
    const raw = await req("/index.php/ajax/vod_list?" + qs(q), {
      referer: "/vodshow/" + slug + "-----------.html", ajax: true, signal,
    });
    try {
      const r = JSON.parse(raw);
      if (r && r.code === 1 && Array.isArray(r.list) && r.list.length) {
        const pc = parseInt(r.pagecount || "1", 10) || 1;
        return { items: ajaxItems(r, type), next: pg < pc ? String(pg + 1) : null, total: pc * 27 };
      }
    } catch (e) { /* 落到 HTML 兜底 */ }
    if (pg === 1) {
      const items = cards(await req("/vodshow/" + slug + "-----------.html", { signal }));
      items.forEach((i) => { i.type = type; });
      return { items, next: null };
    }
    return { items: [], next: null };
  }

  function md5hex(text) {
    const bytes = hg.crypto.digest("md5", text);
    return hg.codec.hexEncode(bytes);
  }

  async function playUrl(code, sid, nid, signal) {
    const page = "/play/" + code + "-" + sid + "-" + nid + ".html";
    const html = await req(page, { signal });
    if (!html) return "";
    const k = html.match(/baseKey:\s*"([^"]+)"/);
    const u = html.match(/requestUrl:\s*"([^"]+)"/);
    if (!k || !u) return "";
    const ts = Math.floor(Date.now() / 1000);
    const token = md5hex(k[1] + String(ts) + UA);
    const raw = await req("/player_api.php", {
      method: "POST", ajax: true, referer: page, signal,
      form: { url: u[1], timestamp: String(ts), token },
    });
    let j;
    try { j = JSON.parse(raw); } catch (e) { return ""; }
    const data = j && j.data;
    if (!data) return "";
    try {
      // data 为反序 base64；反转后原尾部 padding 跑到头部，先挪回尾部
      let d = String(data).split("").reverse().join("").replace(/^=+/, "");
      while (d.length % 4) d += "=";
      const s = hg.codec.utf8Decode(hg.codec.base64Decode(d));
      const o = JSON.parse(decodeURIComponent(s));
      return String(o.jmurl || o.url || "");
    } catch (e) {
      hg.log && hg.log.warn("[zhuiying] decode failed", String(e));
      return "";
    }
  }

  const filtersFor = () => {
    const years = [];
    for (let y = new Date().getFullYear(); y > 2014; y--) years.push(String(y));
    const opts = (names) => [{ id: "", label: "全部" }, ...names.map((n) => ({ id: n, label: n }))];
    return [
      { id: "class", label: "题材", options: opts(GENRES) },
      { id: "area", label: "地区", options: opts(AREAS) },
      { id: "year", label: "年份", options: opts(years) },
    ];
  };

  return {
    home: {
      async getSections(params, ctx) {
        const items = cards(await req("/", { signal: ctx && ctx.signal })).slice(0, 24);
        const sections = [];
        if (items.length) sections.push({ id: "featured", title: "热门推荐", layout: "grid", items });
        // 附带各分类最新一排
        for (const [num, slug, name, type] of CLASSES.slice(0, 3)) {
          try {
            const page = await listByClass(num, slug, type, 1, {}, "id", ctx && ctx.signal);
            if (page.items.length) {
              sections.push({ id: "cat-" + num, title: "最新" + name, layout: "row", items: page.items.slice(0, 18), more: true });
            }
          } catch (e) { /* 单分区失败不拖垮首页 */ }
        }
        if (!sections.length) throw new hg.PluginError("NETWORK", "追影站点暂时连不上");
        return { items: sections, next: null };
      },
      async listSection(params, ctx) {
        const num = String(params.sectionId || "").replace("cat-", "");
        const cls = CLASSES.find((c) => c[0] === num) || CLASSES[0];
        return listByClass(cls[0], cls[1], cls[3], pageOf(params.cursor), {}, "id", ctx && ctx.signal);
      },
    },

    catalog: {
      async getCategories() {
        return CLASSES.map(([num, , name]) => ({
          id: num, label: name, filters: filtersFor(),
          sorts: SORTS.map(([id, label]) => ({ id, label })),
        }));
      },
      async list(params, ctx) {
        const cls = CLASSES.find((c) => c[0] === String(params.categoryId)) || CLASSES[0];
        return listByClass(cls[0], cls[1], cls[3], pageOf(params.cursor),
          params.filters, params.sort, ctx && ctx.signal);
      },
    },

    search: {
      async search(params, ctx) {
        const pg = pageOf(params.cursor);
        const key = String(params.query || "");
        const raw = await req("/index.php/ajax/search_list?" +
          qs({ wd: key, tid: "", page: pg, limit: 20 }),
          { referer: "/", ajax: true, signal: ctx && ctx.signal });
        try {
          const r = JSON.parse(raw);
          if (r && r.code === 1) {
            const pc = parseInt(r.pagecount || "1", 10) || 1;
            return { items: ajaxItems(r), next: pg < pc ? String(pg + 1) : null, total: pc * 20 };
          }
        } catch (e) { /* 落到 HTML 兜底 */ }
        if (pg === 1) {
          const items = cards(await req("/vod/search/wd/" + encodeURIComponent(key) + ".html",
            { signal: ctx && ctx.signal }));
          return { items, next: null };
        }
        return { items: [], next: null };
      },
    },

    media: {
      async getDetail(params, ctx) {
        const vid = String(params.id || "");
        const h = await req("/video/" + vid + ".html", { signal: ctx && ctx.signal });
        const g = (pat) => { const m = h.match(pat); return m ? clean(m[1]) : ""; };
        const detail = {
          id: vid,
          title: g(/<h1 class="detail-title">([^<]+)<\/h1>/) || vid,
          playlists: [],
        };
        const pic = g(/<img class="detail-poster" src="([^"]+)"/);
        if (pic) detail.cover = pic;
        const year = g(/class="detail-year">\((\d{4})\)/);
        if (year) detail.year = parseInt(year, 10);
        const badge = g(/class="poster-badge">([^<]+)</);
        if (badge) detail.badge = badge.slice(0, 8);
        const desc = g(/id="synopsisContent">([\s\S]*?)<\/div>/);
        if (desc) detail.description = desc;
        const people = [];
        const actor = g(/主演:<\/span>\s*<div class="val actor-val-box"[^>]*>([\s\S]*?)<\/div>/);
        if (actor) actor.split(/[\/,，、\s]+/).filter(Boolean).slice(0, 12)
          .forEach((name) => people.push({ name, role: "主演" }));
        const director = g(/导演:<\/span>\s*<span class="val actor-val-box">([\s\S]*?)<\/span>/);
        if (director) people.push({ name: director, role: "导演" });
        if (people.length) detail.people = people;

        // 选集：按源分组
        const blocks = {};
        const blockPat = /<div class="ep-square-list" id="ep-list-(\d+)"[^>]*>/g;
        let mm;
        while ((mm = blockPat.exec(h)) !== null) {
          const st = blockPat.lastIndex;
          const rest = h.slice(st);
          const nxt = rest.search(/<div class="ep-square-list" id="ep-list-\d+"/);
          let blk = nxt >= 0 ? rest.slice(0, nxt) : rest.slice(0, 200000);
          const cut = blk.indexOf('<div class="ep-drawer');
          if (cut > 0) blk = blk.slice(0, cut);
          blocks[mm[1]] = blk;
        }
        const tabPat = /data-target="ep-list-(\d+)">([\s\S]*?)<\/div>\s*<\/div>/g;
        let tm;
        while ((tm = tabPat.exec(h)) !== null) {
          const sid = tm[1];
          const nm = tm[2].match(/tab-name">([^<]*)</);
          const episodes = [];
          const epPat = new RegExp('href="/play/' + vid + "-" + sid + '-(\\d+)\\.html"[^>]*>([\\s\\S]*?)</a>', "g");
          let e;
          while ((e = epPat.exec(blocks[sid] || "")) !== null) {
            const label = clean(e[2]) || ("第" + e[1] + "集");
            episodes.push({
              id: vid + "@@" + sid + "@@" + e[1],
              index: episodes.length + 1,
              label,
            });
          }
          if (episodes.length) {
            detail.playlists.push({
              id: sid,
              label: nm ? strip(nm[1]) : ("线路" + sid),
              kind: "main",
              episodes,
            });
          }
        }
        if (!detail.playlists.length) {
          detail.playlists.push({
            id: "2", label: "追影", kind: "main",
            episodes: [{ id: vid + "@@2@@1", index: 1, label: "正片" }],
          });
        }
        return detail;
      },

      async resolvePlayback(params, ctx) {
        const parts = String(params.episodeId || "").split("@@").filter(Boolean);
        const code = parts[0] || String(params.mediaId || "");
        const sid = parts[1] || params.playlistId || "2";
        const nid = parts[2] || "1";
        let url = "";
        for (let i = 0; i < 2 && !url; i++) {
          url = await playUrl(code, sid, nid, ctx && ctx.signal);
        }
        const headers = { "User-Agent": UA, "Referer": "https://" + host + "/" };
        if (url) {
          const format = /\.m3u8(\?|$)/i.test(url) ? "hls" : "progressive";
          return { streams: [{ url, kind: "media", format, headers }] };
        }
        // 取链失败：回播放页作 external，至少能跳浏览器看
        return {
          streams: [{
            url: "https://" + host + "/play/" + code + "-" + sid + "-" + nid + ".html",
            kind: "external", external: { app: "浏览器" },
          }],
        };
      },

      async matchUrl(params) {
        const m = String(params.url || "").match(/\/(?:video|play)\/(\w+)(?:-(\d+)-(\d+))?\.html/);
        if (!m) return null;
        const out = { mediaId: m[1] };
        if (m[2] && m[3]) out.episodeId = m[1] + "@@" + m[2] + "@@" + m[3];
        return out;
      },
    },
  };
}
