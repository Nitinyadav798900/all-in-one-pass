'use strict';

const BaseSite = require('../site-base');
const { rawGet, sleep, globalJar } = require('../http');

class HubCloud extends BaseSite {
  constructor() {
    super();
    this.name    = 'HubCloud';
    this.id      = 'hubcloud';
    this.version = '2.4.0';
    this.domains = [
      'hubcloud.art', 'hubcloud.pw', 'hubcloud.cx', 'hubcloud.mov',
      'hubcloud.ist', 'hubcloud.ink', 'hubcloud.in', 'hubcloud.fans',
      'hubcloud.club', 'hubcloud.one', 'hubcloud.fit', 'hubcloud.bz',
      'zee4k.lol',
    ];
  }

  /**
   * Kisi bhi HubCloud domain aur path (/video/, /drive/, /box/, /d/, /file/, etc.)
   * se file ID aur metadata nikaalta hai.
   */
  extract(url) {
    const u = new URL(url);

    // Known path types first
    let match = u.pathname.match(
      /\/(drive|d|file|video|box|v|embed|download|watch)\/([a-zA-Z0-9_-]{4,})/i
    );

    // Generic fallback: kisi bhi /<segment>/<id> pattern ke liye
    if (!match) {
      const parts = u.pathname.split('/').filter(Boolean);
      if (parts.length >= 2 && /^[a-zA-Z0-9_-]{5,}$/.test(parts[parts.length - 1])) {
        match = [u.pathname, parts[parts.length - 2].toLowerCase(), parts[parts.length - 1]];
      } else if (parts.length === 1 && /^[a-zA-Z0-9_-]{6,}$/.test(parts[0])) {
        match = [u.pathname, 'drive', parts[0]];
      }
    }

    if (!match) {
      throw new Error('HubCloud: cannot extract file ID from URL');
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

  async bypass(url) {
    const { id, pathType, host: initialHost, token: existingToken } = this.extract(url);

    let html1 = null;
    let url1  = null;

    // ── Stage 1: Open original URL first (any HubCloud domain) ────────
    try {
      const directRes = await rawGet(url, { referer: 'https://www.google.com/' });
      if (
        directRes.status === 200 &&
        typeof directRes.body === 'string' &&
        directRes.body.length > 500 &&
        this.validate(directRes.body).valid
      ) {
        html1 = directRes.body;
        url1  = directRes.finalUrl || url;
      }
    } catch (_) {}

    // ── Stage 1b: Mirror domain + path fallback ───────────────────────
    if (!html1) {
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

      for (const host of candidateHosts) {
        for (const p of candidatePaths) {
          const candidateUrl = `https://${host}${p}`;
          try {
            const r = await rawGet(candidateUrl, { referer: 'https://www.google.com/' });
            if (
              r.status === 200 &&
              typeof r.body === 'string' &&
              r.body.length > 500 &&
              this.validate(r.body).valid
            ) {
              html1 = r.body;
              url1  = r.finalUrl || candidateUrl;
              break;
            }
          } catch (_) {}
        }
        if (html1) break;
      }
    }

    if (!html1) {
      throw new Error(`HubCloud: file not found (${id})`);
    }

    const meta = _parseMeta(html1);

    // Required session cookies
    globalJar.set('xla', 's4t');
    globalJar.set('xyt', '1');

    // Check if /box/ flow
    const isBoxFlow =
      pathType === 'box' ||
      /\/box\//i.test(url1 || '') ||
      /\/box\//i.test(url);

    let finalHtml = html1;
    let finalPage = url1;
    let usedFlow  = isBoxFlow ? 'box' : 'drive';

    // ── Stage 2: Resolve intermediate token page ──────────────────────
    if (isBoxFlow) {
      let genUrl = null;
      if (existingToken || /[?&]t=[a-f0-9]+/i.test(url1)) {
        genUrl = url1;
      } else {
        genUrl = _extractBoxToken(html1, url1, id);
      }

      if (!genUrl) {
        // Fallback: try gamerxyt token even on /box/
        genUrl = _extractTokenUrl(html1, url1);
        if (genUrl) usedFlow = 'drive';
      }

      if (!genUrl) {
        // Fallback: direct download links already on html1
        const early = await _parseServers(html1, url1);
        if (early.length) {
          early.sort((a, b) => _priority(a.server) - _priority(b.server));
          return this._result(id, meta, early, { final_page: url1, flow: 'box-direct' });
        }
        console.error('[hubcloud] box token not found url:', url1);
        console.error('[hubcloud] html1 snippet:', html1.slice(0, 1200));
        throw new Error('HubCloud: box generate token not found');
      }

      await sleep(usedFlow === 'box' ? 800 : 2000);

      const r2 = await rawGet(genUrl, {
        referer: url1,
        headers: { Accept: 'text/html,*/*' },
        timeout: 20000,
      });
      finalHtml = typeof r2.body === 'string' ? r2.body : '';
      finalPage = r2.finalUrl || genUrl;

      if (!finalHtml || finalHtml.length < 200) {
        throw new Error('HubCloud: box generate page empty');
      }
    } else {
      // /video/, /drive/, /d/, /file/, or any other path
      let tokenUrl = _extractTokenUrl(html1, url1);

      // Fallback 1: ?t=TOKEN flow (sometimes served on /video/ or /drive/)
      if (!tokenUrl) {
        tokenUrl = _extractBoxToken(html1, url1, id);
        if (tokenUrl) usedFlow = 'box';
      }

      // Fallback 2: direct server links already present on html1
      if (!tokenUrl) {
        const early = await _parseServers(html1, url1);
        if (early.length) {
          early.sort((a, b) => _priority(a.server) - _priority(b.server));
          return this._result(id, meta, early, { final_page: url1, flow: 'direct' });
        }
        console.error('[hubcloud] token not found url:', url1);
        console.error('[hubcloud] html1 snippet:', html1.slice(0, 1200));
        throw new Error('HubCloud: token URL not found');
      }

      await sleep(usedFlow === 'box' ? 800 : 2000);

      const r2 = await rawGet(tokenUrl, {
        referer: url1,
        headers: { Accept: 'text/html,*/*' },
        timeout: 20000,
      });
      finalHtml = typeof r2.body === 'string' ? r2.body : '';
      finalPage = r2.finalUrl || tokenUrl;
    }

    // ── Stage 3: Extract & resolve all download endpoints ─────────────
    let servers = await _parseServers(finalHtml, finalPage);

    // Extra fallback: agar finalHtml mein kuch na mile to html1 pe check karo
    if (servers.length === 0 && finalHtml !== html1) {
      servers = await _parseServers(html1, url1);
      if (servers.length > 0) finalPage = url1;
    }

    if (servers.length === 0) {
      console.error('[hubcloud] final url:', finalPage);
      console.error('[hubcloud] html snippet:', finalHtml.slice(0, 1200));
      throw new Error('HubCloud: no download links found — token expired');
    }

    servers.sort((a, b) => _priority(a.server) - _priority(b.server));

    return this._result(id, meta, servers, {
      final_page: finalPage,
      flow: usedFlow,
    });
  }
}

// ── helpers ───────────────────────────────────────────────────────────────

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

function _parseMeta(html) {
  const meta = {};
  const fn = html.match(/<div[^>]*card-header[^>]*>\s*([^<\n]{3,200}?)\s*<\/div>/i)
          || html.match(/<title[^>]*>([^<]{3,200})<\/title>/i);
  if (fn) meta.filename = fn[1].trim();

  const sz = html.match(/File Size[\s\S]{1,80}?<i[^>]*>([\d.\s]+[KMGT]?B)<\/i>/i);
  if (sz) meta.size = sz[1].trim();

  const tp = html.match(/File Type[\s\S]{1,80}?<i[^>]*>([^<]+)<\/i>/i);
  if (tp) meta.type = tp[1].trim();

  const dt = html.match(/Share Date[\s\S]{1,80}?<i[^>]*>([^<]+)<\/i>/i);
  if (dt) meta.date = dt[1].trim();

  return meta;
}

/**
 * Advanced token extractor: gamerxyt variants, hubcloud.php (any host),
 * id="download", Generate Direct Download, JS redirects & meta refresh.
 */
function _extractTokenUrl(html, pageUrl) {
  const resolveCandidate = (raw) => {
    if (!raw) return null;
    let u = _cleanUrl(raw);
    if (!u || u.startsWith('#') || /^javascript:/i.test(u)) return null;
    if (!/^https?:\/\//i.test(u)) {
      if (!pageUrl) return null;
      try { u = new URL(u, pageUrl).href; } catch (_) { return null; }
    }
    if (pageUrl && u === pageUrl) return null;
    if (_isAdOrJunk(u) && !_isKnownHost(u)) return null;
    return u;
  };

  const patterns = [
    // 1. gamerxyt (any TLD / subdomain, escaped slashes supported)
    /href=["'](https?:\\?\/\\?\/[^"']*gamerxyt[^"']+)["']/i,
    // 2. hubcloud.php on any domain
    /href=["'](https?:\\?\/\\?\/[^"']*hubcloud\.php[^"']+)["']/i,
    // 3. JS variables / redirects
    /(?:var|let|const)\s+url\s*=\s*["'](https?:\\?\/\\?\/[^"']+)["']/i,
    /(?:window\.)?location(?:\.href)?\s*=\s*["'](https?:\\?\/\\?\/[^"']*(?:gamerxyt|hubcloud\.php)[^"']+)["']/i,
    /location\.replace\(\s*["'](https?:\\?\/\\?\/[^"']*(?:gamerxyt|hubcloud\.php)[^"']+)["']\s*\)/i,
    // 4. id="download" button (either attribute order)
    /<a\b[^>]*id=["']download["'][^>]*href=["']([^"']+)["']/i,
    /<a\b[^>]*href=["']([^"']+)["'][^>]*id=["']download["']/i,
    // 5. "Generate Direct Download" anchor
    /<a\b[^>]*href=["']([^"']+)["'][^>]*>[\s\S]{0,200}?Generate\s+Direct/i,
    // 6. Meta refresh redirect
    /<meta[^>]*http-equiv=["']refresh["'][^>]*content=["'][^"']*url=([^"';\s]+)/i,
    // 7. Raw URLs anywhere in HTML/JS
    /(https?:\\?\/\\?\/[a-z0-9.-]*gamerxyt[a-z0-9.-]*\\?\/[^\s"'<>]+)/i,
    /(https?:\\?\/\\?\/[a-z0-9.-]+\\?\/hubcloud\.php\?[^\s"'<>]+)/i,
  ];

  for (const p of patterns) {
    const m = html.match(p);
    if (!m) continue;
    const resolved = resolveCandidate(m[1]);
    if (resolved) return resolved;
  }

  return null;
}

/** /box/ (ya ?t=TOKEN page) se generate link nikaalta hai */
function _extractBoxToken(html, pageUrl, id) {
  const patterns = [
    /id=["']download["'][^>]*href=["']([^"']+\?t=[a-f0-9]+)["']/i,
    /href=["']([^"']+\?t=[a-f0-9]+)["'][^>]*id=["']download["']/i,
    /href=["'](https?:\/\/[^"']*\/(?:box|drive|video)\/[^"']+\?t=[a-f0-9]+)["']/i,
    /href=["']([^"']*\/(?:box|drive|video)\/[^"'?]*\?t=[a-f0-9]+)["']/i,
    /\?t=([a-f0-9]{8,})/i,
  ];

  for (const p of patterns) {
    const m = html.match(p);
    if (!m) continue;
    let u = m[1];
    if (/^[a-f0-9]+$/i.test(u)) {
      try {
        const base = new URL(pageUrl);
        const path = /\/box\//i.test(base.pathname) ? base.pathname : `/box/${id}`;
        u = `${base.origin}${path}?t=${u}`;
      } catch (_) {
        continue;
      }
    }
    u = _cleanUrl(u);
    if (!/^https?:\/\//i.test(u)) {
      try { u = new URL(u, pageUrl).href; } catch (_) { continue; }
    }
    if (/[?&]t=[a-f0-9]+/i.test(u)) return u;
  }
  return null;
}

async function _parseServers(html, referer) {
  const links = [];
  const seen  = new Set();

  const push = (label, rawUrl, server, extra = {}) => {
    const url = _cleanUrl(rawUrl);
    if (!url || !/^https?:\/\//i.test(url) || seen.has(url)) return;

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

  // ── A) Labelled <a> buttons ─────────────────────────────────────────
  const aRe = /<a\s[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = aRe.exec(html)) !== null) {
    let href = _cleanUrl(m[1]);
    if (!href || href.startsWith('#') || /^javascript:/i.test(href)) continue;

    if (!/^https?:\/\//i.test(href)) {
      try { href = new URL(href, referer).href; } catch (_) { continue; }
    }

    const text = m[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

    let label = null;
    const lm = text.match(/Download\s*\[([^\]]+)\]/i)
            || text.match(/\[([^\]]*Server[^\]]*)\]/i);
    if (lm) label = lm[1].trim();
    else if (/Download File/i.test(text)) label = 'DL Server';
    else if (/Watch Online/i.test(text)) label = 'Watch Online';
    else if (/Download From Telegram|Telegram/i.test(text)) label = 'Telegram';
    else if (/Generate Direct/i.test(text)) continue;

    if (!label && !_isKnownHost(href)) continue;
    if (!label) label = _labelFromUrl(href);

    if (/t3dl\.php/i.test(href) || /\/drive\/t3/i.test(href)) {
      pending.push({ label: label || 'T3 Server', url: href, kind: 't3' });
      continue;
    }
    if (/\/drive\/zd\//i.test(href)) {
      pending.push({ label: label || 'TBOX Server', url: href, kind: 'tbox' });
      continue;
    }

    push(label, href, _guessServer(href));

    // PixelDrain page link → also emit direct API endpoint
    const pxlId = href.match(/pixeldrain\.(?:com|dev|net)\/u\/([a-zA-Z0-9]+)/i);
    if (pxlId) {
      push('PixelDrain Direct', `https://pixeldrain.com/api/file/${pxlId[1]}?download`, 'pixeldrain');
    }
  }

  // ── B) Regex fallbacks ──────────────────────────────────────────────
  const fallbacks = [
    { label: 'FSLv2 Server', server: 'r2', re: /href=["'](https:\/\/[a-z0-9.-]+\.r2\.cloudflarestorage\.com\/[^"']+)["']/gi },
    { label: 'FSL Server', server: 'r2', re: /href=["'](https:\/\/[a-z0-9.-]+\.r2\.cloudflarestorage\.com\/hub\/[^"']+)["']/gi },
    { label: '10Gbps Server', server: '10gbps', re: /href=["'](https:\/\/gpdl\.[a-z0-9.-]+[^"']*)["']/gi },
    { label: 'PixelDrain Server', server: 'pixeldrain', re: /href=["'](https?:\/\/(?:www\.)?pixeldrain\.(?:com|dev|net)\/u\/[^"']+)["']/gi },
    { label: 'PixelDrain Direct', server: 'pixeldrain', re: /href=["'](https?:\/\/(?:www\.)?pixeldrain\.(?:com|dev|net)\/api\/file\/[^"']+)["']/gi },
    { label: 'Gofile Server', server: 'gofile', re: /href=["'](https?:\/\/gofile\.io\/[^"']+)["']/gi },
    { label: 'MGT Server', server: 'transfer', re: /href=["'](https?:\/\/transfer\.it\/[^"']+)["']/gi },
    { label: 'Buzz Server', server: 'buzz', re: /href=["'](https:\/\/fuckingfast\.net\/[^"']+)["']/gi },
    { label: 'Telegram', server: 'telegram', re: /href=["'](https:\/\/[a-z0-9.-]*hubcloud\.[a-z.]+\/tg\/go[^"']+)["']/gi },
    { label: 'Watch Online', server: 'stream', re: /href=["'](https?:\/\/hbplay[^"']+)["']/gi },
    { label: 'DL Server', server: 'workers', re: /href=["'](https:\/\/[a-z0-9.-]+\.workers\.dev\/[^"']+)["']/gi },
  ];

  for (const { label, server, re } of fallbacks) {
    re.lastIndex = 0;
    while ((m = re.exec(html)) !== null) {
      push(label, m[1], server);
      const pxlId = m[1].match(/pixeldrain\.(?:com|dev|net)\/u\/([a-zA-Z0-9]+)/i);
      if (pxlId) {
        push('PixelDrain Direct', `https://pixeldrain.com/api/file/${pxlId[1]}?download`, 'pixeldrain');
      }
    }
  }

  // PixelDrain in JS var
  const pxlJs = html.match(/var\s+pxl\s*=\s*["'](https?:\/\/pixeldrain[^"']+)["']/i);
  if (pxlJs) {
    push('PixelDrain Server', pxlJs[1], 'pixeldrain');
    const id = pxlJs[1].match(/\/u\/([a-zA-Z0-9]+)/i);
    if (id) push('PixelDrain Direct', `https://pixeldrain.com/api/file/${id[1]}?download`, 'pixeldrain');
  }

  // Full signed R2 URLs embedded in JS
  const jsR2 = /https:\/\/[a-z0-9.-]+\.r2\.cloudflarestorage\.com\/[^\s"'<>\\]+X-Amz-Signature=[a-f0-9]+[^\s"'<>\\]*/gi;
  while ((m = jsR2.exec(html)) !== null) {
    const u = _cleanUrl(m[0]);
    if (_isCompleteSignedUrl(u)) push(_labelFromUrl(u), u, _guessServer(u));
  }

  // ── C) Resolve T3 / TBOX endpoints ──────────────────────────────────
  for (const p of pending) {
    try {
      if (p.kind === 't3') {
        const direct = await _resolveT3(p.url, referer);
        if (direct && _isCompleteSignedUrl(direct)) {
          push(p.label, direct, 't3');
        } else {
          console.warn('[hubcloud] T3 resolve failed / incomplete');
        }
      } else if (p.kind === 'tbox') {
        const tboxLinks = await _resolveTbox(p.url, referer);
        if (tboxLinks.length) {
          tboxLinks.forEach((u, i) =>
            push(
              tboxLinks.length > 1 ? `${p.label} Part ${i + 1}` : p.label,
              u,
              'tbox'
            )
          );
        }
      }
    } catch (e) {
      console.warn(`[hubcloud] resolve ${p.kind} failed:`, e.message);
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
    return _isCompleteSignedUrl(loc) ? loc : null;
  };

  try {
    const head = await rawGet(url, { ...common, method: 'HEAD' });
    const loc = pickLoc(head);
    if (loc) return loc;
  } catch (e) {
    console.warn('[hubcloud] t3 HEAD:', e.message);
  }

  try {
    const r = await rawGet(url, common);
    const loc = pickLoc(r);
    if (loc) return loc;
  } catch (e) {
    console.warn('[hubcloud] t3 GET:', e.message);
  }

  return null;
}

/** TBOX: S = { link, links } in page script */
async function _resolveTbox(url, referer) {
  const r = await rawGet(url, {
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
        for (const u of json.links) if (u) out.push(_cleanUrl(u));
      }
      if (json.link) {
        const u = _cleanUrl(json.link);
        if (u && !out.includes(u)) out.push(u);
      }
    } catch (_) {
      for (const mm of sm[1].matchAll(/https:\\\/\\\/[^"\\]+/g)) {
        const u = _cleanUrl(mm[0]);
        if (u && !out.includes(u)) out.push(u);
      }
    }
  }

  for (const mm of html.matchAll(/https:\/\/[a-z0-9.-]+(?:workers\.dev|cloudserver)[^\s"'<>]+/gi)) {
    const u = _cleanUrl(mm[0]);
    if (u && !out.includes(u)) out.push(u);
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
