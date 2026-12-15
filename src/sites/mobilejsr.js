'use strict';

const BaseSite = require('../site-base');
const { rawGet, CookieJar } = require('../http');

class MobileJSR extends BaseSite {
  constructor() {
    super();
    this.name    = 'MobileJSR';
    this.id      = 'mobilejsr';
    this.version = '2.0.0';
    this.domains = [
      'mobilejsr.best', 'mobilejsr.me',
      'mobilejsr.com',
      'mobilejsr.in',
      'mobilejsr.click',
    ];
  }

  extract(url) {
    const u     = new URL(url);
    const match = u.pathname.match(/\/(?:view\/)?([a-zA-Z0-9_-]+)\/?$/);
    if (!match) throw new Error('MobileJSR: cannot extract post slug');
    return { slug: match[1], host: u.hostname };
  }

  validate(html) {
    return {
      valid : html.includes('encoded') || html.includes('base64') ||
              html.includes('fastdl')  || html.includes('mcloud')  ||
              html.includes('filebee') || html.includes('hubcloud') ||
              html.includes('gdflix')  || html.includes('entry-content'),
      reason: 'Missing MobileJSR structure',
    };
  }

  async bypass(url) {
    const { slug, host } = this.extract(url);
    const jar = new CookieJar();

    // ── Stage 1: Pre-warm cookies via homepage ────────────────────────
    try {
      await rawGet(`https://${host}/`, {
        jar,
        headers: _cfHeaders(host, null),
        timeout: 12000,
      });
    } catch (_) {}

    // ── Stage 2: Try multiple URL variants + UAs ──────────────────────
    const tryUrls = [
      `https://${host}/${slug}/`,
      `https://${host}/${slug}`,
      url,
    ];

    // Also try alternate domains
    const altHosts = this.domains.filter(h => h !== host);
    for (const ah of altHosts) {
      tryUrls.push(`https://${ah}/${slug}/`);
      tryUrls.push(`https://${ah}/${slug}`);
    }

    const UAS = [
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:132.0) Gecko/20100101 Firefox/132.0',
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_1) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.1 Safari/605.1.15',
    ];

    let page = null, lastErr = null;

    for (const tryUrl of tryUrls) {
      for (const ua of UAS) {
        try {
          const tryHost = new URL(tryUrl).hostname;
          page = await rawGet(tryUrl, {
            jar,
            headers : _cfHeaders(tryHost, ua),
            timeout : 20000,
          });

          if (page.status === 200 && page.body && page.body.length > 1000) {
            console.log(`[mobilejsr] hit: ${tryUrl} ua=${ua.slice(0, 40)}...`);
            goto_parse: break;
          }

          if (page.status === 200 && page.body && page.body.length > 200) {
            // maybe CF challenge page
            if (!page.body.includes('cf-browser-verification') &&
                !page.body.includes('challenge-platform') &&
                !page.body.includes('Ray ID')) {
              goto_parse: break;
            }
          }

          lastErr = new Error(`MobileJSR: HTTP ${page.status} from ${tryUrl}`);
          page    = null;
        } catch (e) {
          lastErr = e;
          page    = null;
        }
      }
      if (page) break;
    }

    // workaround: labeled break doesn't work in JS — restructure
    page = await _fetchWithRetry(tryUrls, UAS, jar);

    if (!page) throw lastErr || new Error('MobileJSR: all attempts failed');
    if (page.status >= 400) throw new Error(`MobileJSR: HTTP ${page.status}`);

    const html = page.body || '';

    // CF challenge check
    if (html.includes('cf-browser-verification') ||
        html.includes('challenge-platform')       ||
        html.includes('Just a moment')) {
      throw new Error('MobileJSR: Cloudflare challenge — residential proxy needed');
    }

    // ── Stage 3: Extract links ────────────────────────────────────────
    const servers = _extractFromBase64(html) || _extractDirect(html);

    if (!servers || servers.length === 0) {
      console.error('[mobilejsr] snippet:', html.slice(0, 2000));
      throw new Error('MobileJSR: no download links found');
    }

    const meta = _parseMeta(html, slug);

    // ── Stage 4: Chain known plugins ─────────────────────────────────
    const finalServers = [];
    const seen         = new Set();

    for (const link of servers) {
      try {
        const chained = await _chainLink(link);
        for (const s of chained) {
          if (!s.url || seen.has(s.url)) continue;
          seen.add(s.url);
          finalServers.push(s);
        }
      } catch (e) {
        console.warn(`[mobilejsr] chain [${link.server}]: ${e.message}`);
        if (!seen.has(link.url)) {
          seen.add(link.url);
          finalServers.push({ ...link, bypassed: false, via: 'mobilejsr-fallback' });
        }
      }
    }

    const result = finalServers.length > 0 ? finalServers : servers;
    result.sort((a, b) => _priority(a.server) - _priority(b.server));

    return this._result(slug, meta, result);
  }
}

