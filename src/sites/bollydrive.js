'use strict';

const BaseSite = require('../site-base');
const { rawGet, sleep, CookieJar } = require('../http');

/**
 * BollyDrive / AllMoviesHub-style file pages
 * URL: https://bollydrive.hair/file/67754474
 * Extracts:
 *   - X-Cloud mirror → chains to xcloud plugin
 *   - 10Gbps (data-dv Google Photos / worker)
 *   - FilePress / GdFlix / other mirror <a>
 *   - R2 / Pixeldrain / GoFile ajax buttons if present
 */
class BollyDrive extends BaseSite {
  constructor() {
    super();
    this.name    = 'BollyDrive';
    this.id      = 'bollydrive';
    this.version = '1.0.0';
    this.domains = [
      'bollydrive.hair', 'bollydrive.blog', 'bollydrive.shop',
      'bollydrive.in', 'bollydrive.net', 'bollydrive.org',
      // same family often shares the template
      'allmovieshub.*', // handled by domain list below if needed
    ];
  }

  extract(url) {
    const u = new URL(url);
    // /file/67754474 or /f/67754474
    let m = u.pathname.match(/\/(?:file|f)\/([a-zA-Z0-9_-]+)/i);
    if (m) return { id: m[1], host: u.hostname };

    // bare /67754474
    m = u.pathname.match(/^\/([0-9]{5,})\/?$/);
    if (m) return { id: m[1], host: u.hostname };

    throw new Error('BollyDrive: cannot extract file ID');
  }

