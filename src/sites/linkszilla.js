'use strict';

const BaseSite = require('../site-base');
const { rawGet, rawPost, sleep, CookieJar } = require('../http');

/**
 * LinksZilla link protector
 * Domains: linkszilla.top, secure.linkszilla.top, linkszilla.com
 *
 * Flow:
 *   GET /view/ID → check if already unlocked (view_tab div)
 *   If locked → extract _token → POST → view_tab links
 *   Chain each link through existing plugins
 */
class LinksZilla extends BaseSite {
  constructor() {
    super();
    this.name    = 'LinksZilla';
    this.id      = 'linkszilla';
    this.version = '1.0.0';
    this.domains = [
      'linkszilla.top', 'secure.linkszilla.top',
      'linkszilla.com', 'linkszilla.net',
    ];
  }

  extract(url) {
    const u = new URL(url);
    const m = u.pathname.match(/\/view\/([a-zA-Z0-9_-]+)/);
    if (m) return { id: m[1], host: u.hostname };
    throw new Error('LinksZilla: cannot extract view ID');
  }

  validate(html) {
    return {
      valid : html.includes('view_tab') || html.includes('Unlocked Links') ||
              html.includes('linksZilla') || html.includes('LinksZilla'),
      reason: 'Missing LinksZilla page structure',
    };
  }

  async bypass(url) {
    const { id, host } = this.extract(url);
    const origin = `https://${host}`;
    const jar    = new CookieJar();

    // ── Stage 1: GET page ─────────────────────────────────────────────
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

    if (page.status === 403) throw new Error('LinksZilla: 403 blocked');
    if (page.status >= 400) throw new Error(`LinksZilla: HTTP ${page.status}`);

    let html = page.body || '';

    // ── Stage 2: Check if already unlocked ───────────────────────────
    if (!_isUnlocked(html)) {
      // extract CSRF token
      const csrf = _extractCsrf(html);

      if (csrf) {
        console.log(`[linkszilla] csrf: ${csrf.name}=${csrf.value.slice(0, 10)}...`);
        await sleep(800);

        const r2 = await rawPost(url, new URLSearchParams({
          [csrf.name]: csrf.value,
        }).toString(), {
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

      // some linkszilla pages need X-Requested-With AJAX call
      if (!_isUnlocked(html)) {
        const ajaxToken = _extractAjaxToken(page.body || '');
        if (ajaxToken) {
          const ajaxUrl = `${origin}/view/${id}/unlock`;
          console.log('[linkszilla] trying AJAX unlock:', ajaxUrl);

          const r3 = await rawPost(ajaxUrl, JSON.stringify({ token: ajaxToken }), {
            jar,
            referer : url,
            headers : {
              'Content-Type'    : 'application/json',
              'Accept'          : 'application/json',
              'X-Requested-With': 'XMLHttpRequest',
              'Origin'          : origin,
            },
            timeout: 15000,
          });

          try {
            const json = JSON.parse(r3.body || '');
            if (json.html) html = json.html;
            else if (json.links) html = json.links.map(l => `<a href="${l}">${l}</a>`).join('');
            else if (json.url)   html = `<a href="${json.url}">${json.url}</a>`;
          } catch (_) {
            if (r3.body && r3.body.includes('http')) html = r3.body;
          }
        }
      }
    }

    // ── Stage 3: Extract links from view_tab ─────────────────────────
    const rawLinks = _extractLinks(html);

    console.log(`[linkszilla] id=${id} found ${rawLinks.length} links`);
    rawLinks.forEach(l => console.log(`  → [${l.type}] ${l.url}`));

    if (rawLinks.length === 0) {
      console.error('[linkszilla] html snippet:', html.slice(0, 2000));
      throw new Error('LinksZilla: no links found in view_tab');
    }

    const meta = _parseMeta(html, id);

    // ── Stage 4: Chain each link ──────────────────────────────────────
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
        console.warn(`[linkszilla] chain [${link.type}] ${link.url.slice(0,60)}: ${e.message}`);
        if (!seen.has(link.url)) {
          seen.add(link.url);
          finalServers.push({
            label   : link.label,
            url     : link.url,
            server  : link.type,
            bypassed: false,
            via     : 'linkszilla-fallback',
          });
        }
      }
      await sleep(250);
    }

    if (finalServers.length === 0) throw new Error('LinksZilla: all chains failed');

    finalServers.sort((a, b) => _priority(a.server) - _priority(b.server));

    return this._result(id, meta, finalServers, {
      source_url : url,
      link_count : finalServers.length,
    });
  }
}

// ── Chain dispatcher ──────────────────────────────────────────────────────

async function _chainLink(link) {
  const CHAINABLE = new Set([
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
      via     : 'linkszilla-direct',
    }];
  }

  const plugin = _loadPlugin(link.type);
  if (!plugin) {
    return [{
      label   : link.label,
      url     : link.url,
      server  : link.type,
      bypassed: false,
      via     : 'linkszilla-noplugin',
    }];
  }

  try {
    const res = await plugin.bypass(link.url);
    if (res && res.servers && res.servers.length > 0) {
      return res.servers.map(s => ({
        ...s,
        label: `${link.label} → ${s.label || s.server}`,
        via  : `linkszilla→${link.type}`,
      }));
    }
  } catch (e) {
    console.warn(`[linkszilla→${link.type}] ${e.message}`);
  }

