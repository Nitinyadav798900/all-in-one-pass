'use strict';

const BaseSite = require('../site-base');
const { rawGet, rawPost, CookieJar } = require('../http');

class Fastilinks extends BaseSite {
  constructor() {
    super();
    this.name    = 'Fastilinks';
    this.id      = 'fastilinks';
    this.version = '1.0.0';
    this.domains = [
      'fastilinks.beauty',
      'fastilinks.fun',
      'fastilinks.com',
      'fastilinks.to',
      'fastilinks.cc',
      'fastilinks.info',
    ];
  }

  extract(url) {
    const u     = new URL(url);
    const match = u.pathname.match(/\/view\/([a-zA-Z0-9_-]+)/);
    if (!match) throw new Error('Fastilinks: cannot extract view ID');
    return { id: match[1], host: u.hostname };
  }

  validate(html) {
    return {
      valid : html.includes('view-links') || html.includes('Unlock') || html.includes('_csrf_token'),
      reason: 'Missing Fastilinks structure',
    };
  }

  async bypass(url) {
    const { id, host } = this.extract(url);
    const jar     = new CookieJar();
    const baseUrl = `https://${host}`;
    const viewUrl = `${baseUrl}/view/${id}`;

    // ── Stage 1: GET page — cookies + CSRF ───────────────────────────
    const page = await rawGet(viewUrl, {
      jar,
      referer: 'https://www.google.com/',
      headers: {
        'Accept'                   : 'text/html,application/xhtml+xml,*/*;q=0.8',
        'Accept-Language'          : 'en-US,en;q=0.9',
        'Upgrade-Insecure-Requests': '1',
        'Sec-Fetch-Dest'           : 'document',
        'Sec-Fetch-Mode'           : 'navigate',
        'Sec-Fetch-Site'           : 'none',
        'Sec-Fetch-User'           : '?1',
      },
      timeout: 15000,
    });

    if (page.status === 404) throw new Error(`Fastilinks: page not found (${id})`);
    if (page.status >= 400) throw new Error(`Fastilinks: HTTP ${page.status}`);

    const html1 = page.body || '';

    // ── Check: links already on page (no CSRF needed) ────────────────
    if (html1.includes('view-links') && html1.includes('view-well')) {
      const servers = _parseLinks(html1);
      if (servers.length > 0) {
        return this._result(id, _parseMeta(html1, id), servers);
      }
    }

    // ── Extract CSRF token ────────────────────────────────────────────
    const csrf = _extractCsrf(html1);
    if (!csrf) {
      console.error('[fastilinks] html snippet:', html1.slice(0, 1000));
      throw new Error('Fastilinks: CSRF token not found');
    }

    console.log(`[fastilinks] csrf: ${csrf.name} = ${csrf.value.slice(0, 10)}...`);

    // ── Stage 2: POST — unlock links ─────────────────────────────────
    const postBody = { [csrf.name]: csrf.value };

    const r2 = await rawPost(viewUrl, postBody, {
      jar,
      referer : viewUrl,
      headers : {
        'Accept'                   : 'text/html,application/xhtml+xml,*/*;q=0.8',
        'Accept-Language'          : 'en-US,en;q=0.9',
        'Upgrade-Insecure-Requests': '1',
        'Sec-Fetch-Dest'           : 'document',
        'Sec-Fetch-Mode'           : 'navigate',
        'Sec-Fetch-Site'           : 'same-origin',
        'Sec-Fetch-User'           : '?1',
        'Origin'                   : baseUrl,
      },
      timeout: 15000,
    });

    const html2 = r2.body || '';

    if (!html2.includes('view-links') && !html2.includes('view-well')) {
      console.error('[fastilinks] POST response snippet:', html2.slice(0, 1000));
      throw new Error('Fastilinks: unlock failed — CSRF rejected or page changed');
    }

    const servers = _parseLinks(html2);
    if (servers.length === 0) {
      console.error('[fastilinks] view-well html:', html2.slice(0, 2000));
      throw new Error('Fastilinks: no download links found after unlock');
    }

    return this._result(id, _parseMeta(html2, id), servers);
  }
}

// ── CSRF extract ──────────────────────────────────────────────────────────