  validate(html) {
    return {
      valid: /btn-dl|handle10GbpsDownload|handleR2DirectDownload|Download \[Server|X-Cloud|data-dv=/i.test(html || ''),
      reason: 'Missing BollyDrive / file-page structure',
    };
  }

  async bypass(url) {
    const { id, host } = this.extract(url);
    const jar = new CookieJar();

    const page = await rawGet(url, {
      jar,
      referer: `https://${host}/`,
      headers: {
        Accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
        'Upgrade-Insecure-Requests': '1',
        'Sec-Fetch-Dest': 'document',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Site': 'none',
      },
      timeout: 20000,
    });

    if (page.status === 403) throw new Error('BollyDrive: 403 blocked');
    if (page.status >= 400) throw new Error(`BollyDrive: HTTP ${page.status}`);

    const html = page.body || '';
    if (!this.validate(html).valid) {
      console.error('[bollydrive] snippet:', html.slice(0, 800));
      throw new Error('BollyDrive: page structure not recognised');
    }

    const meta = _parseMeta(html, id);
    const servers = [];
    const seen = new Set();

    // ── 1. X-Cloud / mirror <a class="btn-dl mirror-link"> ─────────────
    const mirrorRe = /<a[^>]+class=["'][^"']*(?:btn-dl|mirror-link)[^"']*["'][^>]*href=["'](https?:\/\/[^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
    let m;
    while ((m = mirrorRe.exec(html)) !== null) {
      const href = m[1].replace(/&amp;/g, '&');
      const text = m[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      if (seen.has(href)) continue;
      seen.add(href);

      const label = /x-?cloud/i.test(text) ? 'X-Cloud'
        : /filepress|filebee/i.test(text) ? 'FilePress'
        : /gdflix/i.test(text) ? 'GdFlix'
        : text.slice(0, 40) || 'Mirror';

      // Chain X-Cloud through its plugin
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
          console.warn('[bollydrive] xcloud chain:', e.message);
          servers.push({ label, url: href, server: 'xcloud', bypassed: false });
        }
      } else {
        servers.push({
          label,
          url: href,
          server: _guessServer(href, label),
          bypassed: false,
        });
      }
    }

    // ── 2. 10Gbps button (data-dv + data-wk + base64 photos) ───────────
    const gbpsRe = /handle10GbpsDownload\s*\(\s*this\s*,\s*['"]([^'"]+)['"]\s*,\s*['"]([^'"]+)['"]\s*,\s*['"]([^'"]+)['"]\s*\)/i;
    const gbpsM = html.match(gbpsRe);
    if (gbpsM) {
      const shareid = gbpsM[1];
      const hasUrl  = gbpsM[2];
      const b64     = gbpsM[3];

      // data-dv attribute on same button
      const dvM = html.match(/data-dv=["'](https?:\/\/[^"']+)["']/i);
      const wkM = html.match(/data-wk=["'](https?:\/\/[^"']+)["']/i);

      if (dvM && dvM[1]) {
        const dv = dvM[1].replace(/&amp;/g, '&');
        if (!seen.has(dv)) {
          seen.add(dv);
          servers.push({
            label: '10Gbps (Google dv)',
            url: dv,
            server: '10gbps',
            bypassed: true,
          });
        }
      }

      if (b64 && hasUrl === 'true') {
        try {
          const photosUrl = Buffer.from(b64, 'base64').toString('utf8');
          if (photosUrl.startsWith('http') && !seen.has(photosUrl)) {
            seen.add(photosUrl);
            servers.push({
              label: '10Gbps (Photos)',
              url: photosUrl,
              server: '10gbps',
              bypassed: true,
            });
          }
        } catch (_) {}
      }

      // Worker path: wk + ?url= photos
      if (wkM && wkM[1] && b64) {
        try {
          const photosUrl = Buffer.from(b64, 'base64').toString('utf8');
          const worker = wkM[1].replace(/\/+$/, '') + '/?url=' + encodeURIComponent(photosUrl);
          if (!seen.has(worker)) {
            seen.add(worker);
            servers.push({
              label: '10Gbps (Worker)',
              url: worker,
              server: '10gbps',
              bypassed: true,
            });
          }
        } catch (_) {}
      }
    }

    // ── 3. R2 / Pixeldrain / GoFile data-shareid buttons (if present) ─
    // These need live ajax; we only surface the shareid for now
    const r2Btn = html.match(/handleR2DirectDownload|Download \[R2/i);
    if (r2Btn) {
      servers.push({
        label: 'R2 Direct (ajax)',
        url: `https://${host}/file/${id}`,
        server: 'r2',
        bypassed: false,
        note: 'needs live /ajax.php?ajax=r2_direct session',
      });
    }

    if (servers.length === 0) {
      throw new Error('BollyDrive: no download buttons found');
    }

    servers.sort((a, b) => _priority(a.server) - _priority(b.server));
    return this._result(id, meta, servers, { host });
  }
}

// ── helpers ───────────────────────────────────────────────────────────────

function _parseMeta(html, fallback) {
  const meta = { filename: fallback };
  const title = html.match(/<title[^>]*>([^<]{5,250})<\/title>/i);
  if (title) meta.filename = title[1].replace(/\s+/g, ' ').trim();
  const size = html.match(/(\d+(?:\.\d+)?\s*(?:GB|MB|KB))/i);
  if (size) meta.size = size[1];
  return meta;
}

function _guessServer(url, label = '') {
  const u = (url || '').toLowerCase();
  const l = (label || '').toLowerCase();
  if (u.includes('xcloud') || l.includes('x-cloud')) return 'xcloud';
  if (u.includes('gdflix') || l.includes('gdflix')) return 'gdflix';
  if (u.includes('filebee') || u.includes('filepress') || l.includes('filepress')) return 'filepress';
  if (u.includes('gofile')) return 'gofile';
  if (u.includes('pixeldrain')) return 'pixeldrain';
  if (u.includes('googleusercontent') || u.includes('photos.app') || l.includes('10gb')) return '10gbps';
  if (u.includes('r2.cloudflare') || u.includes('x-amz-signature')) return 'r2';
  return 'direct';
}

function _priority(server) {
  return ({
    r2: 0,
    xcloud: 1,
    '10gbps': 2,
    gdflix: 3,
    filepress: 4,
    gofile: 5,
    pixeldrain: 6,
    direct: 10,
  })[server] ?? 20;
}

async function _chainPlugin(id, url) {
  try {
    const plugin = require(`./${id}`);
    const res = await plugin.bypass(url);
    return (res && res.servers) ? res.servers : [];
  } catch (e) {
    console.warn(`[bollydrive] plugin ${id}:`, e.message);
    return [];
  }
}

module.exports = new BollyDrive();
