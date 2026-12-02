'use strict';

const BaseSite = require('../site-base');
const { rawGet, CookieJar } = require('../http');

class Gyanigurus extends BaseSite {
  constructor() {
    super();
    this.name    = 'Gyanigurus';
    this.id      = 'gyanigurus';
    this.version = '2.0.0';
    this.domains = ['gyanigurus.online'];
  }

  extract(url) {
    const u = new URL(url);
    const m = u.pathname.match(/\/view\/([a-zA-Z0-9]+)/);
    if (m) return { id: m[1], host: u.hostname };
    throw new Error('Gyanigurus: cannot extract view ID');
  }

  validate(html) {
    return {
      valid : html.includes('content_for_display') || html.includes('hover_a'),
      reason: 'Missing Gyanigurus structure',
    };
  }

  async bypass(url) {
    const { id, host } = this.extract(url);
    const jar = new CookieJar();

    const page = await rawGet(url, {
      jar,
      referer : `https://${host}/`,
      headers : {
        'Accept'          : 'text/html,application/xhtml+xml,*/*;q=0.8',
        'Accept-Language' : 'en-US,en;q=0.9',
        'Sec-Fetch-Dest'  : 'document',
        'Sec-Fetch-Mode'  : 'navigate',
        'Sec-Fetch-Site'  : 'none',
      },
      timeout: 15000,
    });

    if (page.status === 403) throw new Error('Gyanigurus: 403 blocked');
    if (page.status >= 400) throw new Error(`Gyanigurus: HTTP ${page.status}`);

    const html  = page.body || '';
    const links = _extractLinks(html);

    console.log(`[gyanigurus] id=${id} found ${links.length} links`);
    links.forEach(l => console.log(`  → [${l.server}] ${l.url}`));

    if (links.length === 0) throw new Error('Gyanigurus: no links found');

    const title = html.match(/<title[^>]*>([^<]+)<\/title>/i);
    const meta  = { title: title ? title[1].trim() : id };

    links.sort((a, b) => _priority(a.server) - _priority(b.server));

    return this._result(id, meta, links, {
      source_url : url,
      link_count : links.length,
    });
  }
}

// ── Extract links — multiple strategies ──────────────────────────────────

function _extractLinks(html) {
  const results = [], seen = new Set();

  const push = (url) => {
    try { url = new URL(url).href; } catch { return; }
    if (!url.startsWith('http') || seen.has(url)) return;
    seen.add(url);
    results.push({
      label   : _labelFor(url),
      url,
      server  : _guessType(url),
      bypassed: false,
      via     : 'gyanigurus',
    });
  };

  let m;

  // Strategy 1: class="hover_a link" href
  const re1 = /class=["'][^"']*hover_a[^"']*["'][^>]*href=["']([^"']+)["']/gi;
  while ((m = re1.exec(html)) !== null) push(m[1]);

  // Strategy 2: href first then class
  const re2 = /href=["']([^"']+)["'][^>]*class=["'][^"']*hover_a[^"']*["']/gi;
  while ((m = re2.exec(html)) !== null) push(m[1]);

  // Strategy 3: brute-force inside content_for_display section
  // grab entire section including display:none
  const secRe = /id=["']content_for_display["'][\s\S]*?<\/section>/i;
  const sec   = html.match(secRe);
  if (sec) {
    const hrefRe = /href=["'](https?:\/\/[^"']+)["']/gi;
    while ((m = hrefRe.exec(sec[0])) !== null) push(m[1]);
  }

  // Strategy 4: known hosts — scan full HTML
  const knownRe = /href=["'](https?:\/\/(?:[^"']*\.)?(?:hubcloud\.mov|hubdrive\.blog|multicloudlinks\.com|drivehub\.lol|gdflix\.vip|gofile\.io|pixeldrain\.com|streamtape\.com|mega\.nz|drive\.google\.com|mediafire\.com)[^"']*)["']/gi;
  while ((m = knownRe.exec(html)) !== null) push(m[1]);

  return results;
}

function _labelFor(url) {
  try {
    const h = new URL(url).hostname.replace(/^www\./, '').split('.')[0];
    return h.charAt(0).toUpperCase() + h.slice(1);
  } catch { return 'Direct'; }
}

function _guessType(url) {
  const u = url.toLowerCase();
  if (u.includes('hubcloud'))      return 'hubcloud';
  if (u.includes('hubdrive'))      return 'hubdrive';
  if (u.includes('multicloud'))    return 'multicloud';
  if (u.includes('drivehub'))      return 'drivehub';
  if (u.includes('gdflix'))        return 'gdflix';
  if (u.includes('gofile'))        return 'gofile';
  if (u.includes('pixeldrain'))    return 'pixeldrain';
  if (u.includes('streamtape'))    return 'streamtape';
  if (u.includes('mega.nz'))       return 'mega';
  if (u.includes('drive.google'))  return 'gdrive';
  if (u.includes('mediafire'))     return 'mediafire';
  if (u.includes('buzzheavier'))   return 'buzzheavier';
  if (u.includes('fuckingfast'))   return 'fuckingfast';
  if (u.includes('1fichier'))      return '1fichier';
  if (u.includes('voe'))           return 'voe';
  return 'direct';
}

function _priority(server) {
  const p = {
    hubcloud:0, multicloud:0, drivehub:1, hubdrive:1,
    gdflix:2, gofile:3, pixeldrain:4,
    gdrive:5, mega:6, mediafire:7, streamtape:8,
  };
  return p[server] ?? 50;
}

module.exports = new Gyanigurus();
