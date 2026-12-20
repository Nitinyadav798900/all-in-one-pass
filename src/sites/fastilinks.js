'use strict';

const BaseSite = require('../site-base');
const { rawGet, rawPost, sleep, CookieJar } = require('../http');

/**
 * Fastilinks / LinksMore style protector
 * Domains: fastilinks.beauty, fastilinks.fun, fastilinks.*, linksmore.*
 *
 * Flow:
 *   GET /view/ID  → CSRF form
 *   POST unlock   → unlocked links (MediaFire, HubCloud, photolinx, …)
 *   Chain each link through existing plugins (mediafire → direct CDN)
 */
class FastiLinks extends BaseSite {
  constructor() {
    super();
    this.name    = 'FastiLinks';
    this.id      = 'fastilinks';
    this.version = '1.2.0';
    this.domains = [
      'fastilinks.beauty', 'fastilinks.fun', 'fastilinks.top',
      'fastilinks.net', 'fastilinks.com', 'fastilinks.org',
      'linksmore.com', 'linksmore.net',
    ];
  }

  extract(url) {
    const u = new URL(url);
    const m = u.pathname.match(/\/view\/([a-zA-Z0-9_-]+)/);
    if (m) return { id: m[1], host: u.hostname };
    throw new Error('FastiLinks: cannot extract view ID');
  }

  validate(html) {
    return {
      valid : html.includes('Unlock Links') || html.includes('Unlocked') ||
              html.includes('fastilinks') || html.includes('_csrf_token'),
      reason: 'Missing FastiLinks page structure',
    };
  }

  async bypass(url) {
    const { id, host } = this.extract(url);
    const origin = `https://${host}`;
    const jar    = new CookieJar();

    // ── Stage 1: GET page (cookies + CSRF) ────────────────────────────
    const page = await rawGet(url, {
      jar,
      referer : origin + '/',
      headers : {
        'Accept'                   : 'text/html,application/xhtml+xml,*/*;q=0.8',
        'Accept-Language'          : 'en-US,en;q=0.9',
        'Upgrade-Insecure-Requests': '1',
        'Sec-Fetch-Dest'           : 'document',
        'Sec-Fetch-Mode'           : 'navigate',
        'Sec-Fetch-Site'           : 'none',
      },
      timeout: 15000,
    });

    if (page.status === 403) throw new Error('FastiLinks: 403 blocked');
    if (page.status >= 400) throw new Error(`FastiLinks: HTTP ${page.status}`);

    let html = page.body || '';

    // ── Stage 2: Unlock if needed ─────────────────────────────────────
    if (!_isUnlocked(html)) {
      const csrf = _extractCsrf(html);

      await sleep(600);

      const body = csrf
        ? new URLSearchParams({ [csrf.name]: csrf.value }).toString()
        : '';

      const r2 = await rawPost(url, body, {
        jar,
        referer : url,
        headers : {
          'Content-Type'             : 'application/x-www-form-urlencoded',
          'Accept'                   : 'text/html,application/xhtml+xml,*/*;q=0.8',
          'Origin'                   : origin,
          'Upgrade-Insecure-Requests': '1',
          'Sec-Fetch-Dest'           : 'document',
          'Sec-Fetch-Mode'           : 'navigate',
          'Sec-Fetch-Site'           : 'same-origin',
        },
        timeout: 15000,
      });

      html = r2.body || '';
    }

    // ── Stage 3: Extract unlocked links ───────────────────────────────
    const rawLinks = _extractLinks(html);

    console.log(`[fastilinks] id=${id} found ${rawLinks.length} links`);
    rawLinks.forEach(l => console.log(`  → [${l.type}] ${l.url}`));

    if (rawLinks.length === 0) {
      console.error('[fastilinks] html snippet:', html.slice(0, 2000));
      throw new Error('FastiLinks: no unlocked links found');
    }

    const meta = _parseMeta(html, id);

    // ── Stage 4: Chain each link (mediafire → direct, etc.) ───────────
    const finalServers = [];
    const seen         = new Set();

    for (const link of rawLinks) {
      try {
        const chained = await _chainLink(link);
        for (const s of chained) {
          if (!s.url || seen.has(s.url)) continue;
          seen.add(s.url);
          finalServers.push(s);
        }
      } catch (e) {
        console.warn(`[fastilinks] chain [${link.type}] ${link.url.slice(0, 70)}: ${e.message}`);
        if (!seen.has(link.url)) {
          seen.add(link.url);
          finalServers.push({
            label   : link.label,
            url     : link.url,
            server  : link.type,
            bypassed: false,
            via     : 'fastilinks-fallback',
          });
        }
      }
      await sleep(300);
    }

    if (finalServers.length === 0) throw new Error('FastiLinks: all chains failed');

    finalServers.sort((a, b) => _priority(a.server) - _priority(b.server));

    return this._result(id, meta, finalServers, {
      source_url : url,
      link_count : finalServers.length,
    });
  }
}

// ── Chain dispatcher ──────────────────────────────────────────────────────

