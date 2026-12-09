'use strict';

const BaseSite = require('../site-base');
const { rawGet, sleep, CookieJar } = require('../http');

class DesireMovies extends BaseSite {
  constructor() {
    super();
    this.name    = 'DesireMovies';
    this.id      = 'desiremovies';
    this.version = '2.0.0';
    this.domains = [
      '1desiremovies.blog', 'desiremovies.soy', '1desiremovies.biz',
      'desiremovies.gratis', 'desiremovies.my',
    ];
  }

  extract(url) {
    const u    = new URL(url);
    const slug = u.pathname.replace(/^\/|\/$/g, '') || 'post';
    return { slug, host: u.hostname };
  }

  validate(html) {
    return {
      valid : html.includes('gyanigurus') || html.includes('hubcloud') ||
              html.includes('entry-content'),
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
        'Pragma'                   : 'no-cache',
      },
      timeout: 25000,
    });

    if (page.status === 403) throw new Error('DesireMovies: 403 blocked');
    if (page.status >= 400) throw new Error(`DesireMovies: HTTP ${page.status}`);

    const html     = page.body || '';
    const meta     = _parseMeta(html, slug);
    const rawLinks = _extractRawLinks(html);

    console.log(`[desiremovies] slug=${slug} found ${rawLinks.length} raw links`);
    rawLinks.forEach(l => console.log(`  → [${l.type}] ${l.url.slice(0, 80)}`));

    if (rawLinks.length === 0) {
      // dump 500 chars around first <a href for debug
      const sample = html.match(/href=["'][^"']{10,}["']/g) || [];
      console.error('[desiremovies] all hrefs:', sample.slice(0, 20));
      throw new Error('DesireMovies: no download links found');
    }

    const orchestrator = this._orchestrator;
    const finalServers = [];
    const seen         = new Set();

    for (const link of rawLinks) {
      try {
        if (link.type === 'gyanigurus' && orchestrator) {
          // ── gyanigurus → extract → then bypass each child ────────
          const gyRes = await orchestrator.bypass(link.url);
          if (gyRes && gyRes.servers) {
            for (const s of gyRes.servers) {
              if (seen.has(s.url)) continue;
              seen.add(s.url);

              const knownHosts = [
                'hubcloud','hubdrive','multicloud','drivehub',
                'gdflix','gofile','pixeldrain','streamtape','voe',
              ];

              if (orchestrator && knownHosts.includes(s.server)) {
                try {
                  const deep = await orchestrator.bypass(s.url);
                  if (deep && deep.servers) {
                    for (const d of deep.servers) {
                      if (!seen.has(d.url)) {
                        seen.add(d.url);
                        finalServers.push({
                          ...d,
                          label: `[${link.label}] ${d.label || s.label}`,
                          via  : `dm→gy→${s.server}`,
                        });
                      }
                    }
                    await sleep(150);
                    continue;
                  }
                } catch (e) {
                  console.warn(`[desiremovies] deep bypass ${s.server}: ${e.message}`);
                }
              }

              finalServers.push({ ...s, via: 'dm→gy' });
            }
          }
        } else if (orchestrator) {
          const res = await orchestrator.bypass(link.url);
          if (res && res.servers) {
            for (const s of res.servers) {
              if (!seen.has(s.url)) {
                seen.add(s.url);
                finalServers.push({ ...s, via: `dm→${link.type}` });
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
              via     : 'direct',
            });
          }
        }
      } catch (e) {
        console.warn(`[desiremovies] chain [${link.type}]: ${e.message}`);
        if (!seen.has(link.url)) {
          seen.add(link.url);
          finalServers.push({
            label   : link.label,
            url     : link.url,
            server  : link.type,
            bypassed: false,
            via     : 'fallback',
          });
        }
      }
      await sleep(300);
    }

    if (finalServers.length === 0) throw new Error('DesireMovies: all chains failed');

    finalServers.sort((a, b) => _priority(a.server) - _priority(b.server));

    return this._result(slug, meta, finalServers, {
      source_url : url,
      raw_links  : rawLinks.length,
      link_count : finalServers.length,
    });
  }
}

// ── Extract raw links from post — AGGRESSIVE multi-pass ──────────────────

