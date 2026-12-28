'use strict';

const net = require('net');
const cheerio = require('cheerio');
const BaseSite = require('../site-base');
const { rawGet, sleep, globalJar } = require('../http');

// ── Configuration ─────────────────────────────────────────────────────────
const DEFAULT_DOMAINS = [
  'hubcloud.art', 'hubcloud.pw', 'hubcloud.cx', 'hubcloud.mov',
  'hubcloud.ist', 'hubcloud.ink', 'hubcloud.in', 'hubcloud.fans',
  'hubcloud.club', 'hubcloud.one', 'hubcloud.fit', 'hubcloud.bz',
  'zee4k.lol',
];

const CONFIG = {
  REQUEST_TIMEOUT_MS: Number(process.env.HUBCLOUD_TIMEOUT_MS) || 15000,
  OVERALL_TIMEOUT_MS: Number(process.env.HUBCLOUD_OVERALL_TIMEOUT_MS) || 35000,
  HOST_BATCH_SIZE: 3,
  MAX_RETRIES: 1,
  CACHE_TTL_MS: Number(process.env.HUBCLOUD_CACHE_TTL_MS) || 120000, // 2 min
  MAX_CACHE_SIZE: 200,
};

// ── Structured Error ──────────────────────────────────────────────────────
class HubCloudError extends Error {
  constructor(code, message, statusCode = 502, details = {}) {
    super(message);
    this.name = 'HubCloudError';
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }
}

// ── Lightweight TTL Cache ─────────────────────────────────────────────────
const _cache = new Map();

function _getCache(key) {
  const entry = _cache.get(key);
  if (!entry) return null;
  if (Date.now() >= entry.expiresAt) {
    _cache.delete(key);
    return null;
  }
  return entry.value;
}

function _setCache(key, value, servers = []) {
  let ttl = CONFIG.CACHE_TTL_MS;

  // Signed R2 URLs ki actual expiry check karke TTL clamp karein
  const now = Date.now();
  for (const s of servers) {
    const expAt = _parseSignedExpiryMs(s.url);
    if (expAt && expAt > now) {
      const remaining = expAt - now - 15000; // 15s safety buffer
      if (remaining > 0 && remaining < ttl) ttl = remaining;
    }
  }

  if (ttl < 5000) return; // bahut kam bacha ho to cache na karein

  if (_cache.size >= CONFIG.MAX_CACHE_SIZE) {
    const oldestKey = _cache.keys().next().value;
    if (oldestKey !== undefined) _cache.delete(oldestKey);
  }

  _cache.set(key, { value, expiresAt: now + ttl });
}

function _parseSignedExpiryMs(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const amzDate = u.searchParams.get('X-Amz-Date');       // e.g. 20261228T120000Z
    const amzExp  = u.searchParams.get('X-Amz-Expires');    // seconds
    if (!amzDate || !amzExp) return null;
    const m = amzDate.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/i);
    if (!m) return null;
    const startMs = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
    const expSec = Number(amzExp);
    return Number.isFinite(expSec) ? startMs + expSec * 1000 : null;
  } catch (_) {
    return null;
  }
}

// ── SSRF Protection ───────────────────────────────────────────────────────
function _isPrivateIp(ip) {
  const family = net.isIP(ip);
  if (family === 4) {
    const [a, b] = ip.split('.').map(Number);
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    return false;
  }
  if (family === 6) {
    const norm = ip.toLowerCase();
    if (norm === '::1' || norm === '::') return true;
    if (norm.startsWith('fc') || norm.startsWith('fd')) return true; // ULA
    if (norm.startsWith('fe80:')) return true; // link-local
    if (norm.startsWith('::ffff:')) {
      return _isPrivateIp(norm.slice(7));
    }
    return false;
  }
  return false;
}

function _isSafePublicUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) {
      return false;
    }
    if (net.isIP(host) && _isPrivateIp(host)) return false;
    return true;
  } catch (_) {
    return false;
  }
}

