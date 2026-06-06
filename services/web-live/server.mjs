import crypto from 'node:crypto';
import http from 'node:http';
import { URL } from 'node:url';

const PORT = Number.parseInt(process.env.PORT || '3000', 10);
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC_BASE_URL = process.env.PUBLIC_BASE_URL || '';
const API_TOKEN = process.env.WEB_LIVE_API_TOKEN || '';
const DOUYIN_COOKIE = process.env.DOUYIN_COOKIE || '';
const REQUEST_TIMEOUT_MS = Number.parseInt(process.env.REQUEST_TIMEOUT_MS || '12000', 10);
const BROWSER_UA = process.env.BROWSER_UA ||
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

const PLATFORM_HOST_ALLOWLIST = {
  huya: [/\.huya\.com$/i, /^huya\.com$/i, /\.msstatic\.com$/i, /^msstatic\.com$/i],
  bilibili: [/\.bilibili\.com$/i, /^bilibili\.com$/i, /\.bilivideo\.com$/i, /^bilivideo\.com$/i],
  douyin: [/\.douyin\.com$/i, /^douyin\.com$/i, /\.douyincdn\.com$/i, /^douyincdn\.com$/i, /\.bytegoofy\.com$/i, /^bytegoofy\.com$/i, /\.bytedance\.com$/i, /^bytedance\.com$/i]
};

function json(res, statusCode, body, extraHeaders = {}) {
  const payload = JSON.stringify(body, null, 2);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    ...extraHeaders
  });
  res.end(payload);
}

function text(res, statusCode, body, contentType = 'text/plain; charset=utf-8') {
  res.writeHead(statusCode, {
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*'
  });
  res.end(body);
}

function requireAuth(req, res) {
  if (!API_TOKEN) return true;
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : req.headers['x-api-token'];
  if (token === API_TOKEN) return true;
  json(res, 401, { error: 'unauthorized' });
  return false;
}

