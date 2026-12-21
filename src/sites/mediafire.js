'use strict';

const BaseSite              = require('../site-base');
const { rawGet, CookieJar } = require('../http');

class MediaFire extends BaseSite {
  constructor() {
    super();
    this.name    = 'MediaFire';
    this.id      = 'mediafire';
    this.version = '2.0.0'; // forceful 403/CF bypass
    this.domains = [
      'mediafire.com',
      'www.mediafire.com',
      'm.mediafire.com',
    ];
  }

  extract(url) {
    const u = new URL(url);
    let key =
      u.pathname.match(/\/file\/([a-z0-9]+)(?:\/|$)/i)?.[1] ||
      u.pathname.match(/\/download\/([a-z0-9]+)/i)?.[1] ||
      u.searchParams.get('qkey') ||
      u.searchParams.get('quickkey');

    if (!key && u.search && /^[a-z0-9]+$/i.test(u.search.slice(1))) {
      key = u.search.slice(1);
    }
    if (!key) throw new Error('MediaFire: cannot extract quick key from URL');
    return { key, host: 'www.mediafire.com' };
  }

  validate(html) {
    return {
      valid : /download\d+\.mediafire\.com/i.test(html) ||
              html.includes('downloadButton') ||
              html.includes('popsok') ||
              html.includes('Download'),
      reason: 'Missing MediaFire download structure',
    };
  }

  async bypass(url) {
    const { key } = this.extract(url);
    const pageUrl = `https://www.mediafire.com/file/${key}/file`;
    const jar     = new CookieJar();

    // ── 1) Metadata via public API (no CF) ────────────────────────────
    let meta = { filename: key };
    try {
      const api = await rawGet(
        `https://www.mediafire.com/api/1.5/file/get_info.php?quick_key=${key}&response_format=json`,
        {
          jar,
          headers: { Accept: 'application/json' },
          timeout: 10000,
        }
      );
      const json = JSON.parse(api.body || '{}');
      const info = json?.response?.file_info;
      if (info) {
        meta = {
          filename : info.filename || key,
          size     : info.size ? _fmtSize(+info.size) : undefined,
          size_bytes: info.size ? +info.size : undefined,
          hash     : info.hash || undefined,
          filetype : info.filetype || undefined,
          mimetype : info.mimetype || undefined,
          created  : info.created || info.created_utc || undefined,
        };
      }
    } catch (e) {
      console.warn('[mediafire] api get_info:', e.message);
    }

    // ── 2) Try normal page fetch ──────────────────────────────────────
    let html = '';
    let direct = null;

    try {
      const page = await rawGet(pageUrl, {
        jar,
        referer: 'https://www.google.com/',
        headers: _browserHeaders(),
        timeout: 20000,
        followRedirects: true,
      });

      html = page.body || '';

      // CF / 403 detection
      const blocked =
        page.status === 403 ||
        page.status === 503 ||
        /Just a moment|cf-browser-verification|challenge-platform|cf-challenge/i.test(html);

      if (!blocked && page.status < 400) {
        direct = _extractDirect(html);
      } else {
        console.warn(`[mediafire] page blocked status=${page.status} — using fallback`);
      }
    } catch (e) {
      console.warn('[mediafire] page fetch failed:', e.message);
    }

    // ── 3) FORCEFUL: Jina reader fallback (bypasses CF) ───────────────
    if (!direct) {
      console.log('[mediafire] → jina.ai fallback');
      try {
        const jinaUrl = `https://r.jina.ai/${pageUrl}`;
        const jina = await rawGet(jinaUrl, {
          headers: {
            Accept: 'text/plain,text/html,*/*',
            'User-Agent': 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
          },
          timeout: 35000,
        });
        const body = jina.body || '';
        direct = _extractDirect(body);

        // jina sometimes wraps URL in markdown
        if (!direct) {
          const md = body.match(/\[Download[^\]]*\]\((https?:\/\/download\d+\.mediafire\.com\/[^)\s]+)\)/i);
          if (md) direct = md[1];
        }
        if (!direct) {
          const plain = body.match(/(https?:\/\/download\d+\.mediafire\.com\/[^\s"'<>\)]+)/i);
          if (plain) direct = plain[1];
        }
      } catch (e) {
        console.warn('[mediafire] jina fallback failed:', e.message);
      }
    }

    // ── 4) Last resort: alternate path / ?download_repair style ───────
    if (!direct) {
      try {
        const alt = await rawGet(`https://www.mediafire.com/file/${key}`, {
          jar,
          referer: 'https://www.google.com/',
          headers: _browserHeaders(),
          timeout: 15000,
          followRedirects: true,
        });
        direct = _extractDirect(alt.body || '');
      } catch (_) {}
    }

    if (!direct) {
      throw new Error(
        'MediaFire: direct link not found (Cloudflare blocked + fallback failed). ' +
        'Try again or use a residential proxy.'
      );
    }

    direct = direct.replace(/&amp;/g, '&').replace(/[)\]>]+$/, '').trim();

    // filename from direct URL if better
    try {
      const pathName = decodeURIComponent(new URL(direct).pathname.split('/').pop() || '');
      if (pathName.includes('.') && pathName.length > 3) meta.filename = pathName;
    } catch (_) {}

    const servers = [{
      label    : 'MediaFire Direct',
      url      : direct,
      server   : 'mediafire',
      bypassed : true,
      resumable: true,
      headers  : {
        Referer   : pageUrl,
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
      },
    }];

    return this._result(key, meta, servers, { source_url: pageUrl });
  }
}

// ── helpers ──────────────────────────────────────────────────────────────

function _browserHeaders() {
  return {
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9',
    'Cache-Control': 'no-cache',
    Pragma: 'no-cache',
    'Upgrade-Insecure-Requests': '1',
    'Sec-Fetch-Dest': 'document',
    'Sec-Fetch-Mode': 'navigate',
    'Sec-Fetch-Site': 'none',
    'Sec-Fetch-User': '?1',
    'sec-ch-ua': '"Chromium";v="124", "Google Chrome";v="124", "Not-A.Brand";v="99"',
    'sec-ch-ua-mobile': '?0',
    'sec-ch-ua-platform': '"Windows"',
  };
}

function _extractDirect(html) {
  if (!html) return null;

  const patterns = [
    /id=["']downloadButton["'][^>]*href=["']([^"']+)["']/i,
    /href=["']([^"']+)["'][^>]*id=["']downloadButton["']/i,
    /class=["'][^"']*popsok[^"']*["'][^>]*href=["']([^"']+)["']/i,
    /href=["']([^"']+)["'][^>]*class=["'][^"']*popsok[^"']*["']/i,
    /aria-label=["']Download file["'][^>]*href=["']([^"']+)["']/i,
    /href=["']([^"']+)["'][^>]*aria-label=["']Download file["']/i,
    /\[Download[^\]]*\]\((https?:\/\/download\d+\.mediafire\.com\/[^)\s]+)\)/i,
    /(https?:\/\/download\d+\.mediafire\.com\/[^\s"'<>\)]+)/i,
  ];

  for (const re of patterns) {
    const m = html.match(re);
    if (m && m[1] && /download\d+\.mediafire\.com/i.test(m[1])) {
      return m[1].replace(/&amp;/g, '&').trim();
    }
  }
  return null;
}

function _fmtSize(bytes) {
  if (!bytes || bytes <= 0) return undefined;
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let n = bytes;
  while (n >= 1024 && i < 4) { n /= 1024; i++; }
  return `${n.toFixed(i > 0 ? 1 : 0)} ${u[i]}`;
}

module.exports = new MediaFire();