// ── HTTP Helper with Retry + Backoff ──────────────────────────────────────
async function _requestWithRetry(url, opts = {}, retries = CONFIG.MAX_RETRIES) {
  if (!_isSafePublicUrl(url)) {
    throw new HubCloudError('UNSAFE_URL', `Blocked non-public URL: ${url}`, 400);
  }

  const reqOpts = {
    timeout: CONFIG.REQUEST_TIMEOUT_MS,
    ...opts,
  };

  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await rawGet(url, reqOpts);
      const retryableStatus = res && (res.status === 429 || (res.status >= 500 && res.status <= 599));
      if (retryableStatus && attempt < retries) {
        await sleep(250 * 2 ** attempt);
        continue;
      }
      return res;
    } catch (err) {
      lastErr = err;
      const msg = String(err?.code || err?.message || '');
      const isTransient = /ETIMEDOUT|ECONNRESET|EAI_AGAIN|ECONNREFUSED|timeout|socket/i.test(msg);
      if (isTransient && attempt < retries) {
        await sleep(250 * 2 ** attempt);
        continue;
      }
      break;
    }
  }

  throw lastErr || new HubCloudError('UPSTREAM_ERROR', 'Upstream request failed', 502);
}

// ── Main Class ────────────────────────────────────────────────────────────
class HubCloud extends BaseSite {
  constructor() {
    super();
    this.name    = 'HubCloud';
    this.id      = 'hubcloud';
    this.version = '3.0.0';
    this.domains = _loadDomains();
  }

  extract(url) {
    let u;
    try {
      u = new URL(url);
    } catch (_) {
      throw new HubCloudError('INVALID_URL', 'HubCloud: invalid URL provided', 400);
    }

    if (!_isSafePublicUrl(url)) {
      throw new HubCloudError('UNSAFE_URL', 'HubCloud: URL protocol or host is not allowed', 400);
    }

    let match = u.pathname.match(
      /\/(drive|d|file|video|box|v|embed|download|watch)\/([a-zA-Z0-9_-]{4,})/i
    );

    if (!match) {
      const parts = u.pathname.split('/').filter(Boolean);
      if (parts.length >= 2 && /^[a-zA-Z0-9_-]{5,}$/.test(parts[parts.length - 1])) {
        match = [u.pathname, parts[parts.length - 2].toLowerCase(), parts[parts.length - 1]];
      } else if (parts.length === 1 && /^[a-zA-Z0-9_-]{6,}$/.test(parts[0])) {
        match = [u.pathname, 'drive', parts[0]];
      }
    }

    if (!match) {
      throw new HubCloudError('INVALID_URL', 'HubCloud: cannot extract file ID from URL', 400);
    }

    return {
      pathType: match[1].toLowerCase(),
      id: match[2],
      host: u.hostname,
      token: u.searchParams.get('t') || null,
    };
  }

  validate(html) {
    const ok = typeof html === 'string' && html.length > 200 && (
      html.includes('card-header') ||
      html.includes('gamerxyt') ||
      html.includes('hubcloud.php') ||
      html.includes('hubvid') ||
      html.includes('Download [') ||
      html.includes('Generate Direct Download') ||
      html.includes('id="download"') ||
      html.includes("id='download'") ||
      /r2\.cloudflarestorage\.com/i.test(html) ||
      /pixeldrain\.(?:com|dev|net)/i.test(html) ||
      /\/drive\/zd\//i.test(html) ||
      /t3dl\.php/i.test(html) ||
      /[?&]t=[a-f0-9]{8,}/i.test(html)
    );
    return {
      valid: ok,
      reason: ok ? '' : 'Missing expected HubCloud structure',
    };
  }

