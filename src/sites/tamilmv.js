'use strict';

const BaseSite = require('../site-base');
const { rawGet, sleep, CookieJar } = require('../http');

class TamilMV extends BaseSite {
  constructor() {
    super();
    this.name    = '1TamilMV';
    this.id      = 'tamilmv';
    this.version = '1.1.0';
    this.domains = [
      '1tamilmv.money', '1tamilmv.com', '1tamilmv.lol', '1tamilmv.fr', '1tamilmv.de',
      '1tamilmv.app',   '1tamilmv.cx',  '1tamilmv.ws', '1tamilmv.nl',
      '1tamilmv.rent',  '1tamilmv.wiki','1tamilmv.ceo',
      '1tamilmv.lc',    '1tamilmv.ee',  '1tamilmv.pro',
    ];
  }

  extract(url) {
    const u = new URL(url);

    // Format 1: /forums/topic/12345-slug/
    let match = u.pathname.match(/\/forums\/topic\/(\d+)/);
    if (match) return { id: match[1], host: u.hostname };

    // Format 2: /index.php?/forums/topic/12345-slug/
    const full = u.pathname + (u.search || '') + (u.hash || '');
    match = full.match(/\/forums\/topic\/(\d+)/);
    if (match) return { id: match[1], host: u.hostname };

    // Format 3: decoded search param
    const searchStr = decodeURIComponent(u.search || '');
    match = searchStr.match(/\/forums\/topic\/(\d+)/);
    if (match) return { id: match[1], host: u.hostname };

    throw new Error('TamilMV: cannot extract topic ID');
  }

  validate(html) {
    return {
      valid : html.includes('cPost_contentWrap') ||
              html.includes('download-button')   ||
              html.includes('cyberloom'),
      reason: 'Missing TamilMV topic structure',
    };
  }

