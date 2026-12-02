'use strict';

const BaseSite = require('../site-base');
const { rawGet, sleep, CookieJar } = require('../http');

class Gyanigurus extends BaseSite {
  constructor() {
    super();
    this.name    = 'Gyanigurus';
    this.id      = 'gyanigurus';
    this.version = '4.0.0';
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

    // ── Stage 1: Fetch gyanigurus page ───────────────────────────────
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

    console.log(`[gyanigurus] id=${id} raw links: ${rawLinks.length}`);
    rawLinks.forEach(l => console.log(`  raw → [${l.server}] ${l.url}`));

    if (rawLinks.length === 0) throw new Error('Gyanigurus: no links found');

    // ── Stage 2: Chain each link through its plugin ───────────────────
    const orchestrator = this._orchestrator;
    const finalServers = [];
    const seen         = new Set();

    const CHAINABLE = new Set([
      'hubcloud', 'hubdrive', 'multicloud', 'drivehub',
      'gdflix', 'gofile', 'pixeldrain', 'streamtape',
      'voe', 'fastdl', 'sendnow',
    ]);

    for (const link of rawLinks) {
      console.log(`[gyanigurus] processing [${link.server}] ${link.url.slice(0,70)}`);

      if (!orchestrator) {
        // No orchestrator — return raw
        if (!seen.has(link.url)) {
          seen.add(link.url);
          finalServers.push(link);
        }
        continue;
      }

      if (!CHAINABLE.has(link.server)) {
        // Unknown type — return raw
        if (!seen.has(link.url)) {
          seen.add(link.url);
          finalServers.push({ ...link, bypassed: false, via: 'gyanigurus-raw' });
        }
        continue;
      }

      // ── Deep bypass via orchestrator ──────────────────────────────
      try {
        const res = await orchestrator.bypass(link.url);

        if (res && res.servers && res.servers.length > 0) {
          console.log(`[gyanigurus] ${link.server} → ${res.servers.length} deep links`);

          for (const s of res.servers) {
            if (!s.url || seen.has(s.url)) continue;
            seen.add(s.url);
            finalServers.push({
              label    : `${link.label} → ${s.label || s.server}`,
              url      : s.url,
              server   : s.server,
              bypassed : s.bypassed || false,
              resumable: s.resumable || false,
              size     : s.size,
              filename : s.filename,
              via      : `gyanigurus→${link.server}`,
              quality  : link.quality,
            });
          }
        } else {
          // Plugin returned empty — keep raw link
          console.warn(`[gyanigurus] ${link.server} returned no servers, keeping raw`);
          if (!seen.has(link.url)) {
            seen.add(link.url);
            finalServers.push({ ...link, via: 'gyanigurus-raw-fallback' });
          }
        }
      } catch (e) {
        console.warn(`[gyanigurus] ${link.server} bypass error: ${e.message}`);
        if (!seen.has(link.url)) {
          seen.add(link.url);
          finalServers.push({ ...link, bypassed: false, via: 'gyanigurus-error-fallback' });
        }
      }

      await sleep(250);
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

// ── Extract raw links from gyanigurus HTML ────────────────────────────────

function _extractLinks(html) {
  const results = [], seen = new Set();

  const push = (rawUrl) => {
    let url;
    try { url = new URL(rawUrl.trim()).href; } catch { return; }
    if (!url.startsWith('http') || seen.has(url)) return;
    seen.add(url);
    const server = _guessType(url);
    results.push({
      label   : _labelFor(url),
      url,
      server,
      bypassed: false,
      via     : 'gyanigurus',
    });
  };

  let m;

  // 1. class="hover_a link" — both attribute orders
  const re1 = /class=["'][^"']*hover_a[^"']*["'][^>]*href=["']([^"']+)["']/gi;
  while ((m = re1.exec(html)) !== null) push(m[1]);

  const re2 = /href=["']([^"']+)["'][^>]*class=["'][^"']*hover_a[^"']*["']/gi;
  while ((m = re2.exec(html)) !== null) push(m[1]);

  // 2. Full content_for_display section scan (display:none — DOM still parseable)
  const secMatch = html.match(/id=["']content_for_display["'][\s\S]{0,50000}?<\/section>/i);
  if (secMatch) {
    const hrefRe = /href=["'](https?:\/\/[^"']{10,})["']/gi;
    while ((m = hrefRe.exec(secMatch[0])) !== null) push(m[1]);
  }

  // 3. Brute-force: known domains anywhere in HTML
  const knownPattern = new RegExp(
    'href=["\\'](https?:\\/\\/(?:[^"\\']*\\.)?(?:' +
    'hubcloud\\.mov|hubcloud\\.lol|hubcloud\\.art|' +
    'hubdrive\\.blog|hubdrive\\.lol|' +
    'multicloudlinks\\.com|new\\d*\\.multicloudlinks\\.com|' +
    'drivehub\\.lol|drivehub\\.art|' +
    'gdflix\\.vip|gdflix\\.lol|' +
    'gofile\\.io\\/d|' +
    'pixeldrain\\.com|' +
    'streamtape\\.com|streamtape\\.net|' +
    'voe\\.sx|' +
    'send\\.cm|send\\.now|' +
    'fastdl\\.rest|fastdl\\.icu|fastdl\\.top|fastdl\\.lol|' +
    'mega\\.nz|' +
    'drive\\.google\\.com|' +
    'mediafire\\.com|' +
    'buzzheavier\\.com|' +
    'fuckingfast\\.net|' +
    '1fichier\\.com' +
    ')[^"\\']*)["\\'\\s]',
    'gi'
  );
  while ((m = knownPattern.exec(html)) !== null) push(m[1]);

  return results;
}

function _labelFor(url) {
  try {
    const h = new URL(url).hostname
      .replace(/^www\./, '')
      .replace(/^new\d+\./, '')
      .split('.')[0];
    return h.charAt(0).toUpperCase() + h.slice(1);
  } catch { return 'Direct'; }
}

function _guessType(url) {
  const u = url.toLowerCase();
  if (u.includes('hubcloud'))                           return 'hubcloud';
  if (u.includes('hubdrive'))                           return 'hubdrive';
  if (u.includes('multicloudlinks') ||
      u.includes('multicloud'))                         return 'multicloud';
  if (u.includes('drivehub'))                           return 'drivehub';
  if (u.includes('gdflix'))                             return 'gdflix';
  if (u.includes('gofile'))                             return 'gofile';
  if (u.includes('pixeldrain'))                         return 'pixeldrain';
  if (u.includes('streamtape'))                         return 'streamtape';
  if (u.includes('voe'))                                return 'voe';
  if (u.includes('mega.nz'))                            return 'mega';
  if (u.includes('drive.google'))                       return 'gdrive';
  if (u.includes('mediafire'))                          return 'mediafire';
  if (u.includes('buzzheavier'))                        return 'buzzheavier';
  if (u.includes('fuckingfast'))                        return 'fuckingfast';
  if (u.includes('1fichier'))                           return '1fichier';
  if (u.includes('fastdl'))                             return 'fastdl';
  if (u.includes('send.cm') || u.includes('send.now')) return 'sendnow';
  return 'direct';
}

function _priority(server) {
  const p = {
    r2:0, cdn:0,
    hubcloud:1, multicloud:1,
    drivehub:2, hubdrive:2,
    gdflix:3, gofile:4,
    pixeldrain:5, gdrive:6,
    mega:7, mediafire:8,
    streamtape:9, voe:10,
    fastdl:11, sendnow:12,
    direct:50,
  };
  return p[server] ?? 30;
}

module.exports = new Gyanigurus();
