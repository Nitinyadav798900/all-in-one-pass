'use strict';

const BaseSite = require('../site-base');
const { rawGet, sleep, CookieJar } = require('../http');

class HubCloud extends BaseSite {
  constructor() {
    super();
    this.name    = 'HubCloud';
    this.id      = 'hubcloud';
    this.version = '2.0.0';
    this.domains = [
      'hubcloud.mov', 'hubcloud.cx',  'hubcloud.in',
      'hubcloud.pw',  'hubcloud.lol', 'hubcloud.art',
      'hubcloud.me',  'hubcloud.to',
    ];
  }

  extract(url) {
    const u = new URL(url);
    // /drive/ID, /video/ID, /d/ID, /file/ID, /v/ID
    const m = u.pathname.match(/\/(?:drive|video|d|file|v)\/([a-zA-Z0-9_-]+)/);
    if (!m) throw new Error(`HubCloud: cannot extract ID from ${u.pathname}`);
    return { id: m[1], host: u.hostname };
  }

  validate(html) {
    return {
      valid : html.includes('gamerxyt') || html.includes('download') ||
              html.includes('r2.cloudflarestorage') || html.includes('pixeldrain') || html.includes('gpdl.hubcloud'),
      reason: 'Missing HubCloud page structure',
    };
  }

  async bypass(url) {
    const { id } = this.extract(url);
    const jar    = new CookieJar();

    // ── Stage 1: Try all known hosts ─────────────────────────────────
    const HOSTS = [
      'hubcloud.mov', 'hubcloud.cx', 'hubcloud.in',
      'hubcloud.pw',  'hubcloud.lol','hubcloud.art',
    ];

    // Try the original host first, then fallbacks
    const originalHost = new URL(url).hostname;
    const tryHosts     = [originalHost, ...HOSTS.filter(h => h !== originalHost)];

    // Try both /drive/ and /video/ path prefixes
    const pathPrefixes = ['drive', 'video', 'd', 'file'];

    let html1 = null, url1 = null;

    outer:
    for (const host of tryHosts) {
      for (const prefix of pathPrefixes) {
        try {
          const tryUrl = `https://${host}/${prefix}/${id}`;
          const r = await rawGet(tryUrl, {
            jar,
            referer : 'https://www.google.com/',
            headers : {
              'Accept'          : 'text/html,application/xhtml+xml,*/*;q=0.8',
              'Accept-Language' : 'en-US,en;q=0.9',
              'Sec-Fetch-Dest'  : 'document',
              'Sec-Fetch-Mode'  : 'navigate',
              'Sec-Fetch-Site'  : 'none',
            },
            timeout: 12000,
          });
          if (r.status === 200 && r.body && r.body.length > 500) {
            html1 = r.body;
            url1  = r.finalUrl || tryUrl;
            console.log(`[hubcloud] hit: ${tryUrl}`);
            break outer;
          }
        } catch (_) {}
      }
    }

    if (!html1) throw new Error('HubCloud: page not found on any host');

    // ── Stage 2: Extract gamerxyt token URL ──────────────────────────
    const tokenUrl = _extractTokenUrl(html1);
    if (!tokenUrl) {
      console.error('[hubcloud] html snippet:', html1.slice(0, 1500));
      throw new Error('HubCloud: token URL not found');
    }

    console.log('[hubcloud] token URL:', tokenUrl.slice(0, 80));

    // ── Stage 3: Wait + fetch token page ─────────────────────────────
    await sleep(2600 + Math.random() * 400);

    const r2 = await rawGet(tokenUrl, {
      jar,
      referer : url1,
      headers : {
        'Accept'         : 'text/html,application/xhtml+xml,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
        'Sec-Fetch-Dest' : 'document',
        'Sec-Fetch-Mode' : 'navigate',
        'Sec-Fetch-Site' : 'cross-site',
      },
      timeout: 15000,
    });

    if (r2.status >= 400) throw new Error(`HubCloud: token page HTTP ${r2.status}`);

    const html2   = r2.body || '';
    const servers = _parseDownloadPage(html2);

    if (servers.length === 0) {
      console.error('[hubcloud] token page snippet:', html2.slice(0, 1500));
      throw new Error('HubCloud: no download links on token page');
    }

    const meta = _parseMeta(html1, id);
    servers.sort((a, b) => _priority(a.server) - _priority(b.server));

    return this._result(id, meta, servers, {
      token_url : tokenUrl,
      host_used : new URL(url1).hostname,
    });
  }
}

// ── Token URL extractor ───────────────────────────────────────────────────