  async bypass(url, options = {}) {
    const { id, pathType, host: initialHost, token: existingToken } = this.extract(url);
    const cacheKey = `${pathType}:${id}`;

    if (!options.bypassCache) {
      const cached = _getCache(cacheKey);
      if (cached) {
        return { ...cached, cached: true };
      }
    }

    const deadline = Date.now() + CONFIG.OVERALL_TIMEOUT_MS;
    const { html1, url1 } = await this._fetchStage1(url, initialHost, pathType, id, deadline);

    if (!html1) {
      throw new HubCloudError('NOT_FOUND', `HubCloud: file not found (${id})`, 404, { id, pathType });
    }

    const $1 = cheerio.load(html1);
    const meta = _parseMeta($1, html1);

    globalJar.set('xla', 's4t');
    globalJar.set('xyt', '1');

    const isBoxFlow =
      pathType === 'box' ||
      /\/box\//i.test(url1 || '') ||
      /\/box\//i.test(url);

    let finalHtml = html1;
    let finalPage = url1;
    let usedFlow  = isBoxFlow ? 'box' : 'drive';

    // ── Stage 2: Resolve token page ───────────────────────────────────
    if (isBoxFlow) {
      let genUrl = null;
      if (existingToken || /[?&]t=[a-f0-9]+/i.test(url1)) {
        genUrl = url1;
      } else {
        genUrl = _extractBoxToken($1, html1, url1, id);
      }

      if (!genUrl) {
        genUrl = _extractTokenUrl($1, html1, url1);
        if (genUrl) usedFlow = 'drive';
      }

      if (!genUrl) {
        const early = await _parseServers($1, html1, url1);
        if (early.length) {
          early.sort((a, b) => _priority(a.server) - _priority(b.server));
          const result = this._result(id, meta, early, { final_page: url1, flow: 'box-direct' });
          _setCache(cacheKey, result, early);
          return result;
        }
        _logDebug('box token not found', url1, html1);
        throw new HubCloudError('TOKEN_MISSING', 'HubCloud: box generate token not found', 502, { url: url1 });
      }

      await sleep(usedFlow === 'box' ? 800 : 2000);

      const r2 = await _requestWithRetry(genUrl, {
        referer: url1,
        headers: { Accept: 'text/html,*/*' },
        timeout: 20000,
      });
      finalHtml = typeof r2.body === 'string' ? r2.body : '';
      finalPage = r2.finalUrl || genUrl;

      if (!finalHtml || finalHtml.length < 200) {
        throw new HubCloudError('EMPTY_PAGE', 'HubCloud: box generate page empty', 502, { url: finalPage });
      }
    } else {
      let tokenUrl = _extractTokenUrl($1, html1, url1);

      if (!tokenUrl) {
        tokenUrl = _extractBoxToken($1, html1, url1, id);
        if (tokenUrl) usedFlow = 'box';
      }

      if (!tokenUrl) {
        const early = await _parseServers($1, html1, url1);
        if (early.length) {
          early.sort((a, b) => _priority(a.server) - _priority(b.server));
          const result = this._result(id, meta, early, { final_page: url1, flow: 'direct' });
          _setCache(cacheKey, result, early);
          return result;
        }
        _logDebug('token not found', url1, html1);
        throw new HubCloudError('TOKEN_MISSING', 'HubCloud: token URL not found', 502, { url: url1 });
      }

      await sleep(usedFlow === 'box' ? 800 : 2000);

      const r2 = await _requestWithRetry(tokenUrl, {
        referer: url1,
        headers: { Accept: 'text/html,*/*' },
        timeout: 20000,
      });
      finalHtml = typeof r2.body === 'string' ? r2.body : '';
      finalPage = r2.finalUrl || tokenUrl;
    }

    // ── Stage 3: Extract & resolve all endpoints ──────────────────────
    const $2 = cheerio.load(finalHtml);
    let servers = await _parseServers($2, finalHtml, finalPage);

    if (servers.length === 0 && finalHtml !== html1) {
      servers = await _parseServers($1, html1, url1);
      if (servers.length > 0) finalPage = url1;
    }

    if (servers.length === 0) {
      _logDebug('no download links found', finalPage, finalHtml);
      throw new HubCloudError('NO_LINKS', 'HubCloud: no download links found — token expired', 502, { url: finalPage });
    }

    servers.sort((a, b) => _priority(a.server) - _priority(b.server));

    const result = this._result(id, meta, servers, {
      final_page: finalPage,
      flow: usedFlow,
    });
    _setCache(cacheKey, result, servers);
    return result;
  }