function _extractCsrf(html) {
  // <input type="hidden" name="_csrf_token_XXXX" value="YYYY"/>
  const m = html.match(/<input[^>]+name=["'](_csrf_token_[^"']+)["'][^>]+value=["']([^"']+)["']/i)
         || html.match(/<input[^>]+value=["']([^"']+)["'][^>]+name=["'](_csrf_token_[^"']+)["']/i);
  if (!m) return null;

  // handle both attr orders
  const isNameFirst = m[1].startsWith('_csrf');
  return {
    name : isNameFirst ? m[1] : m[2],
    value: isNameFirst ? m[2] : m[1],
  };
}

// ── Parse all download links ──────────────────────────────────────────────

function _parseLinks(html) {
  const links = [], seen = new Set();
  const push  = (label, url, server) => {
    // clean trailing quotes/garbage
    url = url.replace(/["'\s]+$/, '').trim();
    if (!url || !url.startsWith('http') || seen.has(url)) return;
    seen.add(url);
    links.push({ label, url, server });
  };

  // primary: .view-well anchors
  const wellMatch = html.match(/<div[^>]*class=["'][^"']*view-well[^"']*["'][^>]*>([\s\S]*?)<\/div>/i);
  const target    = wellMatch ? wellMatch[1] : html;

  let m;
  const hrefRe = /href=["']([^"']{10,})["']/gi;
  while ((m = hrefRe.exec(target)) !== null) {
    const url    = m[1].replace(/["'\s]+$/, '').trim();
    const server = _guessServer(url);
    const label  = _guessLabel(url);
    push(label, url, server);
  }

  return links;
}

// ── Guess server type ─────────────────────────────────────────────────────

function _guessServer(url) {
  if (url.includes('gdflix'))          return 'gdflix';
  if (url.includes('drivehub'))        return 'drivehub';
  if (url.includes('gofile.io'))       return 'gofile';
  if (url.includes('vikingfile'))      return 'vikingfile';
  if (url.includes('megaup'))          return 'megaup';
  if (url.includes('uploadhub'))       return 'uploadhub';
  if (url.includes('send.now'))        return 'sendnow';
  if (url.includes('pixeldrain'))      return 'pixeldrain';
  if (url.includes('hubcloud'))        return 'hubcloud';
  if (url.includes('mega.nz'))         return 'mega';
  if (url.includes('drive.google'))    return 'gdrive';
  if (url.includes('mediafire'))       return 'mediafire';
  if (url.includes('buzzheavier'))     return 'buzzheavier';
  if (url.includes('fuckingfast'))     return 'fuckingfast';
  if (url.includes('1fichier'))        return '1fichier';
  if (url.includes('r2.cloudflare'))  return 'r2';
  if (url.includes('filebee'))         return 'filebee';
  if (url.includes('t.me'))            return 'telegram';
  return 'direct';
}

function _guessLabel(url) {
  if (url.includes('gdflix'))          return 'GDFlix';
  if (url.includes('drivehub'))        return 'DriveHub';
  if (url.includes('gofile.io'))       return 'GoFile';
  if (url.includes('vikingfile'))      return 'VikingFile';
  if (url.includes('megaup'))          return 'MegaUp';
  if (url.includes('uploadhub'))       return 'UploadHub';
  if (url.includes('send.now'))        return 'Send.Now';
  if (url.includes('pixeldrain'))      return 'PixelDrain';
  if (url.includes('hubcloud'))        return 'HubCloud';
  if (url.includes('mega.nz'))         return 'Mega';
  if (url.includes('drive.google'))    return 'Google Drive';
  if (url.includes('mediafire'))       return 'MediaFire';
  if (url.includes('buzzheavier'))     return 'BuzzHeavier';
  if (url.includes('fuckingfast'))     return 'FuckingFast';
  if (url.includes('1fichier'))        return '1Fichier';
  if (url.includes('r2.cloudflare'))  return 'Direct Server';
  if (url.includes('filebee'))         return 'FileBee';
  if (url.includes('t.me'))            return 'Telegram';
  return 'Download Link';
}

function _parseMeta(html, fallbackId) {
  const meta  = { filename: fallbackId };
  const title = html.match(/<title[^>]*>([^<]{5,200})<\/title>/i);
  if (title) meta.title = title[1].trim();
  const date  = html.match(/Created On<\/i>\s*<em[^>]*>([^<]+)<\/em>/i);
  if (date)  meta.created = date[1].trim();
  return meta;
}

module.exports = new Fastilinks();
