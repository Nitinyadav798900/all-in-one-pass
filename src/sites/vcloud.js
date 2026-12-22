'use strict';

const BaseSite = require('../site-base');
const { rawGet, sleep } = require('../http');

class VCloud extends BaseSite {
  constructor() {
    super();
    this.name    = 'VCloud';
    this.id      = 'vcloud';
    this.version = '1.0.0';
    this.domains = [
      'vcloud.my',
      'vcloud.lol',
      'vcloud.ink',
      'vcloud.club',
      'vcloud.vip',
    ];
  }

  extract(url) {
    const u = new URL(url);
    // /b8y9ezb9yz3tzy5  or  /b8y9ezb9yz3tzy5?token=...
    const id = u.pathname.replace(/^\/|\/$/g, '').split('/')[0];
    if (!id || id.length < 4) throw new Error('VCloud: cannot extract file ID');
    return {
      id,
      host: u.hostname,
      token: u.searchParams.get('token') || null,
    };
  }

  validate(html) {
    return {
      valid: /Generate Download|Download Link Generated|atob\s*\(\s*atob|r2\.cloudflarestorage|pixeldrain/i.test(html || ''),
      reason: 'Missing VCloud structure',
    };
  }

  async bypass(url) {
    const { id, host, token: existingToken } = this.extract(url);
    const baseUrl = `https://${host}/${id}`;

    // ── Stage 1: share page (or already on ?token=) ───────────────────
    let html;
    let pageUrl = baseUrl;

    if (existingToken) {
      pageUrl = `${baseUrl}?token=${existingToken}`;
      const r = await rawGet(pageUrl, {
        referer: baseUrl,
        headers: { Accept: 'text/html,*/*' },
        timeout: 20000,
      });
      if (r.status >= 400) throw new Error(`VCloud: HTTP ${r.status} on token page`);
      html = r.body || '';
    } else {
      const r1 = await rawGet(baseUrl, {
        referer: 'https://www.google.com/',
        headers: { Accept: 'text/html,*/*' },
        timeout: 20000,
      });
      if (r1.status >= 400) throw new Error(`VCloud: HTTP ${r1.status}`);
      html = r1.body || '';

      // If already has servers (rare), parse now
      if (/Download Link Generated|r2\.cloudflarestorage\.com/i.test(html)) {
        // fall through to parse
      } else {
        // ── Stage 2: double-atob → token URL ──────────────────────────
        const tokenUrl = _extractTokenUrl(html, baseUrl);
        if (!tokenUrl) throw new Error('VCloud: generate token URL not found');

        await sleep(1200);

        const r2 = await rawGet(tokenUrl, {
          referer: baseUrl,
          headers: { Accept: 'text/html,*/*' },
          timeout: 25000,
        });
        if (r2.status >= 400) {
          throw new Error(`VCloud: HTTP ${r2.status} on token page (token expired?)`);
        }
        html = r2.body || '';
        pageUrl = r2.finalUrl || tokenUrl;
      }
    }

    const meta = _parseMeta(html, id);
    const servers = _parseServers(html);

    if (servers.length === 0) {
      console.error('[vcloud] page snippet:', html.slice(0, 800));
      throw new Error('VCloud: no download links found');
    }

    servers.sort((a, b) => _priority(a.server) - _priority(b.server));
    return this._result(id, meta, servers, { final_page: pageUrl });
  }
}

// ── helpers ───────────────────────────────────────────────────────────────

function _cleanUrl(u) {
  if (typeof u !== 'string') return '';
  return u
    .replace(/&amp;/g, '&')
    .replace(/\\u0026/gi, '&')
    .replace(/\\\//g, '/')
    .replace(/[)\]>'"\s]+$/g, '')
    .trim();
}

function _isCompleteSignedUrl(url) {
  if (!url || !/^https?:\/\//i.test(url)) return false;
  if (!/r2\.cloudflarestorage\.com/i.test(url)) return true;
  return /X-Amz-Signature=[a-f0-9]{16,}/i.test(url)
      && /X-Amz-Algorithm=/i.test(url);
}

/** var url = atob(atob('BASE64')); */
function _extractTokenUrl(html, baseUrl) {
  // double atob
  let m = html.match(/atob\s*\(\s*atob\s*\(\s*['"]([A-Za-z0-9+/=]+)['"]\s*\)\s*\)/i);
  if (m) {
    try {
      const once  = Buffer.from(m[1], 'base64').toString('utf8');
      const twice = Buffer.from(once, 'base64').toString('utf8');
      if (twice.startsWith('http')) return _cleanUrl(twice);
    } catch (_) {}
  }

  // single atob
  m = html.match(/var\s+url\s*=\s*atob\s*\(\s*['"]([A-Za-z0-9+/=]+)['"]\s*\)/i);
  if (m) {
    try {
      const decoded = Buffer.from(m[1], 'base64').toString('utf8');
      if (decoded.startsWith('http')) return _cleanUrl(decoded);
      // might be another base64 layer
      try {
        const twice = Buffer.from(decoded, 'base64').toString('utf8');
        if (twice.startsWith('http')) return _cleanUrl(twice);
      } catch (_) {}
    } catch (_) {}
  }

  // already ?token= in page
  m = html.match(/href=["']([^"']+\?token=[^"']+)["']/i)
   || html.match(/(https?:\/\/vcloud\.[a-z]+\/[a-z0-9]+\?token=[^\s"'<>]+)/i);
  if (m) return _cleanUrl(m[1]);

  return null;
}

function _parseMeta(html, fallbackId) {
  const meta = { filename: fallbackId };
  const title = html.match(/<title[^>]*>([^<]{5,250})<\/title>/i);
  if (title) meta.filename = title[1].trim();

  const hdr = html.match(/card-header[^>]*>\s*([^<\n]{5,250})/i);
  if (hdr) meta.filename = hdr[1].trim();

  const size = html.match(/id=["']size["'][^>]*>\s*([^<]+)/i)
            || html.match(/Size\s*<i[^>]*>\s*([^<]+)/i);
  if (size) meta.size = size[1].trim();

  const mime = html.match(/MimeType\s*<i[^>]*>\s*([^<]+)/i);
  if (mime) meta.mimetype = mime[1].trim();

  return meta;
}

function _parseServers(html) {
  const links = [];
  const seen  = new Set();

  const push = (label, rawUrl, server) => {
    const url = _cleanUrl(rawUrl);
    if (!url || !url.startsWith('http') || seen.has(url)) return;
    if (/r2\.cloudflarestorage\.com/i.test(url) && !_isCompleteSignedUrl(url)) {
      console.warn('[vcloud] skip incomplete R2:', url.slice(0, 80));
      return;
    }
    if (/vcloud\.|bit\.ly|t\.me|googleapis|fontawesome|bootstrap|google\.com\/search/i.test(url)
        && !/r2\.cloudflare|pixeldrain|workers\.dev/i.test(url)) {
      return;
    }
    seen.add(url);
    links.push({ label, url, server, bypassed: true });
  };

  // ── Labelled <a> buttons ────────────────────────────────────────────
  const aRe = /<a\s[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = aRe.exec(html)) !== null) {
    const href = _cleanUrl(m[1]);
    const text = m[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

    let label = null;
    const lm = text.match(/Download\s*\[([^\]]+)\]/i);
    if (lm) label = lm[1].trim();
    else if (/Download/i.test(text) && /r2\.|pixeldrain|workers/i.test(href)) {
      label = _labelFromUrl(href);
    } else {
      continue;
    }

    push(label, href, _guessServer(href));

    // pixeldrain page → API direct
    const pxlId = href.match(/pixeldrain\.(?:com|dev|net)\/u\/([a-zA-Z0-9]+)/i);
    if (pxlId) {
      push('PixelDrain Direct', `https://pixeldrain.com/api/file/${pxlId[1]}?download`, 'pixeldrain');
    }
  }

  // ── var pxl = "https://pixeldrain..." (overrides href — real link) ──
  const pxlVar = html.match(/var\s+pxl\s*=\s*["'](https?:\/\/pixeldrain[^"']+)["']/i);
  if (pxlVar) {
    push('PixelServer', pxlVar[1], 'pixeldrain');
    const id = pxlVar[1].match(/\/u\/([a-zA-Z0-9]+)/i);
    if (id) {
      push('PixelDrain Direct', `https://pixeldrain.com/api/file/${id[1]}?download`, 'pixeldrain');
    }
  }

  // ── Full R2 signed URLs anywhere ────────────────────────────────────
  const r2Re = /https:\/\/[a-z0-9]+\.r2\.cloudflarestorage\.com\/[^\s"'<>]+/gi;
  while ((m = r2Re.exec(html)) !== null) {
    const u = _cleanUrl(m[0]);
    if (_isCompleteSignedUrl(u)) push(_labelFromUrl(u), u, 'r2');
  }

  // ── workers.dev direct ──────────────────────────────────────────────
  const wRe = /https:\/\/[a-z0-9.-]+\.workers\.dev\/[^\s"'<>]+/gi;
  while ((m = wRe.exec(html)) !== null) {
    push('Workers Direct', _cleanUrl(m[0]), 'workers');
  }

  // ── var url = 'https://....workers.dev/...' ─────────────────────────
  const varUrl = html.match(/var\s+url\s*=\s*['"](https?:\/\/[^'"]+)['"]/i);
  if (varUrl && /workers\.dev|r2\.cloudflare/i.test(varUrl[1])) {
    push(_labelFromUrl(varUrl[1]), varUrl[1], _guessServer(varUrl[1]));
  }

  return links;
}

function _guessServer(url) {
  const u = (url || '').toLowerCase();
  if (u.includes('r2.cloudflarestorage') || u.includes('r2.dev')) return 'r2';
  if (u.includes('pixeldrain')) return 'pixeldrain';
  if (u.includes('workers.dev')) return 'workers';
  return 'direct';
}

function _labelFromUrl(url) {
  const u = (url || '').toLowerCase();
  if (u.includes('hub2/') || u.includes('fsl')) return 'FSLv2 Server';
  if (u.includes('r2.cloudflare')) return 'FSLv2 Server';
  if (u.includes('pixeldrain') && u.includes('/api/file/')) return 'PixelDrain Direct';
  if (u.includes('pixeldrain')) return 'PixelServer';
  if (u.includes('workers.dev')) return 'Workers Direct';
  return 'Direct Server';
}

function _priority(server) {
  return { r2: 0, workers: 1, pixeldrain: 2, direct: 10 }[server] ?? 20;
}

module.exports = new VCloud();
