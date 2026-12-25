'use strict';

const BaseSite = require('../site-base');
const { rawGet, rawPost, CookieJar } = require('../http');

class MobileJSR extends BaseSite {
  constructor() {
    super();
    this.name    = 'MobileJSR';
    this.id      = 'mobilejsr';
    this.version = '3.2.0';
    this.domains = [
      'mobilejsr.best', 'mobilejsr.me', 'mobilejsr.com',
      'mobilejsr.in',  'mobilejsr.click', 'mobilejsr.fun',
      'mobilejsr.net', 'mobilejsr.org', 'mobilejsr.xyz'
    ];
  }

  extract(url) {
    const u = new URL(url);
    const m = u.pathname.match(/\/(?:view\/)?([a-zA-Z0-9_-]+)\/?$/);
    if (!m) throw new Error('MobileJSR: cannot extract post slug');
    return { slug: m[1], host: u.hostname };
  }

  validate(html) {
    return {
      valid: /Unlock Links|_csrf|view-links|hubcloud|hubdrive|filepress|gofile|1fichier|streamtape|voe\.sx|encoded|base64/i.test(html),
      reason: 'Missing MobileJSR structure',
    };
  }

  async bypass(url) {
    const { slug, host } = this.extract(url);
    const jar = new CookieJar();
    const ua  = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

    const tryUrls = [
      `https://${host}/view/${slug}`,
      `https://${host}/view/${slug}/`,
      `https://${host}/${slug}`,
      url,
    ];

    for (const ah of this.domains.filter(h => h !== host)) {
      tryUrls.push(
        `https://${ah}/view/${slug}`,
        `https://${ah}/view/${slug}/`
      );
    }

    let unlocked = null;
    let lastErr  = null;

    for (const tryUrl of tryUrls) {
      try {
        const tryHost = new URL(tryUrl).hostname;

        // 1) GET locked page (session + csrf)
        const getRes = await rawGet(tryUrl, {
          jar,
          headers: _headers(tryHost, ua, tryUrl),
          timeout: 20000,
        });

        if (!getRes || getRes.status >= 400 || !getRes.body || getRes.body.length < 300) {
          lastErr = new Error(`MobileJSR: GET ${getRes?.status || 'fail'} ${tryUrl}`);
          continue;
        }

        let html = getRes.body;

        if (/cf-browser-verification|challenge-platform|Just a moment|cf-chl|__cf_chl/i.test(html)) {
          throw new Error('MobileJSR: Cloudflare challenge — residential proxy needed');
        }

        // 2) unlock form present → force POST with csrf
        if (/Unlock Links|name=["']_csrf["']/i.test(html)) {
          const csrf = _csrf(html);
          if (!csrf) {
            lastErr = new Error('MobileJSR: unlock form but no _csrf');
            continue;
          }

          console.log(`[mobilejsr] unlocking ${tryUrl}`);

          const postRes = await rawPost(tryUrl, {
            jar,
            headers: {
              ..._headers(tryHost, ua, tryUrl),
              'Content-Type': 'application/x-www-form-urlencoded',
              'Origin'     : `https://${tryHost}`,
              'Referer'    : tryUrl,
            },
            body   : `_csrf=${encodeURIComponent(csrf)}`,
            timeout: 20000,
          });

          if (postRes && postRes.status === 200 && postRes.body && postRes.body.length > 400) {
            html = postRes.body;
            console.log(`[mobilejsr] unlocked, len=${html.length}`);
          } else {
            lastErr = new Error(`MobileJSR: unlock POST failed ${postRes?.status}`);
            // fall through and still try to parse whatever we have
          }
        }

        // 3) parse links from final html
        const servers = _scrape(html);
        if (servers && servers.length) {
          unlocked = { html, servers, tryUrl };
          break;
        }

        lastErr = new Error('MobileJSR: no download links found after unlock');
        console.error('[mobilejsr] no links, snippet:', html.slice(0, 1500));
      } catch (e) {
        lastErr = e;
        console.warn(`[mobilejsr] ${tryUrl}: ${e.message}`);
      }
    }

    if (!unlocked) throw lastErr || new Error('MobileJSR: all attempts failed');

    const meta  = _meta(unlocked.html, slug);
    const final = await _chainAll(unlocked.servers);
    final.sort((a, b) => _prio(a.server) - _prio(b.server));

    return this._result(slug, meta, final);
  }
}

// ── csrf ──────────────────────────────────────────────────────────────────
function _csrf(html) {
  const m = html.match(/name=["']_csrf["']\s+value=["']([^"']+)["']/i)
         || html.match(/value=["']([^"']+)["']\s+name=["']_csrf["']/i)
         || html.match(/_csrf["']\s*:\s*["']([^"']+)["']/i);
  return m ? m[1] : null;
}

// ── headers ───────────────────────────────────────────────────────────────
function _headers(host, ua, referer) {
  return {
    'User-Agent'               : ua,
    'Accept'                   : 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
    'Accept-Language'          : 'en-US,en;q=0.9',
    'Accept-Encoding'          : 'gzip, deflate, br',
    'Cache-Control'            : 'max-age=0',
    'Sec-Ch-Ua'                : '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"',
    'Sec-Ch-Ua-Mobile'         : '?0',
    'Sec-Ch-Ua-Platform'       : '"Windows"',
    'Sec-Fetch-Dest'           : 'document',
    'Sec-Fetch-Mode'           : 'navigate',
    'Sec-Fetch-Site'           : 'same-origin',
    'Sec-Fetch-User'           : '?1',
    'Upgrade-Insecure-Requests': '1',
    'Referer'                  : referer || `https://${host}/`,
    'Connection'               : 'keep-alive',
  };
}

// ── scrape every useful href ──────────────────────────────────────────────
function _scrape(html) {
  const links = [];
  const seen  = new Set();

  // primary: all <a href="http...">
  const re = /href=["'](https?:\/\/[^"'\s>]+)["']/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    const url = m[1].replace(/&amp;/g, '&').trim();
    if (seen.has(url)) continue;
    const server = _server(url);
    if (!server) continue;
    seen.add(url);
    links.push({ label: _label(server), url, server });
  }

  // fallback: any bare host URL in the body
  if (!links.length) {
    const re2 = /https?:\/\/(?:hubcloud|hubdrive|filepress|gofile|1fichier|streamtape|voe\.sx|vikingfile|megaup|multiup|uploadflix|frdl|fastdl|mcloud|gdflix|pixeldrain|mediafire|buzzheavier)[^\s"'<>]+/gi;
    while ((m = re2.exec(html)) !== null) {
      const url = m[0].replace(/[),.;]+$/, '');
      if (seen.has(url)) continue;
      const server = _server(url);
      if (!server) continue;
      seen.add(url);
      links.push({ label: _label(server), url, server });
    }
  }

  // base64 last resort
  if (!links.length) {
    const b64 = html.match(/(?:encoded|atob)\s*[:=(]\s*["']([A-Za-z0-9+/=]{40,})["']/i);
    if (b64) {
      try {
        const decoded = Buffer.from(b64[1], 'base64').toString('utf8');
        return _scrape(decoded);
      } catch (_) {}
    }
  }

  return links;
}

function _server(url) {
  const u = url.toLowerCase();
  if (/hubcloud\./.test(u))      return 'hubcloud';
  if (/hubdrive\./.test(u))      return 'hubdrive';
  if (/filepress\./.test(u))     return 'filepress';
  if (/gofile\.io/.test(u))      return 'gofile';
  if (/1fichier\.com/.test(u))   return '1fichier';
  if (/streamtape\./.test(u))    return 'streamtape';
  if (/voe\.sx/.test(u))         return 'voe';
  if (/vikingfile\.com/.test(u)) return 'vikingfile';
  if (/megaup\.net/.test(u))     return 'megaup';
  if (/multiup\.io/.test(u))     return 'multiup';
  if (/uploadflix\./.test(u))    return 'uploadflix';
  if (/frdl\.io/.test(u))        return 'frdl';
  if (/fastdl\./.test(u))        return 'fastdl';
  if (/mcloud\./.test(u))        return 'mcloud';
  if (/gdflix/.test(u))          return 'gdflix';
  if (/pixeldrain/.test(u))      return 'pixeldrain';
  if (/mediafire/.test(u))       return 'mediafire';
  if (/buzzheavier/.test(u))     return 'buzzheavier';
  if (/drive\.google/.test(u))   return 'gdrive';
  if (/mega\.nz/.test(u))        return 'mega';
  if (/\.r2\.(dev|cloudflarestorage)/.test(u)) return 'r2';
  return null;
}

function _label(s) {
  const map = {
    hubcloud: 'HubCloud', hubdrive: 'HubDrive', filepress: 'FilePress',
    gofile: 'GoFile [Instant]', '1fichier': '1Fichier [Direct]',
    streamtape: 'StreamTape', voe: 'VOE', vikingfile: 'VikingFile [Fast]',
    megaup: 'MegaUp', multiup: 'MultiUp', uploadflix: 'UploadFlix',
    frdl: 'FRDL', fastdl: 'G-Direct [Instant]', mcloud: 'M-Cloud',
    gdflix: 'GDFlix', pixeldrain: 'PixelDrain', mediafire: 'MediaFire',
    buzzheavier: 'BuzzHeavier', gdrive: 'Google Drive', mega: 'Mega', r2: 'R2 Direct',
  };
  return map[s] || s;
}

function _meta(html, fallback) {
  const meta = { filename: fallback };
  const t = html.match(/<h1[^>]*>([^<]{5,200})<\/h1>/i)
         || html.match(/<title[^>]*>([^<]{5,200})<\/title>/i);
  if (t) meta.title = t[1].trim().replace(/\s*[-|].*$/, '').trim();
  return meta;
}

function _prio(s) {
  const p = {
    r2: 0, fastdl: 1, pixeldrain: 2, gofile: 3, gdflix: 4,
    hubcloud: 5, hubdrive: 6, filepress: 7, mcloud: 8,
    '1fichier': 9, uploadflix: 10, frdl: 11, megaup: 12,
    multiup: 13, streamtape: 14, voe: 15, vikingfile: 16,
    mediafire: 17, buzzheavier: 18, gdrive: 19, mega: 20,
  };
  return p[s] ?? 40;
}

// ── optional plugin chain ─────────────────────────────────────────────────
async function _chainAll(servers) {
  const CHAIN = new Set([
    'hubcloud', 'hubdrive', 'gdflix', 'gofile',
    'pixeldrain', 'streamtape', 'voe', 'fastdl', 'mcloud'
  ]);
  const out  = [];
  const seen = new Set();

  for (const link of servers) {
    if (!CHAIN.has(link.server)) {
      if (!seen.has(link.url)) {
        seen.add(link.url);
        out.push({ ...link, bypassed: false, via: 'mobilejsr-direct' });
      }
      continue;
    }

    try {
      const plugin = _plugin(link.server);
      if (!plugin) {
        if (!seen.has(link.url)) {
          seen.add(link.url);
          out.push({ ...link, bypassed: false, via: 'mobilejsr-noplugin' });
        }
        continue;
      }

      const res = await plugin.bypass(link.url);
      if (res?.servers?.length) {
        for (const s of res.servers) {
          if (!s.url || seen.has(s.url)) continue;
          seen.add(s.url);
          out.push({
            ...s,
            label: `${link.label} → ${s.label || s.server}`,
            via  : `mobilejsr→${link.server}`,
          });
        }
      } else {
        if (!seen.has(link.url)) {
          seen.add(link.url);
          out.push({ ...link, bypassed: false, via: 'mobilejsr-chain-empty' });
        }
      }
    } catch (e) {
      console.warn(`[mobilejsr→${link.server}] ${e.message}`);
      if (!seen.has(link.url)) {
        seen.add(link.url);
        out.push({ ...link, bypassed: false, via: 'mobilejsr-chain-failed' });
      }
    }
  }
  return out.length ? out : servers;
}

const _cache = {};
function _plugin(id) {
  if (_cache[id] !== undefined) return _cache[id];
  try {
    _cache[id] = require(`./${id}`);
    return _cache[id];
  } catch (e) {
    console.warn(`[mobilejsr] plugin ${id}: ${e.message}`);
    _cache[id] = null;
    return null;
  }
}

module.exports = new MobileJSR();