// ── Fetch with retry across URL+UA combos ────────────────────────────────

async function _fetchWithRetry(urls, uas, jar) {
  for (const tryUrl of urls) {
    for (const ua of uas) {
      try {
        const tryHost = new URL(tryUrl).hostname;
        const r = await rawGet(tryUrl, {
          jar,
          headers : _cfHeaders(tryHost, ua),
          timeout : 20000,
        });

        if (r.status === 200 && r.body && r.body.length > 500 &&
            !r.body.includes('cf-browser-verification') &&
            !r.body.includes('Just a moment')) {
          return r;
        }

        // 403/429 — try next UA
        if (r.status === 403 || r.status === 429) continue;

        // Any other 4xx/5xx — skip this URL
        if (r.status >= 400) break;

      } catch (_) {
        continue;
      }
    }
  }
  return null;
}

// ── CF-mimicking headers ──────────────────────────────────────────────────

function _cfHeaders(host, ua) {
  const userAgent = ua ||
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

  return {
    'User-Agent'               : userAgent,
    'Accept'                   : 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7',
    'Accept-Language'          : 'en-US,en;q=0.9',
    'Accept-Encoding'          : 'gzip, deflate, br',
    'Cache-Control'            : 'max-age=0',
    'Sec-Ch-Ua'                : '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"',
    'Sec-Ch-Ua-Mobile'         : '?0',
    'Sec-Ch-Ua-Platform'       : '"Windows"',
    'Sec-Fetch-Dest'           : 'document',
    'Sec-Fetch-Mode'           : 'navigate',
    'Sec-Fetch-Site'           : 'none',
    'Sec-Fetch-User'           : '?1',
    'Upgrade-Insecure-Requests': '1',
    'Dnt'                      : '1',
    'Referer'                  : `https://${host}/`,
    'Connection'                : 'keep-alive',
  };
}

// ── Chain dispatcher ──────────────────────────────────────────────────────

async function _chainLink(link) {
  const CHAINABLE = new Set([
    'hubcloud', 'hubdrive', 'multicloud', 'drivehub',
    'gdflix',   'gofile',   'pixeldrain', 'streamtape',
    'voe',      'fastdl',   'sendnow',    'mcloud',
  ]);

  if (!CHAINABLE.has(link.server)) {
    return [{ ...link, bypassed: false, via: 'mobilejsr-direct' }];
  }

  const plugin = _loadPlugin(link.server);
  if (!plugin) return [{ ...link, bypassed: false, via: 'mobilejsr-noplugin' }];

  try {
    const res = await plugin.bypass(link.url);
    if (res && res.servers && res.servers.length > 0) {
      return res.servers.map(s => ({
        ...s,
        label: `${link.label} → ${s.label || s.server}`,
        via  : `mobilejsr→${link.server}`,
      }));
    }
  } catch (e) {
    console.warn(`[mobilejsr→${link.server}] ${e.message}`);
  }

  return [{ ...link, bypassed: false, via: 'mobilejsr-chain-failed' }];
}

// ── Plugin loader ─────────────────────────────────────────────────────────

const _cache = {};
function _loadPlugin(id) {
  if (_cache[id]) return _cache[id];
  try { _cache[id] = require(`./${id}`); return _cache[id]; }
  catch (e) { console.warn(`[mobilejsr] plugin ${id}: ${e.message}`); return null; }
}

// ── base64 decode ─────────────────────────────────────────────────────────