async function _chainLink(link) {
  // ★ mediafire ab chainable hai
  const CHAINABLE = new Set([
    'mediafire',
    'hubcloud', 'hubdrive', 'multicloud', 'drivehub',
    'gdflix',   'gofile',   'pixeldrain', 'streamtape',
    'voe',      'fastdl',   'sendnow',
  ]);

  if (!CHAINABLE.has(link.type)) {
    return [{
      label   : link.label,
      url     : link.url,
      server  : link.type,
      bypassed: false,
      via     : 'fastilinks-direct',
    }];
  }

  const plugin = _loadPlugin(link.type);
  if (!plugin) {
    return [{
      label   : link.label,
      url     : link.url,
      server  : link.type,
      bypassed: false,
      via     : 'fastilinks-noplugin',
    }];
  }

  try {
    const res = await plugin.bypass(link.url);
    if (res && res.servers && res.servers.length > 0) {
      return res.servers.map(s => ({
        ...s,
        label: `${link.label} → ${s.label || s.server}`,
        via  : `fastilinks→${link.type}`,
      }));
    }
  } catch (e) {
    console.warn(`[fastilinks→${link.type}] ${e.message}`);
  }

  return [{
    label   : link.label,
    url     : link.url,
    server  : link.type,
    bypassed: false,
    via     : 'fastilinks-chain-failed',
  }];
}

// ── Link extractor ────────────────────────────────────────────────────────

function _extractLinks(html) {
  const results = [];
  const seen    = new Set();

  const push = (rawUrl) => {
    let url;
    try { url = new URL(rawUrl.trim()).href; } catch { return; }
    if (!url.startsWith('http') || seen.has(url)) return;
    // skip noise / self
    if (/fastilinks|linksmore|google\.com\/recaptcha|googleapis|cloudflareinsights|t\.me\//i.test(url)) return;
    seen.add(url);
    const type = _guessType(url);
    results.push({ label: _labelFor(url), url, type });
  };

  let m;

  // All external hrefs after unlock
  const hrefRe = /href=["'](https?:\/\/[^"']{12,})["']/gi;
  while ((m = hrefRe.exec(html)) !== null) push(m[1]);

  // Bare URLs in text (sometimes no <a>)
  const bareRe = /(https?:\/\/(?:www\.)?(?:mediafire\.com|hubcloud\.[a-z]+|gofile\.io|pixeldrain\.[a-z]+|drive\.google\.com|mega\.nz)\/[^\s"'<>]+)/gi;
  while ((m = bareRe.exec(html)) !== null) push(m[1]);

  return results;
}

// ── CSRF ──────────────────────────────────────────────────────────────────

function _isUnlocked(html) {
  return /Links Unlocked|Unlocked Links|Your unlocked links/i.test(html) ||
         (/mediafire\.com|hubcloud\.|gofile\.io|pixeldrain/i.test(html) && !/Unlock Links/i.test(html));
}

function _extractCsrf(html) {
  // <input type="hidden" name="_csrf_token_XXXX" value="...">
  const m1 = html.match(/<input[^>]+name=["'](_csrf_token_[^"']+)["'][^>]+value=["']([^"']+)["']/i)
          || html.match(/<input[^>]+value=["']([^"']+)["'][^>]+name=["'](_csrf_token_[^"']+)["']/i);
  if (m1) {
    const nameFirst = m1[1].startsWith('_csrf');
    return {
      name : nameFirst ? m1[1] : m1[2],
      value: nameFirst ? m1[2] : m1[1],
    };
  }

  const m2 = html.match(/name=["']_token["'][^>]+value=["']([^"']+)["']/i);
  if (m2) return { name: '_token', value: m2[1] };

  return null;
}

// ── Plugin loader ─────────────────────────────────────────────────────────

const _pluginCache = {};
function _loadPlugin(id) {
  if (_pluginCache[id]) return _pluginCache[id];
  try {
    _pluginCache[id] = require(`./${id}`);
    return _pluginCache[id];
  } catch (e) {
    console.warn(`[fastilinks] plugin ${id} not found: ${e.message}`);
    return null;
  }
}

// ── Helpers ───────────────────────────────────────────────────────────────

function _parseMeta(html, fallback) {
  const meta = { filename: fallback };
  const title = html.match(/<title[^>]*>([^<]+)<\/title>/i);
  if (title) {
    meta.title = title[1]
      .replace(/View Links.*$/i, '')
      .replace(/Fastilinks.*$/i, '')
      .trim();
  }
  return meta;
}

function _labelFor(url) {
  try {
    const h = new URL(url).hostname
      .replace(/^www\./, '').replace(/^new\d+\./, '')
      .split('.')[0];
    return h.charAt(0).toUpperCase() + h.slice(1);
  } catch { return 'Direct'; }
}

function _guessType(url) {
  const u = url.toLowerCase();
  if (u.includes('mediafire'))                          return 'mediafire';
  if (u.includes('hubcloud'))                           return 'hubcloud';
  if (u.includes('hubdrive'))                           return 'hubdrive';
  if (u.includes('multicloudlinks') || u.includes('multicloud')) return 'multicloud';
  if (u.includes('drivehub'))                           return 'drivehub';
  if (u.includes('gdflix'))                             return 'gdflix';
  if (u.includes('gofile'))                             return 'gofile';
  if (u.includes('pixeldrain'))                         return 'pixeldrain';
  if (u.includes('streamtape'))                         return 'streamtape';
  if (u.includes('voe'))                                return 'voe';
  if (u.includes('mega.nz'))                            return 'mega';
  if (u.includes('drive.google'))                       return 'gdrive';
  if (u.includes('fastdl'))                             return 'fastdl';
  if (u.includes('send.cm') || u.includes('send.now'))  return 'sendnow';
  if (u.includes('photolinx'))                          return 'photolinx';
  return 'direct';
}

function _priority(server) {
  const p = {
    mediafire: 0,          // ★ direct CDN pehle
    r2: 1, workers: 1,
    hubcloud: 2, multicloud: 2,
    drivehub: 3, hubdrive: 3,
    gdflix: 4, gofile: 5,
    pixeldrain: 6, gdrive: 7,
    mega: 8, streamtape: 9,
    voe: 10, photolinx: 15,
    direct: 50,
  };
  return p[server] ?? 30;
}

module.exports = new FastiLinks();
