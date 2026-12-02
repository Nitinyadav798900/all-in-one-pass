'use strict';

const BaseSite = require('../site-base');
const { rawGet, sleep, CookieJar } = require('../http');

class Gyanigurus extends BaseSite {
  constructor() {
    super();
    this.name    = 'Gyanigurus';
    this.id      = 'gyanigurus';
    this.version = '3.0.0';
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

    const html     = page.body || '';
    const rawLinks = _extractLinks(html);

    console.log(`[gyanigurus] id=${id} found ${rawLinks.length} raw links`);
    rawLinks.forEach(l => console.log(`  → [${l.server}] ${l.url}`));

    if (rawLinks.length === 0) throw new Error('Gyanigurus: no links found');

    // ── Chain each link through orchestrator ──────────────────────────
    const orchestrator = this._orchestrator;
    const finalServers = [];
    const seen         = new Set();

    const CHAINABLE = new Set([
      'hubcloud','hubdrive','multicloud','drivehub',
      'gdflix','gofile','pixeldrain','streamtape','voe',
      'fastdl','sendnow',
    ]);

    for (const link of rawLinks) {
      if (orchestrator && CHAINABLE.has(link.server)) {
        try {
          console.log(`[gyanigurus] chaining ${link.server}: ${link.url.slice(0, 70)}`);
          const res = await orchestrator.bypass(link.url);
          if (res && res.servers && res.servers.length > 0) {
            for (const s of res.servers) {
              if (seen.has(s.url)) continue;
              seen.add(s.url);
              finalServers.push({
                ...s,
                label : `[${link.label}→${s.label || s.server}]`,
                via   : `gyanigurus→${link.server}`,
              });
            }
            await sleep(200);
            continue;
          }
        } catch (e) {
          console.warn(`[gyanigurus] chain failed ${link.server}: ${e.message}`);
        }
      }

      // fallback: return raw link
      if (!seen.has(link.url)) {
        seen.add(link.url);
        finalServers.push(link);
      }
    }

    if (finalServers.length === 0) throw new Error('Gyanigurus: all chains failed');

    finalServers.sort((a, b) => _priority(a.server) - _priority(b.server));

    const title = html.match(/<title[^>]*>([^<]+)<\/title>/i);
    const meta  = { title: title ? title[1].trim() : id };

    return this._result(id, meta, finalServers, {
      source_url : url,
      link_count : finalServers.length,
    });
  }
}

// ── Extract links — full aggressive scan ─────────────────────────────────

function _extractLinks(html) {
  const results = [], seen = new Set();

  const push = (url) => {
    try { url = new URL(url.trim()).href; } catch { return; }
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

  // Strategy 1: class hover_a link
  const re1 = /class=["'][^"']*hover_a[^"']*["'][^>]*href=["']([^"']+)["']/gi;
  while ((m = re1.exec(html)) !== null) push(m[1]);

  const re2 = /href=["']([^"']+)["'][^>]*class=["'][^"']*hover_a[^"']*["']/gi;
  while ((m = re2.exec(html)) !== null) push(m[1]);

  // Strategy 2: entire content_for_display section (display:none — still in DOM)
  const secMatch = html.match(/id=["']content_for_display["'][\s\S]*?<\/section>/i);
  if (secMatch) {
    const hrefRe = /href=["'](https?:\/\/[^"']+)["']/gi;
    while ((m = hrefRe.exec(secMatch[0])) !== null) push(m[1]);
  }

  // Strategy 3: brute-force known domains anywhere in HTML
  const knownRe = /href=["'](https?:\/\/(?:[^"']*\.)?(?:hubcloud\.mov|hubdrive\.blog|multicloudlinks\.com|drivehub\.lol|gdflix\.vip|gofile\.io\/d|pixeldrain\.com|streamtape\.com|mega\.nz|drive\.google\.com|mediafire\.com|buzzheavier\.com|fuckingfast\.net|1fichier\.com|voe\.sx|fastdl\.rest|fastdl\.icu|send\.cm|send\.now)[^"']*)["']/gi;
  while ((m = knownRe.exec(html)) !== null) push(m[1]);

  return results;
}

function _labelFor(url) {
  try {
    const h = new URL(url).hostname.replace(/^www\.|^new\d*\./, '').split('.')[0];
    return h.charAt(0).toUpperCase() + h.slice(1);
  } catch { return 'Direct'; }
}

function _guessType(url) {
  const u = url.toLowerCase();
  if (u.includes('hubcloud'))          return 'hubcloud';
  if (u.includes('hubdrive'))          return 'hubdrive';
  if (u.includes('multicloudlinks') ||
      u.includes('multicloud'))        return 'multicloud';
  if (u.includes('drivehub'))          return 'drivehub';
  if (u.includes('gdflix'))            return 'gdflix';
  if (u.includes('gofile'))            return 'gofile';
  if (u.includes('pixeldrain'))        return 'pixeldrain';
  if (u.includes('streamtape'))        return 'streamtape';
  if (u.includes('voe'))               return 'voe';
  if (u.includes('mega.nz'))           return 'mega';
  if (u.includes('drive.google'))      return 'gdrive';
  if (u.includes('mediafire'))         return 'mediafire';
  if (u.includes('buzzheavier'))       return 'buzzheavier';
  if (u.includes('fuckingfast'))       return 'fuckingfast';
  if (u.includes('1fichier'))          return '1fichier';
  if (u.includes('fastdl'))            return 'fastdl';
  if (u.includes('send.cm') ||
      u.includes('send.now'))          return 'sendnow';
  return 'direct';
}

function _priority(server) {
  const p = {
    hubcloud:0, multicloud:0, drivehub:1, hubdrive:1,
    gdflix:2, gofile:3, pixeldrain:4,
    gdrive:5, mega:6, mediafire:7,
    streamtape:8, voe:9, fastdl:10,
  };
  return p[server] ?? 50;
}

module.exports = new Gyanigurus();