  /**
   * Stage 1: pehle original URL try karo; fail hone par bounded parallel
   * batches (HOST_BATCH_SIZE) mein mirror domains try karo.
   */
  async _fetchStage1(url, initialHost, pathType, id, deadline) {
    try {
      const directRes = await _requestWithRetry(url, { referer: 'https://www.google.com/' });
      if (
        directRes.status === 200 &&
        typeof directRes.body === 'string' &&
        directRes.body.length > 500 &&
        this.validate(directRes.body).valid
      ) {
        return { html1: directRes.body, url1: directRes.finalUrl || url };
      }
    } catch (_) {}

    const candidateHosts = [initialHost, ...this.domains].filter(
      (h, idx, arr) => h && arr.indexOf(h) === idx
    );

    const candidatePaths = [
      `/${pathType}/${id}`,
      `/drive/${id}`,
      `/video/${id}`,
      `/box/${id}`,
      `/d/${id}`,
      `/file/${id}`,
    ].filter((p, idx, arr) => arr.indexOf(p) === idx);

    for (let i = 0; i < candidateHosts.length; i += CONFIG.HOST_BATCH_SIZE) {
      if (Date.now() >= deadline) {
        throw new HubCloudError('UPSTREAM_TIMEOUT', 'HubCloud: overall timeout while searching mirrors', 504, { id });
      }

      const batch = candidateHosts.slice(i, i + CONFIG.HOST_BATCH_SIZE);
      const results = await Promise.allSettled(
        batch.map(async (host) => {
          for (const p of candidatePaths) {
            if (Date.now() >= deadline) return null;
            const candidateUrl = `https://${host}${p}`;
            try {
              const r = await _requestWithRetry(
                candidateUrl,
                { referer: 'https://www.google.com/', timeout: Math.min(8000, CONFIG.REQUEST_TIMEOUT_MS) },
                0 // fast failover across mirrors
              );
              if (
                r.status === 200 &&
                typeof r.body === 'string' &&
                r.body.length > 500 &&
                this.validate(r.body).valid
              ) {
                return { html1: r.body, url1: r.finalUrl || candidateUrl };
              }
            } catch (_) {}
          }
          return null;
        })
      );

      for (const res of results) {
        if (res.status === 'fulfilled' && res.value) {
          return res.value;
        }
      }
    }

    return { html1: null, url1: null };
  }
}

// ── helpers ───────────────────────────────────────────────────────────────

function _loadDomains() {
  const envList = (process.env.HUBCLOUD_DOMAINS || '')
    .split(',')
    .map((d) => d.trim().toLowerCase())
    .filter(Boolean);
  return [...envList, ...DEFAULT_DOMAINS].filter((d, i, arr) => arr.indexOf(d) === i);
}

function _logDebug(tag, pageUrl, html) {
  console.error(`[hubcloud] ${tag} | url: ${pageUrl} | len: ${(html || '').length}`);
  console.error('[hubcloud] snippet:', (html || '').slice(0, 1000));
}

function _cleanUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return '';
  return rawUrl
    .replace(/\\u0026/gi, '&')
    .replace(/\\u003d/gi, '=')
    .replace(/&amp;/gi, '&')
    .replace(/\\\//g, '/')
    .replace(/\\+/g, '')
    .replace(/[)\]>'"\s]+$/g, '')
    .trim();
}

function _isAdOrJunk(url) {
  return /t\.me\/|google\.com|fontawesome|bootstrap|one\.one\.one\.one|sweetalert|bit\.ly|winexch|adsboost|bonuscaf/i.test(url);
}

function _isKnownHost(url) {
  return /t3dl\.php|\/drive\/t3|\/drive\/zd\/|r2\.cloudflare|workers\.dev|pixeldrain|fuckingfast|hbplay|gpdl|gofile|transfer\.it|\/tg\/go|cloudserver/i.test(url);
}