  async bypass(url) {
    const { id, host } = this.extract(url);
    const jar = new CookieJar();

    // ── Stage 1: Load topic page ──────────────────────────────────────
    const page = await rawGet(url, {
      jar,
      referer: `https://${host}/`,
      headers: {
        'Accept'                   : 'text/html,application/xhtml+xml,*/*;q=0.8',
        'Accept-Language'          : 'en-US,en;q=0.9',
        'Upgrade-Insecure-Requests': '1',
        'Sec-Fetch-Dest'           : 'document',
        'Sec-Fetch-Mode'           : 'navigate',
        'Sec-Fetch-Site'           : 'none',
      },
      timeout: 20000,
    });

    if (page.status === 403) throw new Error('TamilMV: 403 — IP blocked');
    if (page.status >= 400) throw new Error(`TamilMV: HTTP ${page.status}`);

    const html = page.body || '';
    const meta = _parseMeta(html, id);

    // ── Stage 2: Extract all download links ───────────────────────────
    const postLinks = _extractPostLinks(html);
    console.log(`[tamilmv] found ${postLinks.length} post links`);
    postLinks.forEach(l => console.log(`  → [${l.type}] ${l.url.slice(0, 80)}`));

    if (postLinks.length === 0) throw new Error('TamilMV: no download links in topic');

    // ── Stage 3: Chain bypass ─────────────────────────────────────────
    const finalServers = [];
    const seen         = new Set();

    for (const link of postLinks) {
      try {
        const chained = await _chainLink(link, jar);
        for (const s of chained) {
          if (!s.url || seen.has(s.url)) continue;
          seen.add(s.url);
          finalServers.push(s);
        }
      } catch (e) {
        console.warn(`[tamilmv] chain failed [${link.type}]: ${e.message}`);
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

    if (finalServers.length === 0) throw new Error('TamilMV: all chains failed');

    finalServers.sort((a, b) => _priority(a.server) - _priority(b.server));

    return this._result(id, meta, finalServers, {
      topic_url : url,
      link_count: finalServers.length,
    });
  }
}

// ── Chain dispatcher ──────────────────────────────────────────────────────

async function _chainLink(link, jar) {
  switch (link.type) {
    case 'cyberloom':  return _chainCyberloom(link.url, jar);
    case 'messycloud': return _chainMessycloud(link.url, jar);
    case 'magnet':     return [{ label: link.label, url: link.url, server: 'magnet',  bypassed: false, via: 'direct' }];
    case 'torrent':    return [{ label: link.label, url: link.url, server: 'torrent', bypassed: false, via: 'direct' }];
    default:
      return [{ label: link.label, url: link.url, server: link.type, bypassed: false, via: 'direct' }];
  }
}

// ── Cyberloom chain ───────────────────────────────────────────────────────

async function _chainCyberloom(url, jar) {
  const page = await rawGet(url, {
    jar,
    referer: 'https://www.1tamilmv.money/',
    headers: {
      'Accept'         : 'text/html,application/xhtml+xml,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9',
      'Sec-Fetch-Dest' : 'document',
      'Sec-Fetch-Mode' : 'navigate',
      'Sec-Fetch-Site' : 'cross-site',
    },
    timeout: 15000,
  });

  const html     = page.body || '';
  const finalUrl = page.finalUrl || url;

  // CTA button href (the actual redirect link)
  const ctaMatch = html.match(/id=["']cta["'][^>]*href=["']([^"']+)["']/i)
                || html.match(/href=["']([^"']+)["'][^>]*id=["']cta["']/i);

  if (ctaMatch) {
    const ctaUrl = ctaMatch[1].trim();
    console.log('[cyberloom] CTA URL:', ctaUrl.slice(0, 80));
    if (ctaUrl.includes('/out?')) {
      return _chainCyberloomOut(ctaUrl, jar, url);
    }
    return _chainAny({ url: ctaUrl, type: _guessType(ctaUrl), label: 'Cyberloom Redirect' }, jar);
  }

  // /out?t=... link
  const outMatch = html.match(/href=["']([^"']*\/out\?[^"']+)["']/i);
  if (outMatch) {
    const outUrl = outMatch[1].startsWith('http')
      ? outMatch[1]
      : new URL(outMatch[1], url).href;
    return _chainCyberloomOut(outUrl, jar, url);
  }

  // JS location redirect
  const jsRedir = html.match(/window\.location(?:\.href)?\s*=\s*["']([^"']+)["']/i);
  if (jsRedir) {
    return _chainAny({ url: jsRedir[1], type: _guessType(jsRedir[1]), label: 'Cyberloom JS' }, jar);
  }

  // Already redirected to destination
  if (finalUrl !== url) {
    return _chainAny({ url: finalUrl, type: _guessType(finalUrl), label: 'Cyberloom Redirect' }, jar);
  }

  console.error('[cyberloom] page snippet:', html.slice(0, 1000));
  throw new Error('Cyberloom: cannot find destination URL');
}

async function _chainCyberloomOut(outUrl, jar, referer) {
  const r = await rawGet(outUrl, {
    jar,
    referer,
    headers: {
      'Accept'         : 'text/html,application/xhtml+xml,*/*;q=0.8',
      'Sec-Fetch-Dest' : 'document',
      'Sec-Fetch-Mode' : 'navigate',
      'Sec-Fetch-Site' : 'same-origin',
    },
    timeout: 15000,
  });

  const finalUrl = r.finalUrl || outUrl;
  const html     = r.body || '';

  console.log('[cyberloom] out finalUrl:', finalUrl.slice(0, 80));

  if (finalUrl !== outUrl && finalUrl.length > 10) {
    return _chainAny({ url: finalUrl, type: _guessType(finalUrl), label: 'Cyberloom Out' }, jar);
  }

  const links = _parseGenericLinks(html);
  if (links.length > 0) {
    const results = [];
    for (const l of links) {
      const r2 = await _chainAny(l, jar).catch(() => []);
      results.push(...r2);
    }
    if (results.length > 0) return results;
  }

  return [{
    label   : 'Cyberloom Direct',
    url     : finalUrl,
    server  : _guessType(finalUrl),
    bypassed: false,
    via     : 'cyberloom-out',
  }];
}

// ── MessyCloud chain ──────────────────────────────────────────────────────

async function _chainMessycloud(url, jar) {
  const page = await rawGet(url, {
    jar,
    referer: 'https://www.cyberloom.best/',
    headers: {
      'Accept'         : 'text/html,application/xhtml+xml,*/*;q=0.8',
      'Sec-Fetch-Dest' : 'document',
      'Sec-Fetch-Mode' : 'navigate',
      'Sec-Fetch-Site' : 'cross-site',
    },
    timeout: 15000,
  });

  const html     = page.body || '';
  const finalUrl = page.finalUrl || url;

  console.log('[messycloud] page loaded, length:', html.length);

  // ── Direct CDN links ──────────────────────────────────────────────
  const servers = _extractMessycloudLinks(html);
  if (servers.length > 0) {
    console.log(`[messycloud] found ${servers.length} CDN links`);
    return servers;
  }

  // ── Async token API ───────────────────────────────────────────────
  const tokens = _extractAsyncTokens(html);
  if (tokens.length > 0) {
    const results = [];
    const origin  = new URL(finalUrl).origin;

    for (const token of tokens) {
      try {
        const apiUrl = `${origin}/api/link/${token}`;
        console.log('[messycloud] API call:', apiUrl);

        const apiRes = await rawGet(apiUrl, {
          jar,
          referer: finalUrl,
          headers: { 'Accept': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
          timeout: 10000,
        });

        const json = JSON.parse(apiRes.body || '{}');
        if (json.success && json.url) {
          results.push({
            label    : 'MessyCloud CDN Direct',
            url      : json.url,
            server   : _guessType(json.url),
            bypassed : true,
            via      : 'messycloud-api',
            resumable: true,
          });
        } else if (json.error) {
          console.warn('[messycloud] API error:', json.error);
        }
      } catch (e) {
        console.warn('[messycloud] API failed:', e.message);
      }
    }
    if (results.length > 0) return results;
  }

  // ── Generic link parse ────────────────────────────────────────────
  const links = _parseGenericLinks(html);
  if (links.length > 0) return links.map(l => ({ ...l, via: 'messycloud-page' }));

  throw new Error('MessyCloud: no download links found');
}

// ── Generic chain ─────────────────────────────────────────────────────────

async function _chainAny(link, jar) {
  if (link.type === 'messycloud') return _chainMessycloud(link.url, jar);
  if (link.type === 'cyberloom')  return _chainCyberloom(link.url, jar);
  return [{
    label   : link.label || 'Direct',
    url     : link.url,
    server  : link.type || 'direct',
    bypassed: false,
    via     : 'direct',
  }];
}

// ── Extract links from 1TamilMV topic post ───────────────────────────────

function _extractPostLinks(html) {
  const links = [], seen = new Set();
  const push  = (type, url, label) => {
    url = url.trim().replace(/["'\s]+$/, '');
    if (!url || seen.has(url)) return;
    seen.add(url);
    links.push({ type, url, label });
  };

  let m;

  // .download-button
  const dlBtn1 = /class=["'][^"']*download-button[^"']*["'][^>]*href=["']([^"']+)["']/gi;
  while ((m = dlBtn1.exec(html)) !== null) push(_guessType(m[1]), m[1], 'Direct Link');

  const dlBtn2 = /href=["']([^"']+)["'][^>]*class=["'][^"']*download-button[^"']*["']/gi;
  while ((m = dlBtn2.exec(html)) !== null) push(_guessType(m[1]), m[1], 'Direct Link');

  // cyberloom
  const cyberRe = /href=["'](https?:\/\/(?:www\.)?cyberloom\.[a-z]+\/[^"']+)["']/gi;
  while ((m = cyberRe.exec(html)) !== null) push('cyberloom', m[1], 'Cyberloom');

  // messycloud
  const mcRe = /href=["'](https?:\/\/(?:www\.)?messycloud\.[a-z]+\/[^"']+)["']/gi;
  while ((m = mcRe.exec(html)) !== null) push('messycloud', m[1], 'MessyCloud');

  // magnet
  const magRe = /href=["'](magnet:\?[^"']+)["']/gi;
  while ((m = magRe.exec(html)) !== null) push('magnet', m[1], 'Magnet Link');

  // torrent attachment
  const torrRe = /href=["'](https?:\/\/[^"']+\/attachment\.php[^"']+)["']/gi;
  while ((m = torrRe.exec(html)) !== null) push('torrent', m[1], 'Torrent File');

  // skyblue-button
  const sky1 = /class=["'][^"']*skyblue-button[^"']*["'][^>]*href=["']([^"']+)["']/gi;
  while ((m = sky1.exec(html)) !== null) push(_guessType(m[1]), m[1], 'Mirror Link');

  const sky2 = /href=["']([^"']+)["'][^>]*class=["'][^"']*skyblue-button[^"']*["']/gi;
  while ((m = sky2.exec(html)) !== null) push(_guessType(m[1]), m[1], 'Mirror Link');

  return links;
}

// ── Extract CDN links from MessyCloud page ────────────────────────────────

function _extractMessycloudLinks(html) {
  const links = [], seen = new Set();
  const push  = (label, url, server, resumable = false) => {
    url = url.trim().replace(/["'\s]+$/, '');
    if (!url || !url.startsWith('http') || seen.has(url)) return;
    seen.add(url);
    links.push({ label, url, server, bypassed: true, via: 'messycloud-cdn', resumable });
  };

  let m;

  // .download-btn class
  const dlBtn1 = /class=["'][^"']*download-btn[^"']*["'][^>]*href=["'](https?:\/\/[^"']+)["']/gi;
  while ((m = dlBtn1.exec(html)) !== null) push('MessyCloud Direct', m[1], _guessType(m[1]), true);

  const dlBtn2 = /href=["'](https?:\/\/[^"']+)["'][^>]*class=["'][^"']*download-btn[^"']*["']/gi;
  while ((m = dlBtn2.exec(html)) !== null) push('MessyCloud Direct', m[1], _guessType(m[1]), true);

  // cdn.juicybits.site
  const jbRe = /href=["'](https?:\/\/cdn\.juicybits\.[a-z]+\/[^"']+)["']/gi;
  while ((m = jbRe.exec(html)) !== null) push('MessyCloud CDN [M1]', m[1], 'cdn', true);

  // token-based CDN
  const cdnRe = /href=["'](https?:\/\/[^"']+\?token=[^"']+)["']/gi;
  while ((m = cdnRe.exec(html)) !== null) push('CDN Direct', m[1], 'cdn', true);

  // R2
  const r2Re = /href=["'](https?:\/\/[^"']*\.r2\.(?:dev|cloudflarestorage\.com)\/[^"']+)["']/gi;
  while ((m = r2Re.exec(html)) !== null) push('R2 Direct', m[1], 'r2', true);

  // Direct file extensions
  const fileRe = /href=["'](https?:\/\/[^"']+\.(?:mkv|mp4|avi|zip|rar|7z)[^"']*)["']/gi;
  while ((m = fileRe.exec(html)) !== null) push('Direct File', m[1], 'direct', false);

  return links;
}

// ── Async token extractor ─────────────────────────────────────────────────

function _extractAsyncTokens(html) {
  const tokens = [], seen = new Set();
  let m;

  const re1 = /class=["'][^"']*async-link[^"']*["'][^>]*data-token=["']([^"']+)["']/gi;
  while ((m = re1.exec(html)) !== null) {
    if (!seen.has(m[1])) { seen.add(m[1]); tokens.push(m[1]); }
  }

  const re2 = /data-token=["']([^"']+)["'][^>]*class=["'][^"']*async-link[^"']*["']/gi;
  while ((m = re2.exec(html)) !== null) {
    if (!seen.has(m[1])) { seen.add(m[1]); tokens.push(m[1]); }
  }

  return tokens;
}

// ── Generic link parser ───────────────────────────────────────────────────

function _parseGenericLinks(html) {
  const links = [], seen = new Set();
  const push  = (type, url, label) => {
    url = url.trim().replace(/["'\s]+$/, '');
    if (!url || !url.startsWith('http') || seen.has(url)) return;
    seen.add(url);
    links.push({ type, url, label });
  };

  let m;
  const patterns = [
    [/href=["'](https?:\/\/cdn\.juicybits\.[a-z]+\/[^"']+)["']/gi,       'cdn',        'JuicyBits CDN'  ],
    [/href=["'](https?:\/\/[^"']*\.r2\.dev\/[^"']+)["']/gi,              'r2',         'R2 Direct'      ],
    [/href=["'](https?:\/\/[^"']*\.r2\.cloudflarestorage[^"']+)["']/gi,  'r2',         'R2 Direct'      ],
    [/href=["'](https?:\/\/pixeldrain[^"']+)["']/gi,                      'pixeldrain', 'PixelDrain'     ],
    [/href=["'](https?:\/\/gofile\.io\/d\/[^"']+)["']/gi,                 'gofile',     'GoFile'         ],
    [/href=["'](https?:\/\/mega\.nz\/[^"']+)["']/gi,                      'mega',       'Mega'           ],
    [/href=["'](https?:\/\/drive\.google\.com\/[^"']+)["']/gi,            'gdrive',     'Google Drive'   ],
    [/href=["'](https?:\/\/cyberloom\.[a-z]+\/[^"']+)["']/gi,             'cyberloom',  'Cyberloom'      ],
    [/href=["'](https?:\/\/messycloud\.[a-z]+\/[^"']+)["']/gi,            'messycloud', 'MessyCloud'     ],
    [/href=["'](https?:\/\/[^"']*buzzheavier[^"']+)["']/gi,               'buzzheavier','BuzzHeavier'    ],
    [/href=["'](https?:\/\/fuckingfast\.net\/[^"']+)["']/gi,              'fuckingfast','FuckingFast'    ],
    [/href=["'](https?:\/\/1fichier\.com\/[^"']+)["']/gi,                 '1fichier',   '1Fichier'       ],
  ];

  for (const [re, type, label] of patterns) {
    while ((m = re.exec(html)) !== null) push(type, m[1], label);
  }
  return links;
}

// ── Helpers ───────────────────────────────────────────────────────────────

function _parseMeta(html, fallbackId) {
  const meta  = { filename: fallbackId };
  const title = html.match(/<h1[^>]*class=["'][^"']*ipsType_pageTitle[^"']*["'][^>]*>[\s\S]*?<span[^>]*>([\s\S]*?)<\/span>/i)
             || html.match(/<title[^>]*>([^<]{5,300})<\/title>/i);
  if (title) {
    meta.title = title[1]
      .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
      .replace(/&nbsp;/g, ' ').trim();
  }
  const date = html.match(/<time[^>]*datetime=["']([^"']+)["']/i);
  if (date) meta.posted = date[1];
  return meta;
}

function _guessType(url) {
  if (!url) return 'direct';
  if (url.startsWith('magnet:'))                                    return 'magnet';
  if (url.includes('cyberloom'))                                    return 'cyberloom';
  if (url.includes('messycloud'))                                   return 'messycloud';
  if (url.includes('juicybits'))                                    return 'cdn';
  if (url.includes('r2.dev') || url.includes('r2.cloudflare'))     return 'r2';
  if (url.includes('pixeldrain'))                                   return 'pixeldrain';
  if (url.includes('gofile.io'))                                    return 'gofile';
  if (url.includes('mega.nz'))                                      return 'mega';
  if (url.includes('drive.google'))                                 return 'gdrive';
  if (url.includes('mediafire'))                                    return 'mediafire';
  if (url.includes('buzzheavier'))                                  return 'buzzheavier';
  if (url.includes('fuckingfast'))                                  return 'fuckingfast';
  if (url.includes('1fichier'))                                     return '1fichier';
  if (url.includes('attachment.php'))                               return 'torrent';
  return 'direct';
}

function _priority(server) {
  const p = {
    cdn: 0, r2: 0,
    pixeldrain: 1, gofile: 2,
    gdrive: 3, mega: 4,
    mediafire: 5, buzzheavier: 6,
    messycloud: 7, cyberloom: 8,
    magnet: 90, torrent: 91,
  };
  return p[server] ?? 50;
}

module.exports = new TamilMV();
