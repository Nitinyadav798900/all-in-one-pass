'use strict';

const BaseSite = require('../site-base');
const { rawGet, sleep, globalJar } = require('../http');

class HubCloud extends BaseSite {
  constructor() {
    super();
    this.name    = 'HubCloud';
    this.id      = 'hubcloud';
    this.version = '2.1.0';
    this.domains = [
      'hubcloud.pw', 'hubcloud.cx', 'hubcloud.mov', 'hubcloud.ist', 'hubcloud.ink', 'hubcloud.foo',
      'hubcloud.in', 'hubcloud.fans', 'hubcloud.club',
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
    };
  }

  validate(html) {
    return {
      valid: typeof html === 'string' && (
        html.includes('card-header') ||
        html.includes('gamerxyt') ||
        html.includes('Download [')
      ),
      reason: 'Missing expected HubCloud structure',
    };
  }

  async bypass(url) {
    const { id, pathType, host: initialHost } = this.extract(url);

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
        const pathsToTry = pathType === 'drive'
          ? [`/drive/${id}`]
          : [`/${pathType}/${id}`, `/drive/${id}`];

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

    const tokenUrl = _extractToken(html1);
    if (!tokenUrl) throw new Error('HubCloud: token URL not found');

    globalJar.set('xla', 's4t');
    globalJar.set('xyt', '1');

    await sleep(2600);

    // ── Stage 2: gamerxyt unlock page ─────────────────────────────────
    const r2 = await rawGet(tokenUrl, { referer: url1 });
    const body2 = typeof r2.body === 'string' ? r2.body : '';
    const finalPage = r2.finalUrl || tokenUrl;

    // ── Stage 3: extract ALL servers (direct + resolve intermediates) ─
    const servers = await _parseServers(body2, finalPage);

    if (servers.length === 0) {
      console.error('[hubcloud] final url:', finalPage);
      console.error('[hubcloud] html snippet:', body2.slice(0, 1200));
      throw new Error('HubCloud: no download links found — token expired');
    }

    // Best first: T3 → R2/FSL → workers/DL → TBOX
    servers.sort((a, b) => _priority(a.server) - _priority(b.server));

    return this._result(id, meta, servers, { final_page: finalPage });
  }
}

// ── helpers ───────────────────────────────────────────────────────────────

