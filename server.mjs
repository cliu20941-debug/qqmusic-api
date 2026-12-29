/**
 * QQ 音乐自建代理服务（零依赖，Node 18+）
 * 用途：给自己的网站/小程序接入 QQ 音乐搜索、直链、歌词、榜单、音频转发
 * 关键点：QQ 音乐音频直链有 Referer 校验 + vkey 20 分钟过期，必须服务端代理
 */
import http from 'node:http';
import { URL, pathToFileURL } from 'node:url';

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
// 可选：登录后从 y.qq.com 复制完整 Cookie（含 uin、qqmusic_key），用于 320k/flac 与会员库
const COOKIE = process.env.QQ_COOKIE || '';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36';

const QUALITY = {
  128: (mid) => `M500${mid}${mid}.mp3`,
  320: (mid) => `M800${mid}${mid}.mp3`,
  192: (mid) => `C400${mid}${mid}.m4a`,
  flac: (mid) => `F000${mid}${mid}.flac`,
};

const cache = new Map();
const TTL = { search: 300_000, vkey: 540_000, lyric: 3_600_000, toplist: 600_000 };

function cacheGet(key) {
  const hit = cache.get(key);
  if (!hit) return null;
  if (Date.now() > hit.exp) {
    cache.delete(key);
    return null;
  }
  return hit.val;
}
function cacheSet(key, val, ttl) {
  if (cache.size > 2000) cache.clear();
  cache.set(key, { val, exp: Date.now() + ttl });
}

function qqHeaders(referer = 'https://y.qq.com/') {
  const h = { 'User-Agent': UA, Referer: referer, Origin: 'https://y.qq.com' };
  if (COOKIE) h.Cookie = COOKIE;
  return h;
}

