'use strict';

const BaseSite = require('../site-base');
const { rawGet, sleep, CookieJar } = require('../http');

const MIRRORS = [
  'bollydrive.hair',
  'bollydrive.online',
  'bollydrive.blog',
  'bollydrive.shop',
  'bollydrive.in',
];

class BollyDrive extends BaseSite {
  constructor() {
    super();
    this.name    = 'BollyDrive';
    this.id      = 'bollydrive';
    this.version = '1.1.0';
    this.domains = [
      'bollydrive.hair', 'bollydrive.blog', 'bollydrive.shop',
      'bollydrive.online', 'bollydrive.in', 'bollydrive.net',
    ];
  }

  extract(url) {
    const u = new URL(url);
    let m = u.pathname.match(/\/(?:file|f)\/([a-zA-Z0-9_-]+)/i);
    if (m) return { id: m[1], host: u.hostname };
    m = u.pathname.match(/^\/([0-9]{5,})\/?$/);
    if (m) return { id: m[1], host: u.hostname };
    throw new Error('BollyDrive: cannot extract file ID');
  }

  validate(html) {
    return {
      valid: /btn-dl|handle10GbpsDownload|handleR2DirectDownload|Download \[Server|X-Cloud|data-dv=|xcloud1\./i.test(html || ''),
      reason: 'Missing BollyDrive file-page structure',
    };
  }

  async bypass(url) {
    const { id, host } = this.extract(url);
    const jar = new CookieJar();

    const { html, finalUrl, liveHost } = await _fetchWithMirrors(id, host, jar);
    const meta = _parseMeta(html, id);
    const servers = [];
    const seen = new Set();

    // 1) mirror <a>
    const mirrorRe = /<a[^>]+(?:class=["'][^"']*(?:btn-dl|mirror-link)[^"']*["'][^>]*href=["'](https?:\/\/[^"']+)["']|href=["'](https?:\/\/[^"']+)["'][^>]*class=["'][^"']*(?:btn-dl|mirror-link)[^"']*["'])[^>]*>([\s\S]*?)<\/a>/gi;
    let m;
    while ((m = mirrorRe.exec(html)) !== null) {
      const href = (m[1] || m[2] || '').replace(/&amp;/g, '&');
      const text = (m[3] || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      if (!href || seen.has(href)) continue;
      seen.add(href);

      const label = /x-?cloud/i.test(text + href) ? 'X-Cloud'
        : /filepress|filebee/i.test(text + href) ? 'FilePress'
        : /gdflix/i.test(text + href) ? 'GdFlix'
        : text.slice(0, 40) || 'Mirror';

      if (/xcloud/i.test(href) || /x-?cloud/i.test(text)) {
        try {
          const chained = await _chainPlugin('xcloud', href);
          for (const s of chained) {
            if (s.url && !seen.has(s.url)) {
              seen.add(s.url);
              servers.push({ ...s, label: `X-Cloud → ${s.label || s.server}`, via: 'bollydrive→xcloud' });
            }
          }
        } catch (e) {
          console.warn('[bollydrive] xcloud:', e.message);
          servers.push({ label, url: href, server: 'xcloud', bypassed: false });
        }
      } else {
        servers.push({ label, url: href, server: _guessServer(href, label), bypassed: false });
      }
    }

    // 2) 10Gbps
    const gbpsRe = /handle10GbpsDownload\s*\(\s*this\s*,\s*['"]([^'"]+)['"]\s*,\s*['"]([^'"]+)['"]\s*,\s*['"]([^'"]+)['"]\s*\)/i;
    const gbpsM = html.match(gbpsRe);
    if (gbpsM) {
      const hasUrl = gbpsM[2];
      const b64 = gbpsM[3];
      const dvM = html.match(/data-dv=["'](https?:\/\/[^"']+)["']/i);
      const wkM = html.match(/data-wk=["'](https?:\/\/[^"']+)["']/i);

      if (dvM && !seen.has(dvM[1])) {
        seen.add(dvM[1]);
        servers.push({ label: '10Gbps (dv)', url: dvM[1].replace(/&amp;/g, '&'), server: '10gbps', bypassed: true });
      }
      if (b64 && hasUrl === 'true') {
        try {
          const photosUrl = Buffer.from(b64, 'base64').toString('utf8');
          if (photosUrl.startsWith('http') && !seen.has(photosUrl)) {
            seen.add(photosUrl);
            servers.push({ label: '10Gbps (Photos)', url: photosUrl, server: '10gbps', bypassed: true });
          }
          if (wkM && wkM[1]) {
            const worker = wkM[1].replace(/\/+$/, '') + '/?url=' + encodeURIComponent(photosUrl);
            if (!seen.has(worker)) {
              seen.add(worker);
              servers.push({ label: '10Gbps (Worker)', url: worker, server: '10gbps', bypassed: true });
            }
          }
        } catch (_) {}
      }
    }

    // loose fallbacks if regex missed
    if (servers.length === 0) {
      const loose = html.match(/https?:\/\/(?:xcloud1\.(?:space|sbs)|filebee\.live|new\d*\.gdflix\.io|lh3\.googleusercontent\.com)[^"'\s<>]+/gi) || [];
      for (const u of loose) {
        const clean = u.replace(/&amp;/g, '&');
        if (seen.has(clean)) continue;
        seen.add(clean);
        servers.push({ label: _guessServer(clean), url: clean, server: _guessServer(clean), bypassed: false });
      }
    }

    if (servers.length === 0) {
      throw new Error('BollyDrive: no download buttons found (CF challenge or empty page)');
    }

    servers.sort((a, b) => _priority(a.server) - _priority(b.server));
    return this._result(id, meta, servers, { host: liveHost, final_url: finalUrl });
  }
}

async function _fetchWithMirrors(id, preferredHost, jar) {
  const hosts = [preferredHost, ...MIRRORS].filter(Boolean)
    .filter((h, i, a) => a.indexOf(h) === i);

  const errors = [];
  const headers = {
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9',
    'Cache-Control': 'no-cache',
    Pragma: 'no-cache',
    'Upgrade-Insecure-Requests': '1',
    'Sec-Fetch-Dest': 'document',
    'Sec-Fetch-Mode': 'navigate',
    'Sec-Fetch-Site': 'none',
    'Sec-Fetch-User': '?1',
    'Sec-CH-UA': '"Chromium";v="122", "Not(A:Brand";v="24", "Google Chrome";v="122"',
    'Sec-CH-UA-Mobile': '?0',
    'Sec-CH-UA-Platform': '"Windows"',
  };

  for (const h of hosts) {
    const url = `https://${h}/file/${id}`;
    try {
      const r = await rawGet(url, {
        jar,
        referer: 'https://www.google.com/',
        headers,
        timeout: 18000,
      });
      const body = r.body || '';
      const blocked =
        r.status === 403 ||
        r.status === 503 ||
        /cf-mitigated|just a moment|cf-browser-verification|challenge-platform/i.test(body.slice(0, 3000));

      if (blocked) {
        errors.push(`${h}: CF/403`);
        console.warn(`[bollydrive] blocked ${h}`);
        // still try parse if challenge HTML somehow embeds links (rare)
        if (body.length > 2000 && /btn-dl|xcloud1\.|handle10Gbps/i.test(body)) {
          return { html: body, finalUrl: r.finalUrl || url, liveHost: h };
        }
        continue;
      }
      if (r.status >= 400) {
        errors.push(`${h}: HTTP ${r.status}`);
        continue;
      }
      if (body.length < 500) {
        errors.push(`${h}: short body`);
        continue;
      }
      console.log(`[bollydrive] OK via ${h}`);
      return { html: body, finalUrl: r.finalUrl || url, liveHost: h };
    } catch (e) {
      errors.push(`${h}: ${e.message}`);
    }
  }

  throw new Error(`BollyDrive: 403 blocked (all mirrors): ${errors.slice(0, 5).join('; ')}`);
}

function _parseMeta(html, fallback) {
  const meta = { filename: fallback };
  const title = html.match(/<title[^>]*>([^<]{5,250})<\/title>/i);
  if (title) meta.filename = title[1].replace(/\s+/g, ' ').trim();
  const size = html.match(/(\d+(?:\.\d+)?\s*(?:GB|MB))/i);
  if (size) meta.size = size[1];
  return meta;
}

function _guessServer(url, label = '') {
  const u = (url || '').toLowerCase();
  const l = (label || '').toLowerCase();
  if (u.includes('xcloud') || l.includes('x-cloud')) return 'xcloud';
  if (u.includes('gdflix') || l.includes('gdflix')) return 'gdflix';
  if (u.includes('filebee') || u.includes('filepress')) return 'filepress';
  if (u.includes('googleusercontent') || u.includes('photos.app') || l.includes('10gb')) return '10gbps';
  if (u.includes('r2.cloudflare') || u.includes('x-amz-signature')) return 'r2';
  return 'direct';
}

function _priority(s) {
  return ({ r2: 0, xcloud: 1, '10gbps': 2, gdflix: 3, filepress: 4, direct: 10 })[s] ?? 20;
}

async function _chainPlugin(id, url) {
  try {
    const plugin = require(`./${id}`);
    const res = await plugin.bypass(url);
    return (res && res.servers) ? res.servers : [];
  } catch (e) {
    return [];
  }
}

module.exports = new BollyDrive();