function _extractFromBase64(html) {
  const b64Match = html.match(/const\s+encoded\s*=\s*["']([A-Za-z0-9+/=]{50,})["']/);
  if (!b64Match) return null;
  let decoded;
  try { decoded = Buffer.from(b64Match[1], 'base64').toString('utf-8'); }
  catch (_) { return null; }
  console.log('[mobilejsr] base64 decoded, length:', decoded.length);
  const links = _parseLinks(decoded);
  return links.length > 0 ? links : null;
}

function _extractDirect(html) {
  const links = _parseLinks(html);
  return links.length > 0 ? links : null;
}

// ── Link parser ───────────────────────────────────────────────────────────

function _parseLinks(html) {
  const links = [], seen = new Set();
  const push  = (label, url, server) => {
    if (!url || !url.startsWith('http') || seen.has(url)) return;
    seen.add(url);
    links.push({ label, url, server });
  };

  let m;

  const patterns = [
    [/href=["'](https?:\/\/fastdl\.[a-z]+\/[^"']+)["']/gi,              'G-Direct [Instant]',  'fastdl'    ],
    [/href=["'](https?:\/\/mcloud\.best\/[^"']+)["']/gi,                 'M-Cloud [Resumable]', 'mcloud'    ],
    [/href=["'](https?:\/\/m-drive\.[a-z]+\/[^"']+)["']/gi,              'M-Drive [Multi]',     'mdrive'    ],
    [/href=["'](https?:\/\/filebee\.live\/[^"']+)["']/gi,                'FileBee [G-Drive]',   'filebee'   ],
    [/href=["'](https?:\/\/gofile\.io\/d\/[^"']+)["']/gi,                'GoFile [Instant]',    'gofile'    ],
    [/href=["'](https?:\/\/pixeldrain[^"']+)["']/gi,                     'PixelDrain',          'pixeldrain'],
    [/href=["'](https?:\/\/hubcloud\.[a-z]+\/[^"']+)["']/gi,             'HubCloud',            'hubcloud'  ],
    [/href=["'](https?:\/\/[^"']*gdflix[^"']+)["']/gi,                   'GDFlix',              'gdflix'    ],
    [/href=["'](https?:\/\/1fichier\.com\/[^"']+)["']/gi,                '1Fichier [Direct]',   '1fichier'  ],
    [/href=["'](https?:\/\/vikingfile\.com\/[^"']+)["']/gi,              'VikingFile [Fast]',   'vikingfile' ],
    [/href=["'](https?:\/\/mega\.nz\/[^"']+)["']/gi,                     'Mega',                'mega'      ],
    [/href=["'](https?:\/\/drive\.google\.com\/[^"']+)["']/gi,           'Google Drive',        'gdrive'    ],
    [/href=["'](https?:\/\/[^"']*\.r2\.cloudflarestorage[^"']+)["']/gi, 'Direct Server [R2]',  'r2'        ],
    [/href=["'](https?:\/\/[^"']*\.r2\.dev\/[^"']+)["']/gi,             'Cloud [R2]',          'r2'        ],
    [/href=["'](https?:\/\/[^"']*buzzheavier[^"']+)["']/gi,              'BuzzHeavier',         'buzzheavier'],
    [/href=["'](https?:\/\/fuckingfast\.net\/[^"']+)["']/gi,             'FuckingFast',         'fuckingfast'],
    [/href=["'](https?:\/\/[^"']*mediafire[^"']+)["']/gi,                'MediaFire',           'mediafire' ],
    [/href=["'](https?:\/\/[^"']*hubdrive[^"']+)["']/gi,                 'HubDrive',            'hubdrive'  ],
    [/href=["'](https?:\/\/[^"']*multicloudlinks[^"']+)["']/gi,          'MultiCloud',          'multicloud'],
    [/href=["'](https?:\/\/[^"']*drivehub[^"']+)["']/gi,                 'DriveHub',            'drivehub'  ],
    [/href=["'](https?:\/\/streamtape\.[a-z]+\/[^"']+)["']/gi,           'StreamTape',          'streamtape'],
    [/href=["'](https?:\/\/[^"']*voe\.sx[^"']+)["']/gi,                  'VOE',                 'voe'       ],
  ];

  for (const [re, label, server] of patterns) {
    while ((m = re.exec(html)) !== null) push(label, m[1], server);
  }

  // vegadrive buttons
  const vgRe = /href=["']([^"']+)["'][^>]*data-server-name=["']([^"']+)["']/gi;
  while ((m = vgRe.exec(html)) !== null) {
    push(_guessLabel(m[2]), m[1], m[2]);
  }
  const vgRe2 = /data-server-name=["']([^"']+)["'][^>]*href=["']([^"']+)["']/gi;
  while ((m = vgRe2.exec(html)) !== null) {
    push(_guessLabel(m[1]), m[2], m[1]);
  }

  return links;
}

function _guessLabel(server) {
  const map = {
    pixeldrain : 'PixelDrain',
    telegram   : 'Telegram',
    skydrop    : 'SkyDrop',
    one_click  : 'One Click',
    vikingfile : 'VikingFile [Fast]',
    buzzheavier: 'BuzzHeavier',
    gofile     : 'GoFile [Instant]',
  };
  return map[server] || server;
}

function _parseMeta(html, fallbackId) {
  const meta  = { filename: fallbackId };
  const title = html.match(/<h1[^>]*class=["'][^"']*entry-title[^"']*["'][^>]*>([^<]{5,300})<\/h1>/i)
             || html.match(/<title[^>]*>([^<]{5,200})<\/title>/i);
  if (title) meta.title = title[1].trim().replace(/\s*[-|]\s*[^-|]+$/, '').trim();
  return meta;
}

function _priority(server) {
  const p = {
    r2: 0, cdn: 0,
    fastdl: 1, pixeldrain: 2,
    gofile: 3, gdflix: 4,
    hubcloud: 5, hubdrive: 6,
    multicloud: 7, drivehub: 8,
    mcloud: 9, gdrive: 10,
    mega: 11, mediafire: 12,
    streamtape: 13, voe: 14,
    '1fichier': 15, vikingfile: 16,
    buzzheavier: 17, fuckingfast: 18,
    direct: 50,
  };
  return p[server] ?? 30;
}

module.exports = new MobileJSR();