function _extractRawLinks(html) {
  const links = [], seen = new Set();
  const push  = (type, url, label) => {
    try { url = new URL(url.trim()).href; } catch { return; }
    if (!url.startsWith('http') || seen.has(url)) return;
    seen.add(url);
    links.push({ type, url, label });
  };

  let m;

  // ── Pass 1: gyanigurus links — all variants ───────────────────────
  // rel="noopener" variant (most common on this site)
  const gy1 = /href=["'](https?:\/\/gyanigurus\.online\/view\/[a-zA-Z0-9]+)["'][^>]*(?:rel=["'][^"']*noopener[^"']*["'])?/gi;
  while ((m = gy1.exec(html)) !== null) push('gyanigurus', m[1], 'Gyanigurus');

  // just in case href comes after rel
  const gy2 = /(?:rel=["'][^"']*noopener[^"']*["'][^>]*)?href=["'](https?:\/\/gyanigurus\.online\/view\/[a-zA-Z0-9]+)["']/gi;
  while ((m = gy2.exec(html)) !== null) push('gyanigurus', m[1], 'Gyanigurus');

  // brute-force: any occurrence of the domain in href context
  const gy3 = /(https?:\/\/gyanigurus\.online\/view\/[a-zA-Z0-9]+)/gi;
  while ((m = gy3.exec(html)) !== null) push('gyanigurus', m[1], 'Gyanigurus');

  // ── Pass 2: direct known hosts ────────────────────────────────────
  const patterns = [
    [/(https?:\/\/[^"'\s]*hubcloud[^"'\s]*)/gi,       'hubcloud',   'HubCloud'  ],
    [/(https?:\/\/[^"'\s]*hubdrive[^"'\s]*)/gi,        'hubdrive',   'HubDrive'  ],
    [/(https?:\/\/[^"'\s]*multicloudlinks[^"'\s]*)/gi, 'multicloud', 'MultiCloud'],
    [/(https?:\/\/[^"'\s]*drivehub[^"'\s]*)/gi,        'drivehub',   'DriveHub'  ],
    [/(https?:\/\/[^"'\s]*gdflix[^"'\s]*)/gi,          'gdflix',     'GDFlix'    ],
    [/(https?:\/\/gofile\.io\/d\/[^"'\s]+)/gi,         'gofile',     'GoFile'    ],
    [/(https?:\/\/pixeldrain[^"'\s]+)/gi,              'pixeldrain', 'PixelDrain'],
    [/(https?:\/\/[^"'\s]*streamtape[^"'\s]+)/gi,      'streamtape', 'StreamTape'],
  ];

  for (const [re, type, label] of patterns) {
    while ((m = re.exec(html)) !== null) push(type, m[1], label);
  }

  return links;
}

// ── Helpers ───────────────────────────────────────────────────────────────

function _parseMeta(html, fallback) {
  const meta  = { filename: fallback };
  const title = html.match(/<h1[^>]*class=["'][^"']*entry-title[^"']*["'][^>]*>([\s\S]*?)<\/h1>/i)
             || html.match(/<title[^>]*>([^<]+)<\/title>/i);
  if (title) {
    meta.title = title[1]
      .replace(/<[^>]+>/g, '')
      .replace(/&amp;/g, '&').replace(/&#038;/g, '&')
      .replace(/&lt;/g,'<').replace(/&gt;/g,'>').trim();
  }
  const year = html.match(/Year\s*(?:<[^>]+>)+\s*(\d{4})/i);
  if (year)  meta.year     = year[1];
  const lang = html.match(/Language\s*(?:<[^>]+>)+([^<]{3,80})/i);
  if (lang)  meta.language = lang[1].replace(/<[^>]+>/g,'').replace(/&#8211;/g,'-').trim();
  const imdb = html.match(/IMDb\s*(?:<[^>]+>)+\s*([\d.]+\/\d+)/i);
  if (imdb)  meta.imdb     = imdb[1];
  return meta;
}

function _priority(server) {
  const p = {
    hubcloud:0, multicloud:0, drivehub:1, hubdrive:1,
    gdflix:2, gofile:3, pixeldrain:4,
    gdrive:5, mega:6, mediafire:7, streamtape:8,
  };
  return p[server] ?? 50;
}

module.exports = new DesireMovies();
