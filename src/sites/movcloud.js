'use strict';

const BaseSite = require('../site-base');
const { rawGet, CookieJar } = require('../http');

class MovCloud extends BaseSite {
  constructor() {
    super();
    this.name    = 'MovCloud';
    this.id      = 'movcloud';
    this.version = '1.0.0';
    this.domains = [
      'cm7.online',
      'movcloud.online',
      'movcloud.in',
      'movcloud.org', 'movcloud.click',
    ];
  }

  extract(url) {
    const u = new URL(url);

    // /download/T1mx9o7LRBz
    let m = u.pathname.match(/\/download\/([a-zA-Z0-9_-]{4,})/i);
    if (m) return { id: m[1], host: u.hostname };

    // /watch.php?t=T1mx9o7LRBz
    const t = u.searchParams.get('t');
    if (t && /^[a-zA-Z0-9_-]{4,}$/.test(t)) {
      return { id: t, host: u.hostname };
    }

    throw new Error('MovCloud: cannot extract file ID from URL');
  }

  validate(html) {
    return {
      valid: typeof html === 'string' && (
        html.includes('dlb-panel') ||
        html.includes('MovCloud') ||
        html.includes('id="goBtn"') ||
        html.includes("id='goBtn'")
      ),
      reason: 'Missing MovCloud page structure',
    };
  }

  async bypass(url) {
    const { id, host } = this.extract(url);
    const jar = new CookieJar();
    const origin = `https://${host}`;
    const mainUrl = `${origin}/download/${id}`;

    // ── Stage 1: Fetch main /download/ID page ─────────────────────────
    const page1 = await rawGet(mainUrl, {
      jar,
      referer: `${origin}/`,
      headers: {
        Accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
      },
      timeout: 15000,
    });

    if (page1.status === 404) throw new Error(`MovCloud: file not found (${id})`);
    if (page1.status >= 400) throw new Error(`MovCloud: HTTP ${page1.status}`);

    const html1 = typeof page1.body === 'string' ? page1.body : '';
    const baseUrl = page1.finalUrl || mainUrl;

    if (!html1) {
      throw new Error('MovCloud: empty response on download page');
    }

    const meta = _parseMeta(html1, id);

    // ── Stage 2: Extract all source options (a.dlb) ───────────────────
    const options = _extractOptions(html1, baseUrl);
    if (options.length === 0) {
      // Fallback: maybe user passed ?source=f1 page directly
      const goHref = _extractGoBtn(html1, baseUrl);
      if (goHref) {
        options.push({ label: 'Direct Download', url: goHref, isWatch: false });
      }
    }

    if (options.length === 0) {
      console.error('[movcloud] html snippet:', html1.slice(0, 1200));
      throw new Error('MovCloud: no download options found');
    }

    // ── Stage 3: Resolve each source option in parallel ───────────────
    const settled = await Promise.allSettled(
      options.map(async (opt) => {
        if (opt.isWatch) {
          return {
            label: opt.label,
            url: opt.url,
            server: 'stream',
            bypassed: false,
          };
        }

        const resolved = await _resolveOption(opt.url, baseUrl, jar);
        const finalHref = resolved || opt.url;
        const srv = _guessServer(finalHref, opt.label);
        return {
          label: opt.label,
          url: finalHref,
          server: srv,
          bypassed: Boolean(resolved && resolved !== opt.url),
        };
      })
    );

    const servers = [];
    const seen = new Set();

    for (const item of settled) {
      if (item.status !== 'fulfilled' || !item.value || !item.value.url) continue;
      const s = item.value;
      if (seen.has(s.url)) continue;
      seen.add(s.url);
      servers.push(s);
    }

    if (servers.length === 0) {
      throw new Error('MovCloud: failed to resolve any download links');
    }

    servers.sort((a, b) => _priority(a.server) - _priority(b.server));

    return this._result(id, meta, servers, {
      host,
      source_url: baseUrl,
      link_count: servers.length,
    });
  }
}

// ── Helpers ───────────────────────────────────────────────────────────────

function _cleanUrl(raw) {
  return String(raw || '').replace(/&amp;/g, '&').trim();
}