function _isCompleteSignedUrl(url) {
  if (!url || !/^https?:\/\//i.test(url)) return false;
  if (!/r2\.cloudflarestorage\.com/i.test(url)) return true;
  return /X-Amz-Signature=[a-f0-9]{16,}/i.test(url)
      && /X-Amz-Algorithm=/i.test(url);
}

function _parseMeta($, html) {
  const meta = {};

  const headerText = $('.card-header').first().text().replace(/\s+/g, ' ').trim()
                  || $('title').first().text().replace(/\s+/g, ' ').trim();
  if (headerText) meta.filename = headerText.slice(0, 200);

  const sz = html.match(/File Size[\s\S]{1,80}?<i[^>]*>([\d.\s]+[KMGT]?B)<\/i>/i);
  if (sz) meta.size = sz[1].trim();

  const tp = html.match(/File Type[\s\S]{1,80}?<i[^>]*>([^<]+)<\/i>/i);
  if (tp) meta.type = tp[1].trim();

  const dt = html.match(/Share Date[\s\S]{1,80}?<i[^>]*>([^<]+)<\/i>/i);
  if (dt) meta.date = dt[1].trim();

  return meta;
}

function _resolveCandidate(raw, pageUrl) {
  if (!raw) return null;
  let u = _cleanUrl(raw);
  if (!u || u.startsWith('#') || /^javascript:/i.test(u)) return null;
  if (!/^https?:\/\//i.test(u)) {
    if (!pageUrl) return null;
    try { u = new URL(u, pageUrl).href; } catch (_) { return null; }
  }
  if (!_isSafePublicUrl(u)) return null;
  if (pageUrl && u === pageUrl) return null;
  if (_isAdOrJunk(u) && !_isKnownHost(u)) return null;
  return u;
}

/** DOM-first (cheerio) + JS fallback token extractor */
function _extractTokenUrl($, html, pageUrl) {
  // 1. Direct DOM selectors via cheerio
  const domCandidates = [
    $('a[href*="gamerxyt"]').first().attr('href'),
    $('a[href*="hubcloud.php"]').first().attr('href'),
    $('a#download[href]').first().attr('href'),
  ];

  $('a[href]').each((_, el) => {
    const text = $(el).text().replace(/\s+/g, ' ').trim();
    if (/Generate\s+Direct/i.test(text)) {
      domCandidates.push($(el).attr('href'));
    }
  });

  const metaRefresh = $('meta[http-equiv="refresh" i]').attr('content');
  if (metaRefresh) {
    const mm = metaRefresh.match(/url=([^;\s'"]+)/i);
    if (mm) domCandidates.push(mm[1]);
  }

  for (const raw of domCandidates) {
    const resolved = _resolveCandidate(raw, pageUrl);
    if (resolved) return resolved;
  }

  // 2. Fallback regexes for <script> embedded URLs
  const jsPatterns = [
    /(?:var|let|const)\s+url\s*=\s*["'](https?:\\?\/\\?\/[^"']+)["']/i,
    /(?:window\.)?location(?:\.href)?\s*=\s*["'](https?:\\?\/\\?\/[^"']*(?:gamerxyt|hubcloud\.php)[^"']+)["']/i,
    /location\.replace\(\s*["'](https?:\\?\/\\?\/[^"']*(?:gamerxyt|hubcloud\.php)[^"']+)["']\s*\)/i,
    /(https?:\\?\/\\?\/[a-z0-9.-]*gamerxyt[a-z0-9.-]*\\?\/[^\s"'<>]+)/i,
    /(https?:\\?\/\\?\/[a-z0-9.-]+\\?\/hubcloud\.php\?[^\s"'<>]+)/i,
  ];

  for (const p of jsPatterns) {
    const m = html.match(p);
    if (!m) continue;
    const resolved = _resolveCandidate(m[1], pageUrl);
    if (resolved) return resolved;
  }

  return null;
}

/** /box/ (ya ?t=TOKEN page) se generate link nikaalta hai */
function _extractBoxToken($, html, pageUrl, id) {
  const candidates = [
    $('a#download[href*="t="]').first().attr('href'),
    $('a[href*="?t="]').first().attr('href'),
  ];

  for (const raw of candidates) {
    const u = _resolveCandidate(raw, pageUrl);
    if (u && /[?&]t=[a-f0-9]+/i.test(u)) return u;
  }

  const m = html.match(/\?t=([a-f0-9]{8,})/i);
  if (m) {
    try {
      const base = new URL(pageUrl);
      const path = /\/box\//i.test(base.pathname) ? base.pathname : `/box/${id}`;
      const u = `${base.origin}${path}?t=${m[1]}`;
      return _isSafePublicUrl(u) ? u : null;
    } catch (_) {}
  }

  return null;
}

async function _parseServers($, html, referer) {
  const links = [];
  const seen  = new Set();

  const push = (label, rawUrl, server, extra = {}) => {
    const url = _cleanUrl(rawUrl);
    if (!url || !_isSafePublicUrl(url) || seen.has(url)) return;

    if (/r2\.cloudflarestorage\.com/i.test(url) && !_isCompleteSignedUrl(url)) {
      console.warn('[hubcloud] skip incomplete R2:', url.slice(0, 90));
      return;
    }

    if ((/gamerxyt\.com|hubcloud\.php/i.test(url) || _isAdOrJunk(url)) && !_isKnownHost(url)) {
      return;
    }

    seen.add(url);
    links.push({ label, url, server, bypassed: true, ...extra });
  };

  const pending = [];

  // ── A) Labelled <a> buttons via cheerio ─────────────────────────────
  $('a[href]').each((_, el) => {
    let href = _cleanUrl($(el).attr('href') || '');
    if (!href || href.startsWith('#') || /^javascript:/i.test(href)) return;

    if (!/^https?:\/\//i.test(href)) {
      try { href = new URL(href, referer).href; } catch (_) { return; }
    }
    if (!_isSafePublicUrl(href)) return;

    const text = $(el).text().replace(/\s+/g, ' ').trim();

    let label = null;
    const lm = text.match(/Download\s*\[([^\]]+)\]/i)
            || text.match(/\[([^\]]*Server[^\]]*)\]/i);
    if (lm) label = lm[1].trim();
    else if (/Download File/i.test(text)) label = 'DL Server';
    else if (/Watch Online/i.test(text)) label = 'Watch Online';
    else if (/Download From Telegram|Telegram/i.test(text)) label = 'Telegram';
    else if (/Generate Direct/i.test(text)) return;

    if (!label && !_isKnownHost(href)) return;
    if (!label) label = _labelFromUrl(href);

    if (/t3dl\.php/i.test(href) || /\/drive\/t3/i.test(href)) {
      pending.push({ label: label || 'T3 Server', url: href, kind: 't3' });
      return;
    }
    if (/\/drive\/zd\//i.test(href)) {
      pending.push({ label: label || 'TBOX Server', url: href, kind: 'tbox' });
      return;
    }

    push(label, href, _guessServer(href));

    const pxlId = href.match(/pixeldrain\.(?:com|dev|net)\/u\/([a-zA-Z0-9]+)/i);
    if (pxlId) {
      push('PixelDrain Direct', `https://pixeldrain.com/api/file/${pxlId[1]}?download`, 'pixeldrain');
    }
  });

  // ── B) Inline JS fallbacks ──────────────────────────────────────────
  const pxlJs = html.match(/var\s+pxl\s*=\s*["'](https?:\/\/pixeldrain[^"']+)["']/i);
  if (pxlJs) {
    push('PixelDrain Server', pxlJs[1], 'pixeldrain');
    const pxlId = pxlJs[1].match(/\/u\/([a-zA-Z0-9]+)/i);
    if (pxlId) push('PixelDrain Direct', `https://pixeldrain.com/api/file/${pxlId[1]}?download`, 'pixeldrain');
  }

  const jsR2 = /https:\/\/[a-z0-9.-]+\.r2\.cloudflarestorage\.com\/[^\s"'<>\\]+X-Amz-Signature=[a-f0-9]+[^\s"'<>\\]*/gi;
  let m;
  while ((m = jsR2.exec(html)) !== null) {
    const u = _cleanUrl(m[0]);
    if (_isCompleteSignedUrl(u)) push(_labelFromUrl(u), u, _guessServer(u));
  }

  // ── C) Parallel T3 / TBOX resolution ────────────────────────────────
  if (pending.length > 0) {
    const resolved = await Promise.allSettled(
      pending.map(async (p) => {
        if (p.kind === 't3') {
          const direct = await _resolveT3(p.url, referer);
          return { p, urls: direct && _isCompleteSignedUrl(direct) ? [direct] : [] };
        }
        const tboxLinks = await _resolveTbox(p.url, referer);
        return { p, urls: tboxLinks };
      })
    );

    for (const item of resolved) {
      if (item.status !== 'fulfilled') {
        console.warn('[hubcloud] pending resolve error:', item.reason?.message);
        continue;
      }
      const { p, urls } = item.value;
      if (p.kind === 't3') {
        if (urls[0]) push(p.label, urls[0], 't3');
        else console.warn('[hubcloud] T3 resolve failed / incomplete');
      } else {
        urls.forEach((u, i) =>
          push(urls.length > 1 ? `${p.label} Part ${i + 1}` : p.label, u, 'tbox')
        );
      }
    }
  }

  return links;
}

/** T3: headers only — never download file body */
async function _resolveT3(url, referer) {
  const common = {
    referer: referer || 'https://gamerxyt.com/',
    headers: { Accept: '*/*' },
    timeout: 15000,
    followRedirects: false,
  };

  const pickLoc = (r) => {
    let loc = r.location || r.headers?.location || r.headers?.Location || null;
    if (!loc) return null;
    if (!/^https?:\/\//i.test(loc)) {
      try { loc = new URL(loc, url).href; } catch (_) { return null; }
    }
    loc = _cleanUrl(loc);
    return _isSafePublicUrl(loc) && _isCompleteSignedUrl(loc) ? loc : null;
  };

  try {
    const head = await _requestWithRetry(url, { ...common, method: 'HEAD' }, 0);
    const loc = pickLoc(head);
    if (loc) return loc;
  } catch (e) {
    console.warn('[hubcloud] t3 HEAD:', e.message);
  }

  try {
    const r = await _requestWithRetry(url, common, 1);
    const loc = pickLoc(r);
    if (loc) return loc;
  } catch (e) {
    console.warn('[hubcloud] t3 GET:', e.message);
  }

  return null;
}

/** TBOX: S = { link, links } in page script */
async function _resolveTbox(url, referer) {
  const r = await _requestWithRetry(url, {
    referer: referer || 'https://gamerxyt.com/',
    headers: { Accept: 'text/html,*/*' },
    timeout: 20000,
  });
  const html = typeof r.body === 'string' ? r.body : '';
  const out  = [];

  const sm = html.match(/S\s*=\s*(\{[\s\S]*?\})\s*;/);
  if (sm) {
    try {
      const json = JSON.parse(sm[1]);
      if (Array.isArray(json.links)) {
        for (const u of json.links) {
          const clean = _cleanUrl(u);
          if (clean && _isSafePublicUrl(clean)) out.push(clean);
        }
      }
      if (json.link) {
        const clean = _cleanUrl(json.link);
        if (clean && _isSafePublicUrl(clean) && !out.includes(clean)) out.push(clean);
      }
    } catch (_) {
      for (const mm of sm[1].matchAll(/https:\\\/\\\/[^"\\]+/g)) {
        const clean = _cleanUrl(mm[0]);
        if (clean && _isSafePublicUrl(clean) && !out.includes(clean)) out.push(clean);
      }
    }
  }

  for (const mm of html.matchAll(/https:\/\/[a-z0-9.-]+(?:workers\.dev|cloudserver)[^\s"'<>]+/gi)) {
    const clean = _cleanUrl(mm[0]);
    if (clean && _isSafePublicUrl(clean) && !out.includes(clean)) out.push(clean);
  }

  return out;
}

function _guessServer(url) {
  const u = (url || '').toLowerCase();
  if (/t3[a-z]*\.|t3dl\.php/.test(u) && u.includes('r2.cloudflare')) return 't3';
  if (u.includes('t3dl.php') || u.includes('/drive/t3')) return 't3';
  if (u.includes('/drive/zd/')) return 'tbox';
  if (u.includes('r2.cloudflarestorage') || u.includes('r2.dev')) return 'r2';
  if (u.includes('workers.dev') || u.includes('cloudserver')) return 'workers';
  if (u.includes('pixeldrain')) return 'pixeldrain';
  if (u.includes('gofile')) return 'gofile';
  if (u.includes('transfer.it')) return 'transfer';
  if (u.includes('gpdl')) return '10gbps';
  if (u.includes('fuckingfast')) return 'buzz';
  if (u.includes('hbplay')) return 'stream';
  if (u.includes('/tg/')) return 'telegram';
  return 'direct';
}

function _labelFromUrl(url) {
  const u = (url || '').toLowerCase();
  if (/t3(wnam|weur|apac|b)/.test(u) || u.includes('t3dl')) return 'T3 Server';
  if (u.includes('/box/') && u.includes('r2.')) return 'FSLv2 Server';
  if (u.includes('/hub/') && u.includes('r2.')) return 'FSL Server';
  if (u.includes('hub3/') || u.includes('fsl')) return 'FSLv2 Server';
  if (u.includes('.zip') || u.includes('cloudserver') || u.includes('/drive/zd/')) return 'TBOX Server';
  if (u.includes('workers.dev')) return 'DL Server';
  if (u.includes('pixeldrain') && u.includes('/api/file/')) return 'PixelDrain Direct';
  if (u.includes('pixeldrain')) return 'PixelDrain Server';
  if (u.includes('gofile')) return 'Gofile Server';
  if (u.includes('transfer.it')) return 'MGT Server';
  if (u.includes('fuckingfast')) return 'Buzz Server';
  if (u.includes('hbplay')) return 'Watch Online';
  if (u.includes('gpdl')) return '10Gbps Server';
  if (u.includes('/tg/')) return 'Telegram';
  return 'Direct Server';
}

function _priority(server) {
  const p = {
    t3: 0,
    r2: 1,
    '10gbps': 2,
    workers: 3,
    tbox: 4,
    pixeldrain: 5,
    gofile: 6,
    transfer: 7,
    buzz: 8,
    stream: 9,
    telegram: 10,
    direct: 20,
  };
  return p[server] ?? 50;
}

module.exports = new HubCloud();
module.exports.HubCloudError = HubCloudError;