function _extractTokenUrl(html) {
  // gamerxyt.com link
  const gx1 = html.match(/href=["'](https?:\/\/gamerxyt\.com[^"']+)["']/i);
  if (gx1) return gx1[1];

  const gx2 = html.match(/(https?:\/\/gamerxyt\.com\/[^\s"'<>]+)/i);
  if (gx2) return gx2[1];

  // JS redirect
  const jsRedir = html.match(/window\.location(?:\.href)?\s*=\s*["'](https?:\/\/[^"']+)["']/i);
  if (jsRedir) return jsRedir[1];

  // meta refresh
  const meta = html.match(/<meta[^>]+http-equiv=["']refresh["'][^>]+content=["']\d+;\s*url=([^"']+)["']/i);
  if (meta) return meta[1].trim();

  // any external link with token param
  const tokenLink = html.match(/href=["'](https?:\/\/[^"']+\?[^"']*token=[^"']+)["']/i);
  if (tokenLink) return tokenLink[1];

  return null;
}

// ── Download page parser ──────────────────────────────────────────────────

function _parseDownloadPage(html) {
  const links = [], seen = new Set();
  const push  = (label, url, server) => {
    url = (url || '').trim().replace(/["'\s]+$/, '');
    if (!url || !url.startsWith('http') || seen.has(url)) return;
    seen.add(url);
    links.push({ label, url, server, bypassed: true, via: 'hubcloud-token' });
  };

  let m;

  // R2 Cloudflare Storage
  const r2Re = /href=["'](https?:\/\/[a-z0-9_-]+\.r2\.cloudflarestorage\.com\/[^"']+)["']/gi;
  while ((m = r2Re.exec(html)) !== null) push('Direct Server [R2]', m[1], 'r2');

  // R2 dev
  const r2DevRe = /href=["'](https?:\/\/[^"']+\.r2\.dev\/[^"']+)["']/gi;
  while ((m = r2DevRe.exec(html)) !== null) push('Cloud [R2]', m[1], 'r2');

  // gpdl.hubcloud — 10Gbps
  const gpRe = /href=["'](https?:\/\/gpdl\.hubcloud[^"']+)["']/gi;
  while ((m = gpRe.exec(html)) !== null) push('10Gbps Server', m[1], '10gbps');

  // PixelDrain JS var
  const pxJs = html.match(/var\s+pxl\s*=\s*["'](https?:\/\/pixeldrain[^"']+)["']/i);
  if (pxJs) push('PixelDrain', pxJs[1], 'pixeldrain');

  // PixelDrain href
  const pxRe = /href=["'](https?:\/\/pixeldrain[^"']+)["']/gi;
  while ((m = pxRe.exec(html)) !== null) push('PixelDrain', m[1], 'pixeldrain');

  // FuckingFast / BuzzHeavier
  const ffRe = /href=["'](https?:\/\/fuckingfast\.net\/[^"']+)["']/gi;
  while ((m = ffRe.exec(html)) !== null) push('Buzz Server', m[1], 'fuckingfast');

  const bzRe = /href=["'](https?:\/\/[^"']*buzzheavier[^"']+)["']/gi;
  while ((m = bzRe.exec(html)) !== null) push('BuzzHeavier', m[1], 'buzzheavier');

  // Direct file links
  const fileRe = /href=["'](https?:\/\/[^"']+\.(?:mkv|mp4|avi|zip|rar|7z)[^"']*)["']/gi;
  while ((m = fileRe.exec(html)) !== null) push('Direct File', m[1], 'direct');

  // Generic download buttons with CDN URLs
  const btnRe = /<a[^>]+class=["'][^"']*(?:btn|download|dl)[^"']*["'][^>]+href=["'](https?:\/\/[^"']+)["']/gi;
  while ((m = btnRe.exec(html)) !== null) {
    const u = m[1];
    if (!u.includes('hubcloud') && !u.includes('gamerxyt')) push('Download', u, _guessServer(u));
  }

  return links;
}

// ── Helpers ───────────────────────────────────────────────────────────────

function _parseMeta(html, fallback) {
  const meta  = { filename: fallback };
  const title = html.match(/<title[^>]*>([^<]+)<\/title>/i);
  if (title) meta.title = title[1].trim();
  const size  = html.match(/(\d+(?:\.\d+)?\s*(?:GB|MB|KB|TB))/i);
  if (size)  meta.size  = size[1];
  return meta;
}

function _guessServer(url) {
  const u = url.toLowerCase();
  if (u.includes('r2.cloudflare') || u.includes('r2.dev')) return 'r2';
  if (u.includes('pixeldrain'))    return 'pixeldrain';
  if (u.includes('fuckingfast'))   return 'fuckingfast';
  if (u.includes('buzzheavier'))   return 'buzzheavier';
  if (u.includes('gofile'))        return 'gofile';
  if (u.includes('mega.nz'))       return 'mega';
  if (u.includes('drive.google'))  return 'gdrive';
  if (u.includes('mediafire'))     return 'mediafire';
  return 'direct';
}

function _priority(server) {
  const p = {
    r2: 0, '10gbps': 1,
    pixeldrain: 2, fuckingfast: 3,
    buzzheavier: 4, gofile: 5,
    gdrive: 6, mega: 7,
    mediafire: 8, direct: 9,
  };
  return p[server] ?? 50;
}

module.exports = new HubCloud();
