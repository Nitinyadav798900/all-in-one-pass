'use strict';

const BaseSite = require('../site-base');
const { rawGet, sleep, globalJar } = require('../http');

class HubCloud extends BaseSite {
  constructor() {
    super();
    this.name    = 'HubCloud';
    this.id      = 'hubcloud';
    this.version = '2.3.0';
    this.domains = [
      'hubcloud.pw', 'hubcloud.cx', 'hubcloud.mov', 'hubcloud.ist', 'hubcloud.ink', 'zee4k.lol',
      'hubcloud.in', 'hubcloud.fans', 'hubcloud.club', 'hubcloud.art',
    ];
  }

  extract(url) {
    const u = new URL(url);
    const match = u.pathname.match(/\/(drive|d|file|video|box)\/([a-zA-Z0-9_-]+)/);
    if (!match) throw new Error('HubCloud: cannot extract file ID from URL');
    return {
      pathType: match[1],
      id: match[2],
      host: u.hostname,
      token: u.searchParams.get('t') || null,
    };
  }

  validate(html) {
    return {
      valid: typeof html === 'string' && (
        html.includes('card-header') ||
        html.includes('gamerxyt') ||
        html.includes('Download [') ||
        html.includes('Generate Direct Download')
      ),
      reason: 'Missing expected HubCloud structure',
    };
  }

