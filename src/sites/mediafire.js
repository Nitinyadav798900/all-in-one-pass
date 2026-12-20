'use strict';

const BaseSite              = require('../site-base');
const { rawGet, CookieJar } = require('../http');

class MediaFire extends BaseSite {
  constructor() {
    super();
    this.name    = 'MediaFire';
    this.id      = 'mediafire';
    this.version = '1.1.0';
    this.domains = [
      'mediafire.com',
      'www.mediafire.com',
      'm.mediafire.com',
    ];
  }

  extract(url) {
    const u = new URL(url);

    // /file/QUICKKEY/filename/file
    // /file/QUICKKEY/
    // /?/QUICKKEY
    // /download/QUICKKEY/...
    let key =
      u.pathname.match(/\/file\/([a-z0-9]+)(?:\/|$)/i)?.[1] ||
      u.pathname.match(/\/download\/([a-z0-9]+)/i)?.[1] ||
      u.searchParams.get('qkey') ||
      u.searchParams.get('quickkey') ||
      (u.pathname === '/' && u.hash ? u.hash.slice(1) : null);

    // short form: mediafire.com/?abcdefg
    if (!key && u.search && /^[a-z0-9]+$/i.test(u.search.slice(1))) {
      key = u.search.slice(1);
    }

    if (!key) throw new Error('MediaFire: cannot extract quick key from URL');
    return { key, host: u.hostname.replace(/^m\./, 'www.') };
  }

  validate(html) {
    return {
      valid : html.includes('downloadButton') ||
              html.includes('popsok') ||
              html.includes('download') ||
              /download\d+\.mediafire\.com/i.test(html),
      reason: 'Missing MediaFire download structure',
    };
  }

  async bypass(url) {
    const { key, host } = this.extract(url);
    const jar = new CookieJar();

    // Normalise to the standard file page
    const pageUrl = `https://www.mediafire.com/file/${key}/file`;

    const page = await rawGet(pageUrl, {
      jar,
      referer: 'https://www.google.com/',
      headers: {
        'Accept'                   : 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language'          : 'en-US,en;q=0.9',
        'Upgrade-Insecure-Requests': '1',
        'Sec-Fetch-Dest'           : 'document',
        'Sec-Fetch-Mode'           : 'navigate',
        'Sec-Fetch-Site'           : 'none',
        'Sec-Fetch-User'           : '?1',
      },
      timeout: 20000,
      followRedirects: true,
    });

    if (page.status === 404) throw new Error(`MediaFire: file not found (${key})`);
    if (page.status >= 400) throw new Error(`MediaFire: HTTP ${page.status}`);

    const html = page.body || '';

    // ── Primary: #downloadButton or a.popsok ───────────────────────────
    let direct =
      _attr(html, /id=["']downloadButton["'][^>]*href=["']([^"']+)["']/i) ||
      _attr(html, /href=["']([^"']+)["'][^>]*id=["']downloadButton["']/i) ||
      _attr(html, /class=["'][^"']*popsok[^"']*["'][^>]*href=["']([^"']+)["']/i) ||
      _attr(html, /href=["']([^"']+)["'][^>]*class=["'][^"']*popsok[^"']*["']/i) ||
      _attr(html, /aria-label=["']Download file["'][^>]*href=["']([^"']+)["']/i) ||
      _attr(html, /href=["']([^"']+)["'][^>]*aria-label=["']Download file["']/i);

    // ── Fallback: any downloadN.mediafire.com link ─────────────────────
    if (!direct) {
      const m = html.match(/(https?:\/\/download\d+\.mediafire\.com\/[^\s"'<>]+)/i);
      if (m) direct = m[1].replace(/&amp;/g, '&');
    }

    // ── Last resort: try /file/KEY/file?download=1 redirect ────────────
    if (!direct) {
      try {
        const tryUrl = `https://www.mediafire.com/file/${key}/file?download=1`;
        const r2 = await rawGet(tryUrl, {
          jar,
          referer: pageUrl,
          timeout: 15000,
          followRedirects: false, // we want the Location header
        });
        const loc = r2.headers?.location || r2.headers?.Location;
        if (loc && /download\d+\.mediafire\.com/i.test(loc)) {
          direct = loc.startsWith('http') ? loc : `https://www.mediafire.com${loc}`;
        }
      } catch (_) {}
    }

    if (!direct) {
      console.error('[mediafire] snippet:', html.slice(0, 2000));
      throw new Error('MediaFire: direct download URL not found in page');
    }

    direct = direct.replace(/&amp;/g, '&').trim();

    // ── Metadata ───────────────────────────────────────────────────────
    const meta = _parseMeta(html, key, direct);

    const servers = [{
      label    : 'MediaFire Direct',
      url      : direct,
      server   : 'mediafire',
      bypassed : true,
      resumable: true,
      headers  : {
        'Referer'   : pageUrl,
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
      },
    }];

    return this._result(key, meta, servers, {
      source_url: pageUrl,
      page_url  : pageUrl,
    });
  }
}

// ── helpers ──────────────────────────────────────────────────────────────

function _attr(html, re) {
  const m = html.match(re);
  return m ? m[1].replace(/&amp;/g, '&') : null;
}

function _parseMeta(html, fallbackId, directUrl) {
  const meta = { filename: fallbackId };

  // <title> or filename from page
  const title =
    html.match(/<title[^>]*>([^<]+)<\/title>/i)?.[1]?.trim() ||
    html.match(/class=["'][^"']*filename[^"']*["'][^>]*>([^<]+)</i)?.[1]?.trim();

  if (title) {
    meta.title = title
      .replace(/\s*-\s*MediaFire.*$/i, '')
      .replace(/\s*\|\s*MediaFire.*$/i, '')
      .trim();
    meta.filename = meta.title || fallbackId;
  }

  // size
  const size =
    html.match(/(\d+(?:\.\d+)?\s*(?:GB|MB|KB|B))\b/i)?.[1] ||
    html.match(/class=["'][^"']*file[_-]?size[^"']*["'][^>]*>([^<]+)</i)?.[1]?.trim();
  if (size) meta.size = size.trim();

  // try to get clean name from direct URL path
  try {
    const pathName = new URL(directUrl).pathname.split('/').pop();
    if (pathName && pathName.includes('.') && pathName.length > 3) {
      meta.filename = decodeURIComponent(pathName);
    }
  } catch (_) {}

  return meta;
}

module.exports = new MediaFire();
