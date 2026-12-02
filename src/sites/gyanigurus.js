'use strict';

const BaseSite = require('../site-base');
const { rawGet, sleep, CookieJar } = require('../http');

class Gyanigurus extends BaseSite {
  constructor() {
    super();
    this.name    = 'Gyanigurus';
    this.id      = 'gyanigurus';
    this.version = '5.0.0';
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
    rawLinks.forEach(l => console.log(`  raw → [${l.type}] ${l.url}`));

    if (rawLinks.length === 0) throw new Error('Gyanigurus: no links found');

    const title = html.match(/<title[^>]*>([^<]+)<\/title>/i);
    const meta  = { title: title ? title[1].trim() : id };

    // ── Stage 2: Chain each link through its own plugin ───────────────
    const finalServers = [];
    const seen         = new Set();

    for (const link of rawLinks) {
      try {
        const chained = await _chainLink(link, jar);
        for (const s of chained) {
          if (!s.url || seen.has(s.url)) continue;
          seen.add(s.url);
          finalServers.push(s);
        }
      } catch (e) {
        console.warn(`[gyanigurus] chain failed [${link.type}] ${link.url.slice(0,60)}: ${e.message}`);
        if (!seen.has(link.url)) {
          seen.add(link.url);
          finalServers.push({
            label   : link.label,
            url     : link.url,
            server  : link.type,
            bypassed: false,
            via     : 'gyanigurus-fallback',
          });
        }
      }
      await sleep(300);
    }

    if (finalServers.length === 0) throw new Error('Gyanigurus: all chains failed');

    finalServers.sort((a, b) => _priority(a.server) - _priority(b.server));

    return this._result(id, meta, finalServers, {
      source_url : url,
      link_count : finalServers.length,
    });
  }
}

// ── Chain dispatcher — tamilmv style ─────────────────────────────────────

async function _chainLink(link, jar) {
  switch (link.type) {
    case 'hubcloud':   return _chainHubcloud(link, jar);
    case 'multicloud': return _chainMulticloud(link, jar);
    case 'hubdrive':   return _chainHubdrive(link, jar);
    case 'drivehub':   return _chainDrivehub(link, jar);
    case 'gdflix':     return _chainGdflix(link, jar);
    case 'gofile':     return _chainGofile(link, jar);
    case 'pixeldrain': return _chainPixeldrain(link, jar);
    case 'streamtape': return _chainStreamtape(link, jar);
    case 'voe':        return _chainVoe(link, jar);
    default:
      return [{
        label   : link.label,
        url     : link.url,
        server  : link.type,
        bypassed: false,
        via     : 'gyanigurus-direct',
      }];
  }
}

// ── HubCloud ──────────────────────────────────────────────────────────────

async function _chainHubcloud(link, jar) {
  const plugin = _loadPlugin('hubcloud');
  if (!plugin) return [_raw(link)];
  try {
    const res = await plugin.bypass(link.url);
    return _tagServers(res, 'gyanigurus→hubcloud', link.label);
  } catch (e) {
    console.warn(`[gyanigurus→hubcloud] ${e.message}`);
    return [_raw(link)];
  }
}

// ── MultiCloud ────────────────────────────────────────────────────────────

async function _chainMulticloud(link, jar) {
  const plugin = _loadPlugin('multicloud');
  if (!plugin) return [_raw(link)];
  try {
    const res = await plugin.bypass(link.url);
    return _tagServers(res, 'gyanigurus→multicloud', link.label);
  } catch (e) {
    console.warn(`[gyanigurus→multicloud] ${e.message}`);
    return [_raw(link)];
  }
}

// ── HubDrive ──────────────────────────────────────────────────────────────

async function _chainHubdrive(link, jar) {
  const plugin = _loadPlugin('hubdrive');
  if (!plugin) return [_raw(link)];
  try {
    const res = await plugin.bypass(link.url);
    return _tagServers(res, 'gyanigurus→hubdrive', link.label);
  } catch (e) {
    console.warn(`[gyanigurus→hubdrive] ${e.message}`);
    return [_raw(link)];
  }
}

// ── DriveHub ──────────────────────────────────────────────────────────────

async function _chainDrivehub(link, jar) {
  const plugin = _loadPlugin('drivehub');
  if (!plugin) return [_raw(link)];
  try {
    const res = await plugin.bypass(link.url);
    return _tagServers(res, 'gyanigurus→drivehub', link.label);
  } catch (e) {
    console.warn(`[gyanigurus→drivehub] ${e.message}`);
    return [_raw(link)];
  }
}

// ── GDFlix ────────────────────────────────────────────────────────────────

async function _chainGdflix(link, jar) {
  const plugin = _loadPlugin('gdflix');
  if (!plugin) return [_raw(link)];
  try {
    const res = await plugin.bypass(link.url);
    return _tagServers(res, 'gyanigurus→gdflix', link.label);
  } catch (e) {
    console.warn(`[gyanigurus→gdflix] ${e.message}`);
    return [_raw(link)];
  }
}