async function fetchWithTimeout(url, init = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function getRequestOrigin(req) {
  if (PUBLIC_BASE_URL) return PUBLIC_BASE_URL.replace(/\/$/, '');
  const proto = req.headers['x-forwarded-proto'] || 'http';
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  return `${proto}://${host}`;
}

function proxyUrl(req, streamUrl, type, platform) {
  const origin = getRequestOrigin(req);
  const params = new URLSearchParams({ url: streamUrl, platform });
  return `${origin}/proxy/${type}?${params.toString()}`;
}

function getHuyaAntiCode(oldAntiCode, streamName) {
  const paramsT = 100;
  const sdkVersion = 2403051612;
  const now = Date.now();
  const sdkSid = now;
  const initUuid = (Math.floor((now % 10000000000) * 1000) + Math.floor(1000 * Math.random())) % 4294967295;
  const uid = Math.floor(Math.random() * (1400009999999 - 1400000000000 + 1)) + 1400000000000;
  const seqId = uid + sdkSid;
  const targetUnixTime = Math.floor((now + 110624) / 1000);
  const wsTime = targetUnixTime.toString(16).toLowerCase();

  const urlQuery = new URLSearchParams(oldAntiCode);
  const fm = urlQuery.get('fm');
  if (!fm) return oldAntiCode;

  const wsSecretPrefix = Buffer.from(decodeURIComponent(fm), 'base64').toString().split('_')[0];
  const wsSecretHash = crypto.createHash('md5').update(`${seqId}|${urlQuery.get('ctype')}|${paramsT}`).digest('hex');
  const wsSecret = `${wsSecretPrefix}_${uid}_${streamName}_${wsSecretHash}_${wsTime}`;
  const wsSecretMd5 = crypto.createHash('md5').update(wsSecret).digest('hex');

  return `wsSecret=${wsSecretMd5}&wsTime=${wsTime}&seqid=${seqId}&ctype=${urlQuery.get('ctype')}&ver=1&fs=${urlQuery.get('fs')}&uuid=${initUuid}&u=${uid}&t=${paramsT}&sv=${sdkVersion}&sdk_sid=${sdkSid}&codec=264`;
}

async function resolveHuya(roomId) {
  const response = await fetchWithTimeout(`https://www.huya.com/${encodeURIComponent(roomId)}`, {
    headers: { 'User-Agent': BROWSER_UA }
  });
  if (!response.ok) throw new Error(`虎牙房间页请求失败: HTTP ${response.status}`);

  const html = await response.text();
  const match = html.match(/stream:\s*(\{"data".*?),"iWebDefaultBitRate"/);
  if (!match) throw new Error('未找到虎牙直播数据');

  const payload = JSON.parse(`${match[1]}}`);
  const gameLiveInfo = payload.data?.[0]?.gameLiveInfo;
  const streamInfo = payload.data?.[0]?.gameStreamInfoList?.[0];
  if (!streamInfo) throw new Error('虎牙直播未开启');

  const { sFlvUrl, sStreamName, sFlvUrlSuffix, sFlvAntiCode } = streamInfo;
  const antiCode = getHuyaAntiCode(sFlvAntiCode, sStreamName);
  return {
    platform: 'huya',
    type: 'flv',
    originalUrl: `${sFlvUrl}/${sStreamName}.${sFlvUrlSuffix}?${antiCode}`,
    name: gameLiveInfo?.nick || '',
    title: gameLiveInfo?.introduction || ''
  };
}

async function resolveBilibili(roomId) {
  const headers = {
    'User-Agent': BROWSER_UA,
    'Referer': 'https://live.bilibili.com/'
  };

  const roomInitRes = await fetchWithTimeout(`https://api.live.bilibili.com/room/v1/Room/room_init?id=${encodeURIComponent(roomId)}`, { headers });
  const roomInitData = await roomInitRes.json();
  if (roomInitData.code !== 0) throw new Error(roomInitData.message || '获取 B 站房间信息失败');

  const roomData = roomInitData.data;
  if (roomData.live_status !== 1) throw new Error('B 站直播未开启');

  const realRoomId = roomData.room_id;
  const uid = roomData.uid;
  let ownerName = '';
  let title = '';

  try {
    const userRes = await fetchWithTimeout(`https://api.live.bilibili.com/live_user/v1/Master/info?uid=${uid}`, { headers });
    const userData = await userRes.json();
    ownerName = userData.code === 0 ? userData.data?.info?.uname || '' : '';
  } catch (error) {
    console.warn('获取 B 站主播信息失败:', error.message);
  }

  try {
    const roomInfoRes = await fetchWithTimeout(`https://api.live.bilibili.com/room/v1/Room/get_info?room_id=${realRoomId}`, { headers });
    const roomInfoData = await roomInfoRes.json();
    title = roomInfoData.code === 0 ? roomInfoData.data?.title || '' : '';
  } catch (error) {
    console.warn('获取 B 站房间标题失败:', error.message);
  }

  const playInfoUrl = `https://api.live.bilibili.com/xlive/web-room/v2/index/getRoomPlayInfo?room_id=${realRoomId}&protocol=0,1&format=0,1,2&codec=0,1&qn=10000&platform=web&ptype=8`;
  const playInfoRes = await fetchWithTimeout(playInfoUrl, { headers });
  const playInfoData = await playInfoRes.json();
  if (playInfoData.code !== 0) throw new Error(playInfoData.message || '获取 B 站播放信息失败');

  const streamList = playInfoData.data?.playurl_info?.playurl?.stream || [];
  for (const stream of streamList) {
    for (const format of stream.format || []) {
      if (format.format_name !== 'ts') continue;
      for (const codec of format.codec || []) {
        const urlInfo = codec.url_info?.[0];
        if (urlInfo?.host && codec.base_url) {
          return {
            platform: 'bilibili',
            type: 'm3u8',
            originalUrl: `${urlInfo.host}${codec.base_url}${urlInfo.extra || ''}`,
            name: ownerName,
            title
          };
        }
      }
    }
  }

  throw new Error('未找到 B 站 m3u8 地址');
}

async function resolveDouyin(roomId) {
  const headers = {
    'User-Agent': BROWSER_UA,
    'Referer': 'https://live.douyin.com/'
  };
  if (DOUYIN_COOKIE) headers.Cookie = DOUYIN_COOKIE;

  const params = new URLSearchParams({
    aid: '6383',
    app_name: 'douyin_web',
    live_id: '1',
    device_platform: 'web',
    language: 'zh-CN',
    browser_language: 'zh-CN',
    browser_platform: 'Win32',
    browser_name: 'Chrome',
    browser_version: '120.0.0.0',
    web_rid: roomId,
    msToken: ''
  });

  const response = await fetchWithTimeout(`https://live.douyin.com/webcast/room/web/enter/?${params.toString()}`, { headers });
  const data = await response.json();
  const roomData = data.data?.data?.[0];
  if (!roomData) throw new Error('获取抖音直播间信息失败');
  if (roomData.status !== 2) throw new Error('抖音直播未开启');

  const hlsPullUrlMap = roomData.stream_url?.hls_pull_url_map;
  if (!hlsPullUrlMap) throw new Error('未找到抖音 m3u8 地址');

  const originalUrl = hlsPullUrlMap.ORIGIN || hlsPullUrlMap.FULL_HD1 || hlsPullUrlMap.HD1 || hlsPullUrlMap.SD1 || hlsPullUrlMap.SD2 || Object.values(hlsPullUrlMap)[0];
  if (!originalUrl) throw new Error('未找到可用的抖音 m3u8 地址');

  return {
    platform: 'douyin',
    type: 'm3u8',
    originalUrl,
    name: data.data?.user?.nickname || '',
    title: roomData.title || ''
  };
}

async function resolveStream(platform, roomId) {
  if (platform === 'huya') return resolveHuya(roomId);
  if (platform === 'bilibili') return resolveBilibili(roomId);
  if (platform === 'douyin') return resolveDouyin(roomId);
  throw new Error(`不支持的平台: ${platform}`);
}

function getReferer(platform, targetUrl) {
  if (platform === 'bilibili' || targetUrl.includes('bilivideo.com') || targetUrl.includes('bilibili.com')) return 'https://live.bilibili.com/';
  if (platform === 'douyin' || targetUrl.includes('douyin.com') || targetUrl.includes('douyincdn.com')) return 'https://live.douyin.com/';
  return 'https://www.huya.com/';
}

function assertProxyTargetAllowed(targetUrl, platform) {
  const parsed = new URL(targetUrl);
  if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('仅允许代理 http/https URL');
  const rules = PLATFORM_HOST_ALLOWLIST[platform] || Object.values(PLATFORM_HOST_ALLOWLIST).flat();
  if (!rules.some((rule) => rule.test(parsed.hostname))) {
    throw new Error(`不允许代理该域名: ${parsed.hostname}`);
  }
}

function getBaseUrl(targetUrl) {
  const url = new URL(targetUrl);
  const parts = url.pathname.split('/');
  parts.pop();
  return `${url.protocol}//${url.host}${parts.join('/')}`;
}

function absolutizeM3u8(content, baseUrl) {
  return content.split('\n').map((line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) return line;
    if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) return line;
    if (trimmed.startsWith('/')) {
      const base = new URL(baseUrl);
      return `${base.protocol}//${base.host}${trimmed}`;
    }
    return `${baseUrl}/${trimmed}`;
  }).join('\n');
}