  async bypass(url) {
    const { id, pathType, host: initialHost, token: existingToken } = this.extract(url);

    let html1;
    let url1;

    // ── Stage 1: open share page ──────────────────────────────────────
    try {
      const directRes = await rawGet(url, { referer: 'https://www.google.com/' });
      if (directRes.status === 200 && typeof directRes.body === 'string' && directRes.body.length > 500) {
        html1 = directRes.body;
        url1  = directRes.finalUrl || url;
      }
    } catch (_) {}

    if (!html1) {
      const candidateHosts = [initialHost, ...this.domains].filter(
        (h, idx, arr) => h && arr.indexOf(h) === idx
      );

      for (const host of candidateHosts) {
        const pathsToTry =
          pathType === 'drive' || pathType === 'box' || pathType === 'video'
            ? [`/${pathType}/${id}`]
            : [`/${pathType}/${id}`, `/drive/${id}`, `/video/${id}`, `/box/${id}`];

        for (const p of pathsToTry) {
          const candidateUrl = `https://${host}${p}`;
          try {
            const r = await rawGet(candidateUrl, { referer: 'https://www.google.com/' });
            if (r.status === 200 && typeof r.body === 'string' && r.body.length > 500) {
              html1 = r.body;
              url1  = r.finalUrl || candidateUrl;
              break;
            }
          } catch (_) {}
        }
        if (html1) break;
      }
    }

    if (!html1) throw new Error(`HubCloud: file not found (${id})`);

    const meta = _parseMeta(html1);

    globalJar.set('xla', 's4t');
    globalJar.set('xyt', '1');

    // ONLY real /box/ path uses box flow
    // /video/ and /drive/ both say "Generate Direct Download" but use gamerxyt
    const isBoxFlow =
      pathType === 'box' ||
      /\/box\//i.test(url1 || '') ||
      /\/box\//i.test(url);

    let finalHtml = html1;
    let finalPage = url1;

    if (isBoxFlow) {
      // ── BOX FLOW: ?t=TOKEN page ─────────────────────────────────────
      let genUrl = null;

      if (existingToken || /[?&]t=[a-f0-9]+/i.test(url1)) {
        genUrl = url1;
      } else {
        genUrl = _extractBoxToken(html1, url1, id);
      }

      if (!genUrl) {
        const early = await _parseServers(html1, url1);
        if (early.length) {
          early.sort((a, b) => _priority(a.server) - _priority(b.server));
          return this._result(id, meta, early, { final_page: url1, flow: 'box-direct' });
        }
        throw new Error('HubCloud: box generate token not found');
      }

      await sleep(800);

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
      // ── DRIVE / VIDEO FLOW → gamerxyt (host=hubcloud | hubvid) ───────
      const tokenUrl = _extractGamerxytToken(html1);
      if (!tokenUrl) throw new Error('HubCloud: token URL not found');

      await sleep(2000);

      const r2 = await rawGet(tokenUrl, { referer: url1 });
      finalHtml = typeof r2.body === 'string' ? r2.body : '';
      finalPage = r2.finalUrl || tokenUrl;
    }

    const servers = await _parseServers(finalHtml, finalPage);

    if (servers.length === 0) {
      console.error('[hubcloud] final url:', finalPage);
      console.error('[hubcloud] html snippet:', finalHtml.slice(0, 1200));
      throw new Error('HubCloud: no download links found — token expired');
    }

    servers.sort((a, b) => _priority(a.server) - _priority(b.server));

    return this._result(id, meta, servers, {
      final_page: finalPage,
      flow: isBoxFlow ? 'box' : 'drive',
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

/** /drive/ + /video/ → gamerxyt.com (host=hubcloud | hubvid) */
function _extractGamerxytToken(html) {
  const patterns = [
    /href=["'](https?:\/\/gamerxyt\.com[^"']+)["']/i,
    /var\s+url\s*=\s*["'](https?:\/\/[^"']*gamerxyt[^"']+)["']/i,
    /(https?:\/\/gamerxyt\.com\/[^\s"'<>]+)/i,
  ];
  for (const p of patterns) {
    const m = html.match(p);
    if (m) return _cleanUrl(m[1]);
  }
  return null;
}

/** /box/ → Generate link with ?t=TOKEN */
function _extractBoxToken(html, pageUrl, id) {
  const patterns = [
    /id=["']download["'][^>]*href=["']([^"']+\?t=[a-f0-9]+)["']/i,
    /href=["']([^"']+\?t=[a-f0-9]+)["'][^>]*id=["']download["']/i,
    /href=["'](https?:\/\/[^"']*\/box\/[^"']+\?t=[a-f0-9]+)["']/i,
    /href=["']([^"']*\/box\/[^"'?]*\?t=[a-f0-9]+)["']/i,
    /\?t=([a-f0-9]{8,})/i,
  ];

  for (const p of patterns) {
    const m = html.match(p);
    if (!m) continue;
    let u = m[1];
    if (/^[a-f0-9]+$/i.test(u)) {
      try {
        const base = new URL(pageUrl);
        u = `${base.origin}/box/${id}?t=${u}`;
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
    if (!url || !url.startsWith('http') || seen.has(url)) return;

    if (/r2\.cloudflarestorage\.com/i.test(url) && !_isCompleteSignedUrl(url)) {
      console.warn('[hubcloud] skip incomplete R2:', url.slice(0, 90));
      return;
    }

    if (/gamerxyt\.com|t\.me\/|google\.com|fontawesome|bootstrap|one\.one\.one\.one|sweetalert|bit\.ly|winexch|adsboost|bonuscaf/i.test(url)
        && !/t3dl\.php|\/drive\/zd\/|r2\.cloudflare|workers\.dev|pixeldrain|fuckingfast|hbplay|gpdl|gofile|transfer\.it|\/tg\/go/i.test(url)) {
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
    const href = _cleanUrl(m[1]);
    const text = m[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

    let label = null;
    const lm = text.match(/Download\s*\[([^\]]+)\]/i)
            || text.match(/\[([^\]]*Server[^\]]*)\]/i);
    if (lm) label = lm[1].trim();
    else if (/Download File/i.test(text)) label = 'DL Server';
    else if (/Watch Online/i.test(text)) label = 'Watch Online';
    else if (/Download From Telegram|Telegram/i.test(text)) label = 'Telegram';
    else if (/Generate Direct/i.test(text)) continue;

    if (!label && !/r2\.cloudflare|workers\.dev|pixeldrain|fuckingfast|hbplay|gpdl|t3dl|\/drive\/zd\/|gofile|transfer\.it|\/tg\/go/i.test(href)) {
      continue;
    }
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

    // PixelDrain page link → also emit API direct
    const pxlId = href.match(/pixeldrain\.(?:com|dev|net)\/u\/([a-zA-Z0-9]+)/i);
    if (pxlId) {
      push('PixelDrain Direct', `https://pixeldrain.com/api/file/${pxlId[1]}?download`, 'pixeldrain');
    }
  }

  // ── B) Regex fallbacks ──────────────────────────────────────────────
  const fallbacks = [
    { label: 'FSLv2 Server', server: 'r2', re: /href=["'](https:\/\/[a-z0-9]+\.r2\.cloudflarestorage\.com\/[^"']+)["']/gi },
    { label: 'FSL Server', server: 'r2', re: /href=["'](https:\/\/[a-z0-9]+\.r2\.cloudflarestorage\.com\/hub\/[^"']+)["']/gi },
    { label: '10Gbps Server', server: '10gbps', re: /href=["'](https:\/\/gpdl\.hubcloud[^"']+)["']/gi },
    { label: 'PixelDrain Server', server: 'pixeldrain', re: /href=["'](https?:\/\/(?:www\.)?pixeldrain\.(?:com|dev|net)\/u\/[^"']+)["']/gi },
    { label: 'PixelDrain Direct', server: 'pixeldrain', re: /href=["'](https?:\/\/(?:www\.)?pixeldrain\.(?:com|dev|net)\/api\/file\/[^"']+)["']/gi },
    { label: 'Gofile Server', server: 'gofile', re: /href=["'](https?:\/\/gofile\.io\/[^"']+)["']/gi },
    { label: 'MGT Server', server: 'transfer', re: /href=["'](https?:\/\/transfer\.it\/[^"']+)["']/gi },
    { label: 'Buzz Server', server: 'buzz', re: /href=["'](https:\/\/fuckingfast\.net\/[^"']+)["']/gi },
    { label: 'Telegram', server: 'telegram', re: /href=["'](https:\/\/hubcloud\.[a-z]+\/tg\/go[^"']+)["']/gi },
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

  const pxlJs = html.match(/var\s+pxl\s*=\s*["'](https?:\/\/pixeldrain[^"']+)["']/i);
  if (pxlJs) {
    push('PixelDrain Server', pxlJs[1], 'pixeldrain');
    const id = pxlJs[1].match(/\/u\/([a-zA-Z0-9]+)/i);
    if (id) push('PixelDrain Direct', `https://pixeldrain.com/api/file/${id[1]}?download`, 'pixeldrain');
  }

  // Full signed R2 from JS
  const jsR2 = /https:\/\/[a-z0-9.-]+\.r2\.cloudflarestorage\.com\/[^\s"'<>\\]+X-Amz-Signature=[a-f0-9]+[^\s"'<>\\]*/gi;
  while ((m = jsR2.exec(html)) !== null) {
    const u = _cleanUrl(m[0]);
    if (_isCompleteSignedUrl(u)) push(_labelFromUrl(u), u, _guessServer(u));
  }

  // ── C) Resolve T3 / TBOX ────────────────────────────────────────────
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
        out.push(_cleanUrl(mm[0]));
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
  if (u.includes('t3dl.php')) return 't3';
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
