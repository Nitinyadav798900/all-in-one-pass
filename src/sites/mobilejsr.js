'use strict';

const BaseSite = require('../site-base');
const { rawGet, rawPost, CookieJar } = require('../http');

class MobileJSR extends BaseSite {
  constructor() {
    super();
    this.name    = 'MobileJSR';
    this.id      = 'mobilejsr';
    this.version = '3.3.0';
    this.domains = [
      'mobilejsr.me', 'mobilejsr.best', 'mobilejsr.com',
      'mobilejsr.in', 'mobilejsr.click', 'mobilejsr.fun',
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

    // smart order: original host first, then rest (no spam)
    const orderedHosts = [host, ...this.domains.filter(h => h !== host)];

    const tryUrls = [];
    for (const h of orderedHosts) {
      tryUrls.push(
        `https://${h}/view/${slug}`,
        `https://${h}/view/${slug}/`
      );
    }
    // last fallback
    tryUrls.push(url);

    let unlocked = null;
    let lastErr  = null;
    let hit429   = false;

    for (const tryUrl of tryUrls) {
      // if we already got rate-limited hard, skip remaining mirrors
      if (hit429 && tryUrls.indexOf(tryUrl) > 3) {
        console.warn('[mobilejsr] skipping remaining mirrors after 429');
        break;
      }

      try {
        const tryHost = new URL(tryUrl).hostname;

        // 1) GET with retry on 429
        let getRes = null;
        for (let attempt = 0; attempt < 3; attempt++) {
          getRes = await rawGet(tryUrl, {
            jar,
            headers: _headers(tryHost, ua, tryUrl),
            timeout: 22000,
          });

          if (getRes && getRes.status === 429) {
            hit429 = true;
            const wait = 1800 + attempt * 2200; // 1.8s → 4s → 6.2s
            console.warn(`[mobilejsr] 429 on ${tryUrl} — waiting ${wait}ms (try ${attempt + 1}/3)`);
            await _sleep(wait);
            continue;
          }
          break;
        }

        if (!getRes || getRes.status >= 400 || !getRes.body || getRes.body.length < 300) {
          lastErr = new Error(`MobileJSR: GET ${getRes?.status || 'fail'} ${tryUrl}`);
          if (getRes?.status === 429) hit429 = true;
          continue;
        }

        let html = getRes.body;

        if (/cf-browser-verification|challenge-platform|Just a moment|cf-chl|__cf_chl/i.test(html)) {
          throw new Error('MobileJSR: Cloudflare challenge — residential proxy needed');
        }

        // 2) unlock form present → POST with csrf
        if (/Unlock Links|name=["']_csrf["']/i.test(html)) {
          const csrf = _csrf(html);
          if (!csrf) {
            lastErr = new Error('MobileJSR: unlock form but no _csrf');
            continue;
          }

          console.log(`[mobilejsr] unlocking ${tryUrl}`);

          // small pause before POST (looks less bot-like)
          await _sleep(600 + Math.random() * 400);

          const postRes = await rawPost(tryUrl, {
            jar,
            headers: {
              ..._headers(tryHost, ua, tryUrl),
              'Content-Type': 'application/x-www-form-urlencoded',
              'Origin'     : `https://${tryHost}`,
              'Referer'    : tryUrl,
            },
            body   : `_csrf=${encodeURIComponent(csrf)}`,
            timeout: 22000,
          });

          if (postRes && postRes.status === 429) {
            hit429 = true;
            console.warn('[mobilejsr] 429 on unlock POST — backing off');
            await _sleep(3500);
            lastErr = new Error(`MobileJSR: unlock POST 429 ${tryUrl}`);
            continue;
          }

          if (postRes && postRes.status === 200 && postRes.body && postRes.body.length > 400) {
            html = postRes.body;
            console.log(`[mobilejsr] unlocked, len=${html.length}`);
          } else {
            lastErr = new Error(`MobileJSR: unlock POST failed ${postRes?.status}`);
            // still try to scrape whatever we have
          }
        }

        // 3) parse links
        const servers = _scrape(html);
        if (servers && servers.length) {
          unlocked = { html, servers, tryUrl };
          break;
        }

        lastErr = new Error('MobileJSR: no download links found after unlock');
        console.error('[mobilejsr] no links, snippet:', html.slice(0, 1200));
      } catch (e) {
        lastErr = e;
        console.warn(`[mobilejsr] ${tryUrl}: ${e.message}`);
        if (/429|rate limit/i.test(e.message)) hit429 = true;
      }
    }

    if (!unlocked) {
      if (hit429) {
        throw new Error('MobileJSR: rate limited (429). Wait 30-60s or use different IP / residential proxy.');
      }
      throw lastErr || new Error('MobileJSR: all attempts failed');
    }

    const meta  = _meta(unlocked.html, slug);
    const final = await _chainAll(unlocked.servers);
    final.sort((a, b) => _prio(a.server) - _prio(b.server));

    return this._result(slug, meta, final);
  }
}

// ── helpers ───────────────────────────────────────────────────────────────
function _sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

function _csrf(html) {
  const m = html.match(/name=["']_csrf["']\s+value=["']([^"']+)["']/i)
         || html.match(/value=["']([^"']+)["']\s+name=["']_csrf["']/i)
         || html.match(/_csrf["']\s*:\s*["']([^"']+)["']/i);
  return m ? m[1] : null;
}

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

function _scrape(html) {
  const links = [];
  const seen  = new Set();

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