  return [{
    label   : link.label,
    url     : link.url,
    server  : link.type,
    bypassed: false,
    via     : 'linkszilla-chain-failed',
  }];
}

// ── Link extractor ────────────────────────────────────────────────────────

function _extractLinks(html) {
  const results = [], seen = new Set();

  const push = (rawUrl) => {
    let url;
    try { url = new URL(rawUrl.trim()).href; } catch { return; }
    if (!url.startsWith('http') || seen.has(url)) return;
    // skip self-referential and nav links
    if (url.includes('linkszilla') || url.includes('google.com/recaptcha') ||
        url.includes('googleapis.com') || url.includes('cloudflareinsights')) return;
    seen.add(url);
    const type = _guessType(url);
    results.push({ label: _labelFor(url), url, type });
  };

  let m;

  // Primary: view_tab div — most reliable
  const tabMatch = html.match(/class=["'][^"']*view_tab[^"']*["'][^>]*>([\s\S]*?)<\/div>/i);
  if (tabMatch) {
    const hrefRe = /href=["'](https?:\/\/[^"']{10,})["']/gi;
    while ((m = hrefRe.exec(tabMatch[1])) !== null) push(m[1]);
  }

  // Fallback: Unlocked Links section
  const unlockedMatch = html.match(/Unlocked Links[\s\S]{0,500}?(<div[\s\S]*?<\/div>)/i);
  if (unlockedMatch) {
    const hrefRe2 = /href=["'](https?:\/\/[^"']{10,})["']/gi;
    while ((m = hrefRe2.exec(unlockedMatch[1])) !== null) push(m[1]);
  }

  // Last resort: all external links in body
  if (results.length === 0) {
    const bodyMatch = html.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
    if (bodyMatch) {
      const hrefRe3 = /href=["'](https?:\/\/[^"']{10,})["']/gi;
      while ((m = hrefRe3.exec(bodyMatch[1])) !== null) push(m[1]);
    }
  }

  return results;
}

// ── CSRF / token extractors ───────────────────────────────────────────────

function _isUnlocked(html) {
  return html.includes('Unlocked Links') ||
         (html.includes('view_tab') && html.includes('href='));
}

function _extractCsrf(html) {
  // <input type="hidden" name="_token" value="...">
  const m1 = html.match(/<input[^>]+name=["']_token["'][^>]+value=["']([^"']+)["']/i)
          || html.match(/<input[^>]+value=["']([^"']+)["'][^>]+name=["']_token["']/i);
  if (m1) return { name: '_token', value: m1[1] };

  // meta csrf-token
  const m2 = html.match(/<meta[^>]+name=["']csrf-token["'][^>]+content=["']([^"']+)["']/i);
  if (m2) return { name: '_token', value: m2[1] };

  // generic _csrf_token_XXXX pattern
  const m3 = html.match(/<input[^>]+name=["'](_csrf_token_[^"']+)["'][^>]+value=["']([^"']+)["']/i)
          || html.match(/<input[^>]+value=["']([^"']+)["'][^>]+name=["'](_csrf_token_[^"']+)["']/i);
  if (m3) {
    const isNameFirst = m3[1].startsWith('_csrf');
    return {
      name : isNameFirst ? m3[1] : m3[2],
      value: isNameFirst ? m3[2] : m3[1],
    };
  }

  return null;
}

function _extractAjaxToken(html) {
  // window.token = "..." or data-token="..."
  const m1 = html.match(/(?:window\.token|csrf_token|app_token)\s*=\s*["']([^"']{20,})["']/i);
  if (m1) return m1[1];

  const m2 = html.match(/data-token=["']([^"']{20,})["']/i);
  if (m2) return m2[1];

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
    console.warn(`[linkszilla] plugin ${id} not found: ${e.message}`);
    return null;
  }
}

// ── Helpers ───────────────────────────────────────────────────────────────

function _parseMeta(html, fallback) {
  const meta  = { filename: fallback };
  const title = html.match(/<title[^>]*>([^<]+)<\/title>/i);
  if (title) meta.title = title[1].replace(/LinksZilla.*$/i, '').trim().replace(/[-|]\s*$/, '').trim();
  return meta;
}

function _labelFor(url) {
  try {
    const h = new URL(url).hostname
      .replace(/^www\./, '').replace(/^new\d+\./, '').replace(/^secure\./, '')
      .replace(/^dl\./, '').split('.')[0];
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
  if (u.includes('gdflix') ||
      u.includes('new') && u.includes('gdflix'))        return 'gdflix';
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
  if (u.includes('vikingfile'))                         return 'vikingfile';
  if (u.includes('megaup'))                             return 'megaup';
  if (u.includes('multiup'))                            return 'multiup';
  if (u.includes('watch-online') ||
      u.includes('direct-cloud') ||
      u.includes('uploadflix') ||
      u.includes('hexload') ||
      u.includes('clicknupload'))                       return 'direct';
  return 'direct';
}

function _priority(server) {
  const p = {
    r2: 0, cdn: 0,
    hubcloud: 1, multicloud: 1,
    drivehub: 2, hubdrive: 2,
    gdflix: 3,   gofile: 4,
    pixeldrain: 5, gdrive: 6,
    mega: 7,     mediafire: 8,
    streamtape: 9, voe: 10,
    '1fichier': 11, megaup: 12,
    vikingfile: 13, multiup: 14,
    direct: 50,
  };
  return p[server] ?? 30;
}

module.exports = new LinksZilla();