async function handleStream(req, res, url) {
  if (!requireAuth(req, res)) return;
  const platform = url.searchParams.get('platform') || '';
  const roomId = url.searchParams.get('roomId') || url.searchParams.get('room') || '';
  const direct = url.searchParams.get('direct') === '1';
  if (!platform || !roomId) return json(res, 400, { error: '缺少 platform 或 roomId 参数' });

  const stream = await resolveStream(platform, roomId);
  const proxiedUrl = proxyUrl(req, stream.originalUrl, stream.type, stream.platform);
  json(res, 200, {
    ...stream,
    roomId,
    url: direct ? stream.originalUrl : proxiedUrl,
    proxyUrl: proxiedUrl
  });
}

async function handleProxy(_req, res, url) {
  const targetUrl = url.searchParams.get('url');
  const platform = url.searchParams.get('platform') || '';
  if (!targetUrl) return json(res, 400, { error: '缺少 url 参数' });
  assertProxyTargetAllowed(targetUrl, platform);

  const response = await fetchWithTimeout(targetUrl, {
    headers: {
      'User-Agent': BROWSER_UA,
      'Referer': getReferer(platform, targetUrl)
    }
  });
  if (!response.ok) return json(res, 502, { error: `上游直播流请求失败: HTTP ${response.status}` });

  const contentType = response.headers.get('content-type') || '';
  const isM3u8 = url.pathname.endsWith('.m3u8') || targetUrl.includes('.m3u8') || contentType.includes('mpegurl') || contentType.includes('vnd.apple.mpegurl');
  if (isM3u8) {
    const content = await response.text();
    text(res, 200, absolutizeM3u8(content, getBaseUrl(targetUrl)), 'application/vnd.apple.mpegurl; charset=utf-8');
    return;
  }

  res.writeHead(200, {
    'Content-Type': contentType || 'application/octet-stream',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*'
  });
  if (!response.body) {
    res.end();
    return;
  }
  const reader = response.body.getReader();
  const pump = async () => {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      res.write(Buffer.from(value));
    }
    res.end();
  };
  await pump();
}

function handleRoot(res) {
  json(res, 200, {
    name: 'MoonTVPlus Web Live Service',
    endpoints: {
      health: '/health',
      stream: '/stream?platform=huya|bilibili|douyin&roomId=<房间号>',
      streamDirect: '/stream?platform=bilibili&roomId=<房间号>&direct=1',
      proxy: '/proxy/proxy.m3u8?platform=bilibili&url=<encoded-stream-url>'
    },
    auth: API_TOKEN ? 'enabled: use Authorization: Bearer <WEB_LIVE_API_TOKEN>' : 'disabled'
  });
}

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, OPTIONS',
        'Access-Control-Allow-Headers': 'Authorization, X-API-Token, Content-Type'
      });
      res.end();
      return;
    }

    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' }, { Allow: 'GET, OPTIONS' });
    if (url.pathname === '/' || url.pathname === '/docs') return handleRoot(res);
    if (url.pathname === '/health') return json(res, 200, { ok: true });
    if (url.pathname === '/stream') return await handleStream(req, res, url);
    if (url.pathname.startsWith('/proxy/')) return await handleProxy(req, res, url);
    return json(res, 404, { error: 'not found' });
  } catch (error) {
    console.error(error);
    json(res, 500, { error: error instanceof Error ? error.message : 'internal server error' });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`MoonTVPlus web live service listening on http://${HOST}:${PORT}`);
});
