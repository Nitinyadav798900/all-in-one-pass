'use strict';

const BaseSite   = require('../site-base');
const { rawGet, sleep, CookieJar } = require('../http');

/**
 * DesireMovies WordPress blog
 * URL: https://1desiremovies.blog/SLUG/
 * Flow: GET post → extract all gyanigurus.online/view/ID links
 *       → pass each to orchestrator.bypass() → aggregate results
 * Also extracts other known hosts directly (hubcloud, gdflix, etc.)
 */
class DesireMovies extends BaseSite {
  constructor() {
    super();
    this.name    = 'DesireMovies';
    this.id      = 'desiremovies';
    this.version = '1.0.0';
    this.domains = [
      '1desiremovies.blog', 'desiremovies.soy',
      'desiremovies.gratis', 'desiremovies.my',
    ];
  }

  extract(url) {
    const u    = new URL(url);
    const slug = u.pathname.replace(/^\/|\/$/g, '');
    if (!slug) throw new Error('DesireMovies: cannot extract slug');
    return { slug, host: u.hostname };
  }

  validate(html) {
    return {
      valid : html.includes('entry-content') || html.includes('post-'),
      reason: 'Missing DesireMovies post structure',
    };
  }

  async bypass(url) {
    const { slug, host } = this.extract(url);
    const jar = new CookieJar();

    const page = await rawGet(url, {
      jar,
      referer : `https://${host}/`,
      headers : {
        'Accept'                   : 'text/html,application/xhtml+xml,*/*;q=0.8',
        'Accept-Language'          : 'en-US,en;q=0.9',
        'Upgrade-Insecure-Requests': '1',
        'Sec-Fetch-Dest'           : 'document',
        'Sec-Fetch-Mode'           : 'navigate',
        'Sec-Fetch-Site'           : 'none',
        'Cache-Control'            : 'no-cache',
      },
      timeout: 20000,
    });

    if (page.status === 403) throw new Error('DesireMovies: 403 blocked');
    if (page.status >= 400) throw new Error(`DesireMovies: HTTP ${page.status}`);

    const html   = page.body || '';
    const meta   = _parseMeta(html, slug);
    const rawLinks = _extractRawLinks(html);

    console.log(`[desiremovies] found ${rawLinks.length} raw links`);
    rawLinks.forEach(l => console.log(`  → [${l.type}] ${l.url.slice(0, 80)}`));

    if (rawLinks.length === 0) throw new Error('DesireMovies: no download links found');

    // ── Chain each link ───────────────────────────────────────────────
    const finalServers = [];
    const seen         = new Set();
    const orchestrator = this._orchestrator; // set by registry after inject

    for (const link of rawLinks) {
      try {
        let results = [];

        if (link.type === 'gyanigurus' && orchestrator) {
          // Chain through gyanigurus plugin via orchestrator
          const gyRes = await orchestrator.bypass(link.url);
          if (gyRes && gyRes.servers && gyRes.servers.length > 0) {
            // Now bypass each server link found in gyanigurus
            for (const s of gyRes.servers) {
              if (seen.has(s.url)) continue;
              try {
                const known = ['hubcloud','hubdrive','multicloud','drivehub',
                               'gdflix','gofile','pixeldrain','streamtape','voe'];
                if (orchestrator && known.includes(s.server)) {
                  const deep = await orchestrator.bypass(s.url);
                  if (deep && deep.servers) {
                    for (const d of deep.servers) {
                      if (!seen.has(d.url)) {
                        seen.add(d.url);
                        finalServers.push({ ...d, via: `desiremovies→gyanigurus→${s.server}` });
                      }
                    }
                  } else {
                    seen.add(s.url);
                    finalServers.push({ ...s, via: 'desiremovies→gyanigurus' });
                  }
                } else {
                  seen.add(s.url);
                  finalServers.push({ ...s, via: 'desiremovies→gyanigurus' });
                }
              } catch (e) {
                console.warn(`[desiremovies] deep bypass failed ${s.url.slice(0,60)}: ${e.message}`);
                if (!seen.has(s.url)) {
                  seen.add(s.url);
                  finalServers.push({ ...s, via: 'desiremovies→gyanigurus-fallback' });
                }
              }
              await sleep(200);
            }
          }
        } else if (orchestrator) {
          // Direct known host — bypass via orchestrator
          const res = await orchestrator.bypass(link.url);
          if (res && res.servers) {
            for (const s of res.servers) {
              if (!seen.has(s.url)) {
                seen.add(s.url);
                finalServers.push({ ...s, via: `desiremovies→${link.type}` });
              }
            }
          }
        } else {
          if (!seen.has(link.url)) {
            seen.add(link.url);
            finalServers.push({
              label   : link.label,
              url     : link.url,
              server  : link.type,
              bypassed: false,
              via     : 'direct-fallback',
            });
          }
        }
      } catch (e) {
        console.warn(`[desiremovies] chain failed [${link.type}]: ${e.message}`);
        if (!seen.has(link.url)) {
          seen.add(link.url);
          finalServers.push({
            label   : link.label,
            url     : link.url,
            server  : link.type,
            bypassed: false,
            via     : 'direct-fallback',
          });
        }
      }
      await sleep(300);
    }

    if (finalServers.length === 0) throw new Error('DesireMovies: all chains failed');

    finalServers.sort((a, b) => _priority(a.server) - _priority(b.server));

    return this._result(slug, meta, finalServers, {
      source_url : url,
      link_count : finalServers.length,
    });
  }
}