async function qqJson(url, { referer, method = 'GET', body } = {}) {
  const res = await fetch(url, {
    method,
    headers: { ...qqHeaders(referer), ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body,
    signal: AbortSignal.timeout(12_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`QQ 接口 HTTP ${res.status}: ${text.slice(0, 120)}`);
  const cleaned = text.replace(/^callback\(/, '').replace(/\)$/, '').trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    throw new Error(`QQ 接口返回非 JSON: ${cleaned.slice(0, 120)}`);
  }
}

/* ---------------- 搜索 ---------------- */
export async function search(kw, page = 1, limit = 20) {
  const key = `s:${kw}:${page}:${limit}`;
  const cached = cacheGet(key);
  if (cached) return cached;
  const u = new URL('https://c.y.qq.com/soso/fcgi-bin/client_search_cp');
  const p = u.searchParams;
  p.set('ct', '24');
  p.set('qqmusic_ver', '1298');
  p.set('new_json', '1');
  p.set('remoteplace', 'txt.yqq.center');
  p.set('t', '0');
  p.set('aggr', '1');
  p.set('cr', '1');
  p.set('catZhida', '1');
  p.set('lossless', '0');
  p.set('flag_qc', '0');
  p.set('p', String(page));
  p.set('n', String(limit));
  p.set('w', kw);
  p.set('format', 'json');
  p.set('inCharset', 'utf8');
  p.set('outCharset', 'utf-8');
  p.set('notice', '0');
  p.set('platform', 'yqq.json');
  p.set('needNewCode', '0');

  const data = await qqJson(u.toString(), { referer: 'https://y.qq.com/' });
  const list = data?.data?.song?.list || [];
  const out = {
    total: data?.data?.song?.totalnum ?? list.length,
    songs: list.map((s) => ({
      mid: s.mid || s.songmid,
      name: s.name || s.songname,
      singers: (s.singer || []).map((x) => x.name).join(' / '),
      album: s.album?.name || s.albumname || '',
      duration: s.interval || 0,
      pay: s.pay?.play || 0, // 0 免费 1 需会员
      cover: s.album?.mid
        ? `https://y.qq.com/music/photo_new/T002R300x300M000${s.album.mid}.jpg`
        : '',
    })),
  };
  cacheSet(key, out, TTL.search);
  return out;
}

/* ---------------- 直链（vkey） ---------------- */
export async function getVkey(mid, quality = 320) {
  const q = QUALITY[quality] ? Number(quality) || quality : 320;
  const key = `v:${mid}:${q}`;
  const cached = cacheGet(key);
  if (cached) return cached;

  const guid = String(Math.floor(1e9 + Math.random() * 9e9));
  const filename = QUALITY[q](mid);
  const payload = {
    req_0: {
      module: 'vkey.GetVkeyServer',
      method: 'CgiGetVkey',
      param: {
        guid,
        songmid: [mid],
        songtype: [0],
        uin: '0',
        loginUin: '0',
        hostUin: '0',
        platform: 'yqq.json',
        needNewCode: 0,
        filename: [filename],
      },
    },
    comm: { uin: 0, format: 'json', ct: 24, cv: 0 },
  };
  const data = await qqJson('https://u.y.qq.com/cgi-bin/musicu.fcg', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  const info = data?.req_0?.data?.midurlinfo?.[0];
  const purl = info?.purl || '';
  const sip = data?.req_0?.data?.sip?.[0] || 'https://dl.stream.qqmusic.qq.com/';
  const out = purl
    ? { mid, quality: q, url: `${sip}${purl}`, exp: info?.vkey ? 540 : 0 }
    : { mid, quality: q, url: '', exp: 0, reason: '无播放权限（会员/付费曲或需要 Cookie）' };
  cacheSet(key, out, TTL.vkey);
  return out;
}

/* ---------------- 歌词 ---------------- */
export async function lyric(mid) {
  const key = `l:${mid}`;
  const cached = cacheGet(key);
  if (cached) return cached;
  const u = new URL('https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg');
  u.searchParams.set('songmid', mid);
  u.searchParams.set('g_tk', '5381');
  u.searchParams.set('format', 'json');
  u.searchParams.set('inCharset', 'utf8');
  u.searchParams.set('outCharset', 'utf-8');
  u.searchParams.set('nobase64', '1');
  u.searchParams.set('loginUin', '0');
  u.searchParams.set('hostUin', '0');
  u.searchParams.set('platform', 'yqq.json');
  u.searchParams.set('needNewCode', '0');
  const data = await qqJson(u.toString(), { referer: 'https://y.qq.com/portal/player.html' });
  let text = data?.lyric || '';
  if (text && !text.includes('[')) {
    try {
      text = Buffer.from(text, 'base64').toString('utf8');
    } catch {
      /* 保留原文 */
    }
  }
  const transl = data?.trans || '';
  const out = { mid, lyric: text, translation: transl };
  cacheSet(key, out, TTL.lyric);
  return out;
}

/* ---------------- 榜单 ---------------- */
export async function toplist(topId = 26, num = 20) {
  const key = `t:${topId}:${num}`;
  const cached = cacheGet(key);
  if (cached) return cached;
  const payload = {
    req_1: {
      module: 'musicToplist.ToplistInfoServer',
      method: 'GetDetail',
      param: { topId: Number(topId), offset: 0, num, period: '', page: 1 },
    },
    comm: { ct: 24, cv: 0 },
  };
  const data = await qqJson('https://u.y.qq.com/cgi-bin/musicu.fcg', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  const list = data?.req_1?.data?.songInfoList || [];
  const out = {
    topId: Number(topId),
    songs: list.map((s) => ({
      mid: s.mid,
      name: s.title || s.name,
      singers: (s.singer || []).map((x) => x.name).join(' / '),
      album: s.album?.name || '',
      duration: s.interval || 0,
    })),
  };
  cacheSet(key, out, TTL.toplist);
  return out;
}

/* ---------------- 音频转发（解决 Referer / CORS） ---------------- */
async function streamAudio(req, res, mid, quality) {
  const v = await getVkey(mid, quality);
  if (!v.url) return sendJson(res, 403, { ok: false, error: v.reason });
  const headers = { 'User-Agent': UA, Referer: 'https://y.qq.com/', Origin: 'https://y.qq.com' };
  if (req.headers.range) headers.Range = req.headers.range;
  const upstream = await fetch(v.url, { headers, signal: AbortSignal.timeout(30_000) });
  res.writeHead(upstream.status, {
    'Content-Type': upstream.headers.get('content-type') || 'audio/mpeg',
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'public, max-age=600',
    'Access-Control-Allow-Origin': '*',
    ...(upstream.headers.get('content-range') ? { 'Content-Range': upstream.headers.get('content-range') } : {}),
    ...(upstream.headers.get('content-length') ? { 'Content-Length': upstream.headers.get('content-length') } : {}),
  });
  if (!upstream.body) return res.end();
  for await (const chunk of upstream.body) res.write(chunk);
  res.end();
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function router(req, res) {
  const u = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const q = u.searchParams;
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Allow-Methods': 'GET,OPTIONS',
    });
    return res.end();
  }
  try {
    switch (u.pathname) {
      case '/health':
        return sendJson(res, 200, { ok: true, cookie: Boolean(COOKIE), time: Date.now() });
      case '/api/search': {
        const kw = q.get('kw') || q.get('key') || q.get('name');
        if (!kw) return sendJson(res, 400, { ok: false, error: '缺少 kw 参数' });
        const data = await search(kw, Number(q.get('page') || 1), Math.min(Number(q.get('limit') || 20), 50));
        return sendJson(res, 200, { ok: true, ...data });
      }
      case '/api/url': {
        const mid = q.get('mid');
        if (!mid) return sendJson(res, 400, { ok: false, error: '缺少 mid 参数' });
        const v = await getVkey(mid, q.get('quality') || 320);
        return sendJson(res, 200, { ok: Boolean(v.url), ...v });
      }
      case '/api/lyric': {
        const mid = q.get('mid');
        if (!mid) return sendJson(res, 400, { ok: false, error: '缺少 mid 参数' });
        return sendJson(res, 200, { ok: true, ...(await lyric(mid)) });
      }
      case '/api/toplist': {
        const data = await toplist(q.get('id') || 26, Math.min(Number(q.get('limit') || 20), 50));
        return sendJson(res, 200, { ok: true, ...data });
      }
      case '/api/stream': {
        const mid = q.get('mid');
        if (!mid) return sendJson(res, 400, { ok: false, error: '缺少 mid 参数' });
        return await streamAudio(req, res, mid, q.get('quality') || 320);
      }
      default:
        return sendJson(res, 404, { ok: false, error: '未知路由', routes: ['/health', '/api/search', '/api/url', '/api/lyric', '/api/toplist', '/api/stream'] });
    }
  } catch (err) {
    return sendJson(res, 502, { ok: false, error: String(err.message || err) });
  }
}

export function createServer() {
  return http.createServer(router);
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  createServer().listen(PORT, HOST, () => {
    console.log(`QQ 音乐代理已启动: http://${HOST}:${PORT}`);
    console.log(`Cookie: ${COOKIE ? '已配置（可使用 320k/flac）' : '未配置（仅免费曲目 128k/320k）'}`);
  });
}