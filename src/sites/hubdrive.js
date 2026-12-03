'use strict';

const BaseSite = require('../site-base');
const { rawGet, rawPost, sleep, CookieJar } = require('../http');

class HubDrive extends BaseSite {
  constructor() {
    super();
    this.name    = 'HubDrive';
    this.id      = 'hubdrive';
    this.version = '2.0.0';
    this.domains = [
      'hubdrive.blog', 'hubdrive.lol', 'hubdrive.art',
      'hubdrive.me',   'hubdrive.de',  'hubdrive.mom',
      'hubdrive.hair', 'hubdrive.dad', 'hubdrive.vip',
    ];
  }

  extract(url) {
    const u = new URL(url);
    // /file/ID, /d/ID, /drive/ID, /v/ID, /video/ID
    const m = u.pathname.match(/\/(?:file|d|drive|v|video)\/([a-zA-Z0-9_-]+)/);
    if (!m) throw new Error(`HubDrive: cannot extract ID from ${u.pathname}`);
    return { id: m[1], host: u.hostname };
  }

  validate(html) {
    return {
      valid : html.includes('download') || html.includes('gdrive') ||
              html.includes('pixeldrain') || html.includes('r2.'),
      reason: 'Missing HubDrive page structure',
    };
  }

  async bypass(url) {
    const { id, host } = this.extract(url);
    const jar          = new CookieJar();

    // ── Stage 1: GET page ─────────────────────────────────────────────
    const page = await rawGet(url, {
      jar,
      referer : 'https://www.google.com/',
      headers : {
        'Accept'          : 'text/html,application/xhtml+xml,*/*;q=0.8',
        'Accept-Language' : 'en-US,en;q=0.9',
        'Sec-Fetch-Dest'  : 'document',
        'Sec-Fetch-Mode'  : 'navigate',
        'Sec-Fetch-Site'  : 'none',
      },
      timeout: 15000,
    });

    if (page.status === 403) throw new Error('HubDrive: 403 blocked');
    if (page.status >= 400) throw new Error(`HubDrive: HTTP ${page.status}`);

    const html1 = page.body || '';

    // ── Check: direct links already on page ───────────────────────────
    const directLinks = _parseDownloadLinks(html1);
    if (directLinks.length > 0) {
      console.log(`[hubdrive] direct links found on page: ${directLinks.length}`);
      const meta = _parseMeta(html1, id);
      directLinks.sort((a, b) => _priority(a.server) - _priority(b.server));
      return this._result(id, meta, directLinks, { host });
    }

    // ── Stage 2: Extract form + POST ─────────────────────────────────
    const form = _extractForm(html1);
    console.log('[hubdrive] form:', JSON.stringify(form));

    if (form && (form._token || form.csrf)) {
      await sleep(1000);

      const postData = {
        ...(form._token  ? { _token       : form._token }  : {}),
        ...(form.csrf    ? { _token        : form.csrf }    : {}),
        ...(form.action  ? { action        : form.action }  : { action: 'download' }),
        ...(form.id      ? { id            : form.id }      : { id }),
      };

      try {
        const r2 = await rawPost(url, postData, {
          jar,
          referer : url,
          headers : {
            'Accept'           : 'application/json, text/html, */*',
            'X-Requested-With' : 'XMLHttpRequest',
            'Origin'           : `https://${host}`,
            'Sec-Fetch-Dest'   : 'empty',
            'Sec-Fetch-Mode'   : 'cors',
            'Sec-Fetch-Site'   : 'same-origin',
          },
          timeout: 15000,
        });

        const body = r2.body || '';

        // JSON response
        try {
          const json = JSON.parse(body);
          const dl   = json.url || json.link || json.download_url || json.direct_url;
          if (dl && dl.startsWith('http')) {
            const meta = _parseMeta(html1, id);
            const svr  = _guessServer(dl);
            return this._result(id, meta, [{
              label   : `HubDrive → ${svr}`,
              url     : dl,
              server  : svr,
              bypassed: true,
              via     : 'hubdrive-post-json',
            }], { host });
          }
        } catch (_) {}

        // HTML response
        const postLinks = _parseDownloadLinks(body);
        if (postLinks.length > 0) {
          const meta = _parseMeta(html1, id);
          postLinks.sort((a, b) => _priority(a.server) - _priority(b.server));
          return this._result(id, meta, postLinks, { host, via: 'hubdrive-post-html' });
        }
      } catch (e) {
        console.warn('[hubdrive] POST failed:', e.message);
      }
    }

    // ── Stage 3: HubCloud chain (some hubdrive pages embed hubcloud) ──
    const hcLink = html1.match(/href=["'](https?:\/\/hubcloud\.[a-z]+\/[^"']+)["']/i);
    if (hcLink) {
      console.log('[hubdrive] found hubcloud link, chaining...');
      try {
        const hc  = require('./hubcloud');
        const res = await hc.bypass(hcLink[1]);
        if (res && res.servers && res.servers.length > 0) {
          const meta = _parseMeta(html1, id);
          return this._result(id, meta, res.servers.map(s => ({
            ...s,
            via: `hubdrive→hubcloud`,
          })), { host });
        }
      } catch (e) {
        console.warn('[hubdrive] hubcloud chain failed:', e.message);
      }
    }

    // ── Stage 4: Try alternate domain ────────────────────────────────
    const ALT_HOSTS = [
      'hubdrive.blog', 'hubdrive.lol', 'hubdrive.art',
      'hubdrive.de',   'hubdrive.mom', 'hubdrive.hair',
    ].filter(h => h !== host);

    for (const altHost of ALT_HOSTS) {
      // try /file/ and /d/ path prefixes
      for (const prefix of ['file', 'd', 'drive']) {
        try {
          const altUrl = `https://${altHost}/${prefix}/${id}`;
          const r = await rawGet(altUrl, {
            jar,
            referer : 'https://www.google.com/',
            headers : { 'Accept': 'text/html,*/*' },
            timeout : 10000,
          });
          if (r.status === 200 && r.body.length > 500) {
            const altLinks = _parseDownloadLinks(r.body);
            if (altLinks.length > 0) {
              const meta = _parseMeta(r.body, id);
              altLinks.sort((a, b) => _priority(a.server) - _priority(b.server));
              return this._result(id, meta, altLinks, {
                host     : altHost,
                alt_url  : altUrl,
                via      : 'hubdrive-alt-host',
              });
            }
          }
        } catch (_) {}
      }
    }

    // ── Fallback: return raw URL ──────────────────────────────────────
    const meta = _parseMeta(html1, id);
    return this._result(id, meta, [{
      label   : 'HubDrive',
      url,
      server  : 'hubdrive',
      bypassed: false,
      via     : 'direct-fallback',
    }], { host });
  }
}

// ── Extract download links from HTML ─────────────────────────────────────

function _parseDownloadLinks(html) {
  const links = [], seen = new Set();
  const push  = (label, url, server) => {
    url = (url || '').trim().replace(/["'\s]+$/, '');
    if (!url || !url.startsWith('http') || seen.has(url)) return;
    seen.add(url);
    links.push({ label, url, server, bypassed: true, via: 'hubdrive' });
  };

  let m;

  // R2
  const r2Re = /href=["'](https?:\/\/[^"']+\.r2\.cloudflarestorage\.com\/[^"']+)["']/gi;
  while ((m = r2Re.exec(html)) !== null) push('Direct [R2]', m[1], 'r2');

  const r2DevRe = /href=["'](https?:\/\/[^"']+\.r2\.dev\/[^"']+)["']/gi;
  while ((m = r2DevRe.exec(html)) !== null) push('Cloud [R2]', m[1], 'r2');

  // Google Drive
  const gdRe = /href=["'](https?:\/\/drive\.google\.com\/[^"']+)["']/gi;
  while ((m = gdRe.exec(html)) !== null) push('Google Drive', m[1], 'gdrive');

  // PixelDrain
  const pxRe = /href=["'](https?:\/\/pixeldrain[^"']+)["']/gi;
  while ((m = pxRe.exec(html)) !== null) push('PixelDrain', m[1], 'pixeldrain');

  // GoFile
  const gfRe = /href=["'](https?:\/\/gofile\.io\/d\/[^"']+)["']/gi;
  while ((m = gfRe.exec(html)) !== null) push('GoFile', m[1], 'gofile');

  // Mega
  const mgRe = /href=["'](https?:\/\/mega\.nz\/[^"']+)["']/gi;
  while ((m = mgRe.exec(html)) !== null) push('Mega', m[1], 'mega');

  // MediaFire
  const mfRe = /href=["'](https?:\/\/[^"']*mediafire[^"']+)["']/gi;
  while ((m = mfRe.exec(html)) !== null) push('MediaFire', m[1], 'mediafire');

  // FuckingFast / BuzzHeavier
  const ffRe = /href=["'](https?:\/\/fuckingfast\.net\/[^"']+)["']/gi;
  while ((m = ffRe.exec(html)) !== null) push('FuckingFast', m[1], 'fuckingfast');

  const bzRe = /href=["'](https?:\/\/[^"']*buzzheavier[^"']+)["']/gi;
  while ((m = bzRe.exec(html)) !== null) push('BuzzHeavier', m[1], 'buzzheavier');

  // 1Fichier
  const ofRe = /href=["'](https?:\/\/1fichier\.com\/[^"']+)["']/gi;
  while ((m = ofRe.exec(html)) !== null) push('1Fichier', m[1], '1fichier');

  // HubCloud link (chain candidate)
  const hcRe = /href=["'](https?:\/\/hubcloud\.[a-z]+\/[^"']+)["']/gi;
  while ((m = hcRe.exec(html)) !== null) push('HubCloud', m[1], 'hubcloud');

  // Direct file extensions
  const fileRe = /href=["'](https?:\/\/[^"']+\.(?:mkv|mp4|avi|zip|rar|7z)[^"']*)["']/gi;
  while ((m = fileRe.exec(html)) !== null) push('Direct File', m[1], 'direct');

  // JSON url fields
  const jsonUrl = html.match(/"(?:url|download_url|link|direct_url)"\s*:\s*"(https?:\/\/[^"]+)"/gi);
  if (jsonUrl) {
    for (const jm of jsonUrl) {
      const u = jm.match(/"(https?:\/\/[^"]+)"/)?.[1];
      if (u) push('Direct', u, _guessServer(u));
    }
  }

  return links;
}

// ── Form extractor ────────────────────────────────────────────────────────

function _extractForm(html) {
  const form = {};

  // Laravel _token
  const token = html.match(/<input[^>]+name=["']_token["'][^>]+value=["']([^"']+)["']/i)
             || html.match(/<input[^>]+value=["']([^"']+)["'][^>]+name=["']_token["']/i);
  if (token) form._token = token[1];

  // csrf-token meta
  const csrf = html.match(/<meta[^>]+name=["']csrf-token["'][^>]+content=["']([^"']+)["']/i);
  if (csrf) form.csrf = csrf[1];

  // action field
  const action = html.match(/<input[^>]+name=["']action["'][^>]+value=["']([^"']+)["']/i);
  if (action) form.action = action[1];

  // id field
  const id = html.match(/<input[^>]+name=["']id["'][^>]+value=["']([^"']+)["']/i)
          || html.match(/<input[^>]+value=["']([^"']+)["'][^>]+name=["']id["']/i);
  if (id) form.id = id[1];

  return form;
}

// ── Helpers ───────────────────────────────────────────────────────────────

function _parseMeta(html, fallback) {
  const meta  = { filename: fallback };
  const title = html.match(/<title[^>]*>([^<]+)<\/title>/i);
  if (title) meta.title = title[1].trim();
  const size  = html.match(/(\d+(?:\.\d+)?\s*(?:GB|MB|KB|TB))/i);
  if (size)  meta.size  = size[1];
  const name  = html.match(/(?:data-name|filename|file-name)=["']([^"']+)["']/i);
  if (name)  meta.filename = name[1].trim();
  return meta;
}

function _guessServer(url) {
  const u = url.toLowerCase();
  if (u.includes('r2.cloudflare') || u.includes('r2.dev')) return 'r2';
  if (u.includes('drive.google'))  return 'gdrive';
  if (u.includes('pixeldrain'))    return 'pixeldrain';
  if (u.includes('gofile'))        return 'gofile';
  if (u.includes('mega.nz'))       return 'mega';
  if (u.includes('mediafire'))     return 'mediafire';
  if (u.includes('fuckingfast'))   return 'fuckingfast';
  if (u.includes('buzzheavier'))   return 'buzzheavier';
  if (u.includes('1fichier'))      return '1fichier';
  if (u.includes('hubcloud'))      return 'hubcloud';
  return 'direct';
}

function _priority(server) {
  const p = {
    r2: 0, gdrive: 1,
    pixeldrain: 2, gofile: 3,
    mega: 4, mediafire: 5,
    fuckingfast: 6, buzzheavier: 7,
    '1fichier': 8, hubcloud: 9,
    direct: 10,
  };
  return p[server] ?? 50;
}

module.exports = new HubDrive();