// ── Extract all download links from post HTML ─────────────────────────────

function _extractRawLinks(html) {
  // Focus on entry-content only to avoid sidebar noise
  const contentMatch = html.match(/class=["'][^"']*entry-content[^"']*["'][^>]*>([\s\S]*?)<\/div>/i);
  const content      = contentMatch ? contentMatch[1] : html;

  const links = [], seen = new Set();
  const push  = (type, url, label) => {
    url = url.trim().replace(/["'\s]+$/, '');
    if (!url || !url.startsWith('http') || seen.has(url)) return;
    seen.add(url);
    links.push({ type, url, label });
  };

  let m;

  // gyanigurus.online/view/
  const gyRe = /href=["'](https?:\/\/gyanigurus\.online\/view\/[a-zA-Z0-9]+)[^"']*/gi;
  while ((m = gyRe.exec(content)) !== null) push('gyanigurus', m[1], 'Gyanigurus');

  // hubcloud
  const hcRe = /href=["'](https?:\/\/[^"']*hubcloud[^"']+)["']/gi;
  while ((m = hcRe.exec(content)) !== null) push('hubcloud', m[1], 'HubCloud');

  // hubdrive
  const hdRe = /href=["'](https?:\/\/[^"']*hubdrive[^"']+)["']/gi;
  while ((m = hdRe.exec(content)) !== null) push('hubdrive', m[1], 'HubDrive');

  // multicloud
  const mcRe = /href=["'](https?:\/\/[^"']*multicloud[^"']+)["']/gi;
  while ((m = mcRe.exec(content)) !== null) push('multicloud', m[1], 'MultiCloud');

  // drivehub
  const dhRe = /href=["'](https?:\/\/[^"']*drivehub[^"']+)["']/gi;
  while ((m = dhRe.exec(content)) !== null) push('drivehub', m[1], 'DriveHub');

  // gdflix
  const gfRe = /href=["'](https?:\/\/[^"']*gdflix[^"']+)["']/gi;
  while ((m = gfRe.exec(content)) !== null) push('gdflix', m[1], 'GDFlix');

  // gofile
  const goRe = /href=["'](https?:\/\/gofile\.io\/d\/[^"']+)["']/gi;
  while ((m = goRe.exec(content)) !== null) push('gofile', m[1], 'GoFile');

  // pixeldrain
  const pdRe = /href=["'](https?:\/\/pixeldrain[^"']+)["']/gi;
  while ((m = pdRe.exec(content)) !== null) push('pixeldrain', m[1], 'PixelDrain');

  // streamtape
  const stRe = /href=["'](https?:\/\/[^"']*streamtape[^"']+)["']/gi;
  while ((m = stRe.exec(content)) !== null) push('streamtape', m[1], 'StreamTape');

  return links;
}

// ── Helpers ───────────────────────────────────────────────────────────────

function _parseMeta(html, fallback) {
  const meta  = { filename: fallback };
  const title = html.match(/<h1[^>]*class=["'][^"']*entry-title[^"']*["'][^>]*>([^<]+)<\/h1>/i)
             || html.match(/<title[^>]*>([^<]+)<\/title>/i);
  if (title) meta.title = title[1].replace(/&amp;/g,'&').replace(/&#038;/g,'&').trim();
  const year = html.match(/Year[^:]*:\s*<[^>]*>\s*(\d{4})/i);
  if (year)  meta.year  = year[1];
  const lang = html.match(/Language[^:]*:\s*<[^>]*>([^<]+)<\/span>/i);
  if (lang)  meta.language = lang[1].trim();
  const imdb = html.match(/IMDb[^:]*:\s*<[^>]*>([\d.]+\/\d+)/i);
  if (imdb)  meta.imdb  = imdb[1];
  return meta;
}

function _priority(server) {
  const p = {
    hubcloud: 0, multicloud: 0, drivehub: 1,
    hubdrive: 1, gdflix: 2,
    gofile: 3, pixeldrain: 4,
    gdrive: 5, mega: 6,
    mediafire: 7, streamtape: 8,
  };
  return p[server] ?? 50;
}

module.exports = new DesireMovies();