function _parseMeta(html, fallbackId) {
  const meta = { filename: fallbackId };

  const h1 = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  if (h1) {
    meta.filename = h1[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  }

  const size = html.match(/<span[^>]*>\s*(\d+(?:\.\d+)?\s*(?:KB|MB|GB|TB))\s*<\/span>/i);
  if (size) meta.size = size[1].trim();

  const date = html.match(/<span[^>]*>\s*(\d{1,2}\s+[A-Za-z]{3}\s+\d{4})\s*<\/span>/i);
  if (date) meta.date = date[1].trim();

  return meta;
}

function _extractOptions(html, baseUrl) {
  const list = [];
  const seen = new Set();

  const aRe = /<a\b[^>]*class=["'][^"']*\bdlb\b[^"']*["'][^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = aRe.exec(html)) !== null) {
    const fullTag = m[0];
    const inner = m[1];
    const hrefM = fullTag.match(/\bhref=["']([^"']+)["']/i);
    if (!hrefM) continue;

    let href = _cleanUrl(hrefM[1]);
    if (!href || /^https?:\/\/(?:t\.me|telegram\.me)\//i.test(href)) continue;

    try {
      href = new URL(href, baseUrl).href;
    } catch (_) {
      continue;
    }
    if (seen.has(href)) continue;
    seen.add(href);

    const strongM = inner.match(/<strong[^>]*>([\s\S]*?)<\/strong>/i);
    const label = (strongM ? strongM[1] : inner)
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim() || 'Download';

    const isWatch = /watch\.php/i.test(href) || /watch online/i.test(label);
    list.push({ label, url: href, isWatch });
  }

  return list;
}

function _extractGoBtn(html, baseUrl) {
  const m =
    html.match(/<a\b[^>]*id=["']goBtn["'][^>]*href=["']([^"']+)["']/i) ||
    html.match(/<a\b[^>]*href=["']([^"']+)["'][^>]*id=["']goBtn["']/i);
  if (!m) return null;
  try {
    return new URL(_cleanUrl(m[1]), baseUrl).href;
  } catch (_) {
    return null;
  }
}

/**
 * Resolves /download/ID?source=fX:
 *   1. Check if it directly redirects (Location header).
 *   2. Otherwise parse <a id="goBtn" href="...?source=fX&go=1">.
 *   3. Follow ?go=1 with HEAD/GET (followRedirects: false) to get final signed URL.
 */
async function _resolveOption(optUrl, referer, jar) {
  // Step A: request source page without following final file redirect
  let res;
  try {
    res = await rawGet(optUrl, {
      jar,
      referer,
      headers: { Accept: 'text/html,*/*' },
      timeout: 15000,
      followRedirects: false,
    });
  } catch (e) {
    console.warn('[movcloud] source GET failed:', optUrl, e.message);
    return null;
  }

  const directLoc = _pickLocation(res, optUrl);
  if (directLoc) {
    if (/go=1/i.test(directLoc) || _isSameSite(directLoc, optUrl)) {
      return await _followHeaderRedirects(directLoc, optUrl, jar, 3);
    }
    return directLoc;
  }

  // Step B: parse intermediate "Your download is ready" page (#goBtn)
  const body = typeof res.body === 'string' ? res.body : '';
  const goUrl = _extractGoBtn(body, optUrl);
  if (!goUrl) return null;

  // Step C: follow ?go=1 headers only (never download file body)
  return await _followHeaderRedirects(goUrl, optUrl, jar, 3);
}

async function _followHeaderRedirects(startUrl, referer, jar, maxHops = 3) {
  let current = startUrl;
  let lastRef = referer;

  for (let hop = 0; hop < maxHops; hop++) {
    const opts = {
      jar,
      referer: lastRef,
      headers: { Accept: '*/*' },
      timeout: 15000,
      followRedirects: false,
    };

    let loc = null;

    // HEAD first so large files are never downloaded
    try {
      const head = await rawGet(current, { ...opts, method: 'HEAD' });
      loc = _pickLocation(head, current);
    } catch (_) {}

    if (!loc) {
      try {
        const get = await rawGet(current, opts);
        loc = _pickLocation(get, current);
      } catch (_) {}
    }

    if (!loc) break;

    lastRef = current;
    current = loc;

    // Stop as soon as we reach external storage / mirror domain
    if (!_isSameSite(current, startUrl)) {
      return current;
    }
  }

  return current !== startUrl ? current : null;
}

function _pickLocation(res, baseUrl) {
  const loc = res?.location || res?.headers?.location || res?.headers?.Location || null;
  if (!loc) return null;
  try {
    return new URL(_cleanUrl(loc), baseUrl).href;
  } catch (_) {
    return null;
  }
}

function _isSameSite(a, b) {
  try {
    return new URL(a).hostname.toLowerCase() === new URL(b).hostname.toLowerCase();
  } catch (_) {
    return false;
  }
}

function _guessServer(url, label = '') {
  const u = (url || '').toLowerCase();
  const l = (label || '').toLowerCase();
  if (u.includes('r2.cloudflarestorage') || u.includes('r2.dev') || u.includes('x-amz-signature')) return 'r2';
  if (u.includes('googleusercontent')) return 'gdrive-cdn';
  if (u.includes('vikingfile') || l.includes('vikingfile')) return 'vikingfile';
  if (u.includes('buzzheavier') || l.includes('buzzheavier')) return 'buzzheavier';
  if (u.includes('odinfile') || l.includes('odinfile')) return 'odinfile';
  if (u.includes('gofile') || l.includes('gofile')) return 'gofile';
  if (u.includes('pixeldrain') || l.includes('pixeldrain')) return 'pixeldrain';
  if (u.includes('watch.php') || l.includes('watch online')) return 'stream';
  return 'direct';
}

function _priority(server) {
  const p = {
    r2: 0,
    'gdrive-cdn': 1,
    gofile: 2,
    pixeldrain: 3,
    vikingfile: 4,
    buzzheavier: 5,
    odinfile: 6,
    stream: 9,
    direct: 10,
  };
  return p[server] ?? 20;
}

module.exports = new MovCloud();