// ── GoFile ────────────────────────────────────────────────────────────────

async function _chainGofile(link, jar) {
  const plugin = _loadPlugin('gofile');
  if (!plugin) return [_raw(link)];
  try {
    const res = await plugin.bypass(link.url);
    return _tagServers(res, 'gyanigurus→gofile', link.label);
  } catch (e) {
    console.warn(`[gyanigurus→gofile] ${e.message}`);
    return [_raw(link)];
  }
}

// ── PixelDrain ────────────────────────────────────────────────────────────

async function _chainPixeldrain(link, jar) {
  const plugin = _loadPlugin('pixeldrain');
  if (!plugin) return [_raw(link)];
  try {
    const res = await plugin.bypass(link.url);
    return _tagServers(res, 'gyanigurus→pixeldrain', link.label);
  } catch (e) {
    console.warn(`[gyanigurus→pixeldrain] ${e.message}`);
    return [_raw(link)];
  }
}

// ── StreamTape ────────────────────────────────────────────────────────────

async function _chainStreamtape(link, jar) {
  const plugin = _loadPlugin('streamtape');
  if (!plugin) return [_raw(link)];
  try {
    const res = await plugin.bypass(link.url);
    return _tagServers(res, 'gyanigurus→streamtape', link.label);
  } catch (e) {
    console.warn(`[gyanigurus→streamtape] ${e.message}`);
    return [_raw(link)];
  }
}

// ── VOE ───────────────────────────────────────────────────────────────────

async function _chainVoe(link, jar) {
  const plugin = _loadPlugin('voe');
  if (!plugin) return [_raw(link)];
  try {
    const res = await plugin.bypass(link.url);
    return _tagServers(res, 'gyanigurus→voe', link.label);
  } catch (e) {
    console.warn(`[gyanigurus→voe] ${e.message}`);
    return [_raw(link)];
  }
}

// ── Plugin loader — lazy require ──────────────────────────────────────────

const _pluginCache = {};
function _loadPlugin(id) {
  if (_pluginCache[id]) return _pluginCache[id];
  try {
    const p = require(`./${id}`);
    _pluginCache[id] = p;
    return p;
  } catch (e) {
    console.warn(`[gyanigurus] plugin ${id} load failed: ${e.message}`);
    return null;
  }
}

// ── Helpers ───────────────────────────────────────────────────────────────

function _tagServers(res, via, parentLabel) {
  if (!res || !res.servers || res.servers.length === 0) return [];
  return res.servers.map(s => ({
    ...s,
    label: `${parentLabel} → ${s.label || s.server}`,
    via,
  }));
}

function _raw(link) {
  return {
    label   : link.label,
    url     : link.url,
    server  : link.type,
    bypassed: false,
    via     : 'gyanigurus-raw',
  };
}

// ── Link extractor ────────────────────────────────────────────────────────

function _extractLinks(html) {
  const results = [], seen = new Set();

  const push = (rawUrl) => {
    let url;
    try { url = new URL(rawUrl.trim()).href; } catch { return; }
    if (!url.startsWith('http') || seen.has(url)) return;
    seen.add(url);
    const type = _guessType(url);
    results.push({ label: _labelFor(url), url, type });
  };

  let m;

  // hover_a class — both orders
  const re1 = /class=["'][^"']*hover_a[^"']*["'][^>]*href=["']([^"']+)["']/gi;
  while ((m = re1.exec(html)) !== null) push(m[1]);

  const re2 = /href=["']([^"']+)["'][^>]*class=["'][^"']*hover_a[^"']*["']/gi;
  while ((m = re2.exec(html)) !== null) push(m[1]);

  // content_for_display section — full scan
  const secMatch = html.match(/id=["']content_for_display["'][\s\S]{0,50000}?<\/section>/i);
  if (secMatch) {
    const hrefRe = /href=["'](https?:\/\/[^"']{10,})["']/gi;
    while ((m = hrefRe.exec(secMatch[0])) !== null) push(m[1]);
  }

  // brute force known domains
  const knownRe = /href=["'](https?:\/\/[^"']*(?:hubcloud\.(?:mov|lol|art|me)|hubdrive\.(?:blog|lol)|multicloudlinks\.com|drivehub\.(?:lol|art)|gdflix\.(?:vip|lol)|gofile\.io\/d|pixeldrain\.com|streamtape\.(?:com|net)|voe\.sx|send\.cm|send\.now|fastdl\.(?:rest|icu|top|lol)|mega\.nz|drive\.google\.com|mediafire\.com|buzzheavier\.com|fuckingfast\.net|1fichier\.com)[^"']*)["']/gi;
  while ((m = knownRe.exec(html)) !== null) push(m[1]);

  return results;
}

function _labelFor(url) {
  try {
    const h = new URL(url).hostname
      .replace(/^www\./, '').replace(/^new\d+\./, '').split('.')[0];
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
    direct:50,
  };
  return p[server] ?? 30;
}

module.exports = new Gyanigurus();