function _cleanUrl(rawUrl) {
  return typeof rawUrl === 'string'
    ? rawUrl.replace(/&amp;/g, '&').replace(/\\u0026/g, '&').replace(/\\\//g, '/').trim()
    : '';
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

function _extractToken(html) {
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

/**
 * Parse gamerxyt page:
 *  - Download [T3 Server]  → hubcloud.mov/drive/t3dl.php  → 302 → R2
 *  - Download [FSLv2 Server] → direct r2 URL
 *  - Download [TBOX Server] → hubcloud.mov/drive/zd/... → S.link in JS
 *  - Download File / DL    → workers.dev direct
 *  - PixelDrain / Buzz / Telegram / stream extras
 */
async function _parseServers(html, referer) {
  const links = [];
  const seen  = new Set();

  const push = (label, rawUrl, server, extra = {}) => {
    const url = _cleanUrl(rawUrl);
    if (!url || !url.startsWith('http') || seen.has(url)) return;
    // skip non-download noise
    if (/gamerxyt\.com|t\.me\/|google\.com|fontawesome|bootstrap|hubcloud\.(mov|club|cx)\/(?!drive\/(?:t3|zd))/i.test(url)
        && !/t3dl\.php|\/drive\/zd\/|r2\.cloudflare|workers\.dev|pixeldrain|fuckingfast|hbplay|gpdl/i.test(url)) {
      return;
    }
    seen.add(url);
    links.push({ label, url, server, bypassed: true, ...extra });
  };

  // ── A) Labelled <a> buttons ─────────────────────────────────────────
  const pending = []; // { label, url, kind: 't3'|'tbox' }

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

    if (!label && !/r2\.cloudflare|workers\.dev|pixeldrain|fuckingfast|hbplay|gpdl|t3dl|\/drive\/zd\//i.test(href)) {
      continue;
    }
    if (!label) label = _labelFromUrl(href);

    // T3 intermediate
    if (/t3dl\.php/i.test(href) || /\/drive\/t3/i.test(href)) {
      pending.push({ label: label || 'T3 Server', url: href, kind: 't3' });
      continue;
    }
    // TBOX intermediate
    if (/\/drive\/zd\//i.test(href)) {
      pending.push({ label: label || 'TBOX Server', url: href, kind: 'tbox' });
      continue;
    }

    push(label, href, _guessServer(href));
  }

  // ── B) Regex fallbacks for common CDNs (in case markup changes) ─────
  const fallbacks = [
    { label: 'FSLv2 Server', server: 'r2',        re: /href=["'](https:\/\/[a-z0-9]+\.r2\.cloudflarestorage\.com\/[^"']+)["']/gi },
    { label: '10Gbps Server', server: '10gbps',   re: /href=["'](https:\/\/gpdl\.hubcloud[^"']+)["']/gi },
    { label: 'PixelDrain Server', server: 'pixeldrain', re: /href=["'](https?:\/\/pixeldrain[^"']+)["']/gi },
    { label: 'Buzz Server', server: 'buzz',       re: /href=["'](https:\/\/fuckingfast\.net\/[^"']+)["']/gi },
    { label: 'Telegram', server: 'telegram',      re: /href=["'](https:\/\/hubcloud\.[a-z]+\/tg\/go[^"']+)["']/gi },
    { label: 'Watch Online', server: 'stream',    re: /href=["'](https?:\/\/hbplay[^"']+)["']/gi },
    { label: 'DL Server', server: 'workers',      re: /href=["'](https:\/\/[a-z0-9.-]+\.workers\.dev\/[^"']+)["']/gi },
  ];
  for (const { label, server, re } of fallbacks) {
    re.lastIndex = 0;
    while ((m = re.exec(html)) !== null) push(label, m[1], server);
  }

  const pxlJs = html.match(/var\s+pxl\s*=\s*["'](https?:\/\/pixeldrain[^"']+)["']/i);
  if (pxlJs) push('PixelDrain Server', pxlJs[1], 'pixeldrain');

  // JS-embedded full R2 signed URLs
  const jsR2 = /https:\/\/[a-z0-9.-]+\.r2\.cloudflarestorage\.com\/[^\s"'<>\\]+/gi;
  while ((m = jsR2.exec(html)) !== null) {
    const u = _cleanUrl(m[0]);
    if (/X-Amz-Signature=|X-Amz-Algorithm=/i.test(u)) {
      push(_labelFromUrl(u), u, _guessServer(u));
    }
  }

  // ── C) Resolve intermediates ────────────────────────────────────────
  for (const p of pending) {
    try {
      if (p.kind === 't3') {
        const direct = await _resolveT3(p.url, referer);
        if (direct) push(p.label, direct, 't3');
        else push(p.label, p.url, 't3', { bypassed: false });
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
        } else {
          push(p.label, p.url, 'tbox', { bypassed: false });
        }
      }
    } catch (e) {
      console.warn(`[hubcloud] resolve ${p.kind} failed:`, e.message);
      push(p.label, p.url, p.kind, { bypassed: false });
    }
  }

  return links;
}

/** T3: capture 302 Location without downloading the file */
async function _resolveT3(url, referer) {
  try {
    const r = await rawGet(url, {
      referer: referer || 'https://gamerxyt.com/',
      headers: { Accept: '*/*' },
      timeout: 15000,
      followRedirects: false, // must NOT download multi-GB body
    });

    const loc =
      (r.headers && (r.headers.location || r.headers.Location)) ||
      null;

    if (loc && /^https?:\/\//i.test(loc)) return _cleanUrl(loc);

    // some clients expose finalUrl even on manual redirect mode
    if (r.finalUrl && /r2\.cloudflarestorage\.com/i.test(r.finalUrl)) {
      return r.finalUrl;
    }

    // body fallback (rare)
    const body = typeof r.body === 'string' ? r.body : '';
    const m = body.match(/https:\/\/[a-z0-9.-]+\.r2\.cloudflarestorage\.com\/[^\s"'<>]+/i);
    if (m) return _cleanUrl(m[0]);
  } catch (e) {
    // If followRedirects is unsupported and client auto-followed into a huge body,
    // finalUrl might still be usable when status was 302 originally — can't recover here.
    console.warn('[hubcloud] t3 resolve:', e.message);
  }
  return null;
}

/**
 * TBOX page embeds:
 *   S = {"state":"ready","link":"https:\/\/ddl2....workers.dev\/....zip","links":[...]}
 */
async function _resolveTbox(url, referer) {
  const r = await rawGet(url, {
    referer: referer || 'https://gamerxyt.com/',
    headers: { Accept: 'text/html,*/*' },
    timeout: 20000,
  });
  const html = typeof r.body === 'string' ? r.body : '';
  const out  = [];

  // Primary: parse S = { ... }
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
      // escaped-slash fallback
      for (const mm of sm[1].matchAll(/https:\\\/\\\/[^"\\]+/g)) {
        out.push(_cleanUrl(mm[0]));
      }
    }
  }

  // Secondary: any workers / cloudserver URLs on the page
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
  if (u.includes('gpdl')) return '10gbps';
  if (u.includes('pixeldrain')) return 'pixeldrain';
  if (u.includes('fuckingfast')) return 'buzz';
  if (u.includes('hbplay')) return 'stream';
  if (u.includes('/tg/')) return 'telegram';
  return 'direct';
}

function _labelFromUrl(url) {
  const u = (url || '').toLowerCase();
  if (/t3(wnam|weur|apac|b)/.test(u) || u.includes('t3dl')) return 'T3 Server';
  if (u.includes('hub3/') || u.includes('fsl')) return 'FSLv2 Server';
  if (u.includes('.zip') || u.includes('cloudserver') || u.includes('/drive/zd/')) return 'TBOX Server';
  if (u.includes('workers.dev')) return 'DL Server';
  if (u.includes('pixeldrain')) return 'PixelDrain Server';
  if (u.includes('fuckingfast')) return 'Buzz Server';
  if (u.includes('hbplay')) return 'Watch Online';
  if (u.includes('gpdl')) return '10Gbps Server';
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
    buzz: 6,
    stream: 8,
    telegram: 9,
    direct: 10,
  };
  return p[server] ?? 20;
}

module.exports = new HubCloud();
