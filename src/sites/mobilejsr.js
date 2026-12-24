'use strict';

const BaseSite = require('../site-base');
const { rawGet, rawPost, CookieJar } = require('../http');

class MobileJSR extends BaseSite {
  constructor() {
    super();
    this.name    = 'MobileJSR';
    this.id      = 'mobilejsr';
    this.version = '3.0.0';
    this.domains = [
      'mobilejsr.best', 'mobilejsr.me', 'mobilejsr.com',
      'mobilejsr.in',  'mobilejsr.click', 'mobilejsr.fun',
    ];
  }

  extract(url) {
    const u = new URL(url);
    const match = u.pathname.match(/\/(?:view\/)?([a-zA-Z0-9_-]+)\/?$/);
    if (!match) throw new Error('MobileJSR: cannot extract post slug');
    return { slug: match[1], host: u.hostname };
  }

  validate(html) {
    return {
      valid: /encoded|base64|fastdl|mcloud|filebee|hubcloud|gdflix|entry-content|Unlock Links|_csrf|hubdrive|gofile|1fichier|streamtape|voe\.sx/i.test(html),
      reason: 'Missing MobileJSR structure',
    };
  }

  async bypass(url) {
    const { slug, host } = this.extract(url);
    const jar = new CookieJar();

    // ── Stage 1: pre-warm ──────────────────────────────────────────────
    try {
      await rawGet(`https://${host}/`, {
        jar,
        headers: _cfHeaders(host, null),
        timeout: 12000,
      });
    } catch (_) {}

    // ── Stage 2: build candidate URLs ───────────────────────────────────
    const tryUrls = [
      `https://${host}/view/${slug}/`,
      `https://${host}/view/${slug}`,
      `https://${host}/${slug}/`,
      `https://${host}/${slug}`,
      url,
    ];
    for (const ah of this.domains.filter(h => h !== host)) {
      tryUrls.push(`https://${ah}/view/${slug}/`, `https://${ah}/view/${slug}`);
    }

    const UAS = [
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:132.0) Gecko/20100101 Firefox/132.0',
    ];

    let page = null;
    let lastErr = null;
    let unlockedHtml = null;

    for (const tryUrl of tryUrls) {
      for (const ua of UAS) {
        try {
          const tryHost = new URL(tryUrl).hostname;
          page = await rawGet(tryUrl, {
            jar,
            headers: _cfHeaders(tryHost, ua),
            timeout: 20000,
          });

          if (!page || page.status >= 400 || !page.body || page.body.length < 400) {
            lastErr = new Error(`MobileJSR: HTTP ${page?.status || 'fail'} from ${tryUrl}`);
            page = null;
            continue;
          }

          const html = page.body;

          // CF hard block
          if (/cf-browser-verification|challenge-platform|Just a moment/i.test(html)) {
            throw new Error('MobileJSR: Cloudflare challenge — residential proxy needed');
          }

          // ── Stage 3: force unlock if captcha form present ────────────
          if (/Unlock Links|_csrf|view-captcha/i.test(html)) {
            const csrf = _extractCsrf(html);
            if (csrf) {
              console.log(`[mobilejsr] unlock attempt: ${tryUrl}`);
              const postRes = await rawPost(tryUrl, {
                jar,
                headers: {
                  ..._cfHeaders(tryHost, ua),
                  'Content-Type': 'application/x-www-form-urlencoded',
                  'Origin': `https://${tryHost}`,
                  'Referer': tryUrl,
                },
                body: `_csrf=${encodeURIComponent(csrf)}`,
                timeout: 20000,
              });
              if (postRes && postRes.status === 200 && postRes.body && postRes.body.length > 500) {
                unlockedHtml = postRes.body;
                page = postRes;
                console.log(`[mobilejsr] unlock ok, body=${unlockedHtml.length}`);
                break;
              }
            }
          }

          // no form or unlock not needed — use GET body
          if (page.body.length > 800) {
            unlockedHtml = page.body;
            break;
          }
        } catch (e) {
          lastErr = e;
          page = null;
        }
      }
      if (unlockedHtml) break;
    }

    if (!unlockedHtml) throw lastErr || new Error('MobileJSR: all attempts failed');
    if (page && page.status >= 400) throw new Error(`MobileJSR: HTTP ${page.status}`);

    const html = unlockedHtml;

    // ── Stage 4: extract ───────────────────────────────────────────────
    let servers = _extractFromBase64(html)
               || _extractDirect(html)
               || _extractLoose(html);

    if (!servers || servers.length === 0) {
      // last-ditch: dump every http(s) that looks like a host we care about
      servers = _extractAggressive(html);
    }

    if (!servers || servers.length === 0) {
      console.error('[mobilejsr] snippet:', html.slice(0, 2500));
      throw new Error('MobileJSR: no download links found');
    }

    const meta = _parseMeta(html, slug);

    // ── Stage 5: chain known plugins ───────────────────────────────────
    const finalServers = [];
    const seen = new Set();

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

// ── helpers ───────────────────────────────────────────────────────────────

function _extractCsrf(html) {
  const m = html.match(/name=["']_csrf["']\s+value=["']([^"']+)["']/i)
         || html.match(/value=["']([^"']+)["']\s+name=["']_csrf["']/i)
         || html.match(/_csrf["']\s*:\s*["']([^"']+)["']/i);
  return m ? m[1] : null;
}

function _cfHeaders(host, ua) {
  const userAgent = ua ||
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
  return {
    'User-Agent'               : userAgent,
    'Accept'                   : 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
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
    'Connection'               : 'keep-alive',
  };
}

async function _chainLink(link) {
  const CHAINABLE = new Set([
    'hubcloud', 'hubdrive', 'multicloud', 'drivehub',
    'gdflix', 'gofile', 'pixeldrain', 'streamtape',
    'voe', 'fastdl', 'sendnow', 'mcloud', 'filepress',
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

const _cache = {};
function _loadPlugin(id) {
  if (_cache[id]) return _cache[id];
  try {
    _cache[id] = require(`./${id}`);
    return _cache[id];
  } catch (e) {
    console.warn(`[mobilejsr] plugin ${id}: ${e.message}`);
    return null;
  }
}

function _extractFromBase64(html) {
  const patterns = [
    /const\s+encoded\s*=\s*["']([A-Za-z0-9+/=]{40,})["']/,
    /encoded\s*[:=]\s*["']([A-Za-z0-9+/=]{40,})["']/,
    /atob\s*\(\s*["']([A-Za-z0-9+/=]{40,})["']\s*\)/,
    /["']([A-Za-z0-9+/]{80,}={0,2})["']/,
  ];
  for (const re of patterns) {
    const m = html.match(re);
    if (!m) continue;
    try {
      const decoded = Buffer.from(m[1], 'base64').toString('utf-8');
      if (decoded.includes('http') || decoded.includes('href')) {
        console.log('[mobilejsr] base64 hit, len=', decoded.length);
        const links = _parseLinks(decoded);
        if (links.length) return links;
      }
    } catch (_) {}
  }
  return null;
}

function _extractDirect(html) {
  const links = _parseLinks(html);
  return links.length ? links : null;
}

function _extractLoose(html) {
  // bare <a href="https://..."> that still match known hosts
  const links = [];
  const seen = new Set();
  const re = /href=["'](https?:\/\/[^"']+)["']/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    const url = m[1];
    if (seen.has(url)) continue;
    const server = _guessServer(url);
    if (server) {
      seen.add(url);
      links.push({ label: _guessLabel(server), url, server });
    }
  }
  return links.length ? links : null;
}

function _extractAggressive(html) {
  // any absolute URL that looks like a file host, even without <a>
  const links = [];
  const seen = new Set();
  const re = /https?:\/\/[a-z0-9.-]+\.[a-z]{2,}(?:\/[^\s"'<>]*)?/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    let url = m[0].replace(/[),.;]+$/, '');
    if (seen.has(url)) continue;
    const server = _guessServer(url);
    if (server) {
      seen.add(url);
      links.push({ label: _guessLabel(server), url, server });
    }
  }
  return links;
}

function _parseLinks(html) {
  const links = [];
  const seen = new Set();
  const push = (label, url, server) => {
    if (!url || !url.startsWith('http') || seen.has(url)) return;
    seen.add(url);
    links.push({ label, url, server });
  };

  const patterns = [
    [/href=["'](https?:\/\/fastdl\.[a-z.]+\/[^"']+)["']/gi,              'G-Direct [Instant]',  'fastdl'     ],
    [/href=["'](https?:\/\/mcloud\.[a-z.]+\/[^"']+)["']/gi,               'M-Cloud [Resumable]', 'mcloud'     ],
    [/href=["'](https?:\/\/m-drive\.[a-z.]+\/[^"']+)["']/gi,              'M-Drive [Multi]',     'mdrive'     ],
    [/href=["'](https?:\/\/filebee\.[a-z.]+\/[^"']+)["']/gi,              'FileBee [G-Drive]',   'filebee'    ],
    [/href=["'](https?:\/\/gofile\.io\/d\/[^"']+)["']/gi,                 'GoFile [Instant]',    'gofile'     ],
    [/href=["'](https?:\/\/pixeldrain\.[^"']+)["']/gi,                    'PixelDrain',          'pixeldrain' ],
    [/href=["'](https?:\/\/hubcloud\.[a-z.]+\/[^"']+)["']/gi,             'HubCloud',            'hubcloud'   ],
    [/href=["'](https?:\/\/[^"']*gdflix[^"']+)["']/gi,                    'GDFlix',              'gdflix'     ],
    [/href=["'](https?:\/\/1fichier\.com\/[^"']+)["']/gi,                 '1Fichier [Direct]',   '1fichier'   ],
    [/href=["'](https?:\/\/vikingfile\.com\/[^"']+)["']/gi,               'VikingFile [Fast]',   'vikingfile' ],
    [/href=["'](https?:\/\/mega\.nz\/[^"']+)["']/gi,                      'Mega',                'mega'       ],
    [/href=["'](https?:\/\/drive\.google\.com\/[^"']+)["']/gi,            'Google Drive',        'gdrive'     ],
    [/href=["'](https?:\/\/[^"']*\.r2\.cloudflarestorage[^"']+)["']/gi,  'Direct Server [R2]',  'r2'         ],
    [/href=["'](https?:\/\/[^"']*\.r2\.dev\/[^"']+)["']/gi,              'Cloud [R2]',          'r2'         ],
    [/href=["'](https?:\/\/[^"']*buzzheavier[^"']+)["']/gi,               'BuzzHeavier',         'buzzheavier'],
    [/href=["'](https?:\/\/fuckingfast\.[^"']+)["']/gi,                   'FuckingFast',         'fuckingfast'],
    [/href=["'](https?:\/\/[^"']*mediafire[^"']+)["']/gi,                 'MediaFire',           'mediafire'  ],
    [/href=["'](https?:\/\/[^"']*hubdrive[^"']+)["']/gi,                  'HubDrive',            'hubdrive'   ],
    [/href=["'](https?:\/\/[^"']*multicloudlinks[^"']+)["']/gi,           'MultiCloud',          'multicloud' ],
    [/href=["'](https?:\/\/[^"']*drivehub[^"']+)["']/gi,                  'DriveHub',            'drivehub'   ],
    [/href=["'](https?:\/\/streamtape\.[a-z.]+\/[^"']+)["']/gi,           'StreamTape',          'streamtape' ],
    [/href=["'](https?:\/\/[^"']*voe\.sx[^"']+)["']/gi,                   'VOE',                 'voe'        ],
    [/href=["'](https?:\/\/[^"']*filepress[^"']+)["']/gi,                 'FilePress',           'filepress'  ],
    [/href=["'](https?:\/\/megaup\.net\/[^"']+)["']/gi,                   'MegaUp',              'megaup'     ],
    [/href=["'](https?:\/\/multiup\.io\/[^"']+)["']/gi,                   'MultiUp',             'multiup'    ],
    [/href=["'](https?:\/\/dl\.uploadflix\.[^"']+)["']/gi,                'UploadFlix',          'uploadflix' ],
  ];

  for (const [re, label, server] of patterns) {
    let m;
    while ((m = re.exec(html)) !== null) push(label, m[1], server);
  }

  // vegadrive style buttons
  const vgRe = /href=["']([^"']+)["'][^>]*data-server-name=["']([^"']+)["']/gi;
  let m;
  while ((m = vgRe.exec(html)) !== null) push(_guessLabel(m[2]), m[1], m[2]);
  const vgRe2 = /data-server-name=["']([^"']+)["'][^>]*href=["']([^"']+)["']/gi;
  while ((m = vgRe2.exec(html)) !== null) push(_guessLabel(m[1]), m[2], m[1]);

  return links;
}

function _guessServer(url) {
  const u = url.toLowerCase();
  if (/hubcloud/.test(u)) return 'hubcloud';
  if (/hubdrive/.test(u)) return 'hubdrive';
  if (/gdflix/.test(u)) return 'gdflix';
  if (/gofile\.io/.test(u)) return 'gofile';
  if (/pixeldrain/.test(u)) return 'pixeldrain';
  if (/fastdl/.test(u)) return 'fastdl';
  if (/mcloud/.test(u)) return 'mcloud';
  if (/1fichier/.test(u)) return '1fichier';
  if (/vikingfile/.test(u)) return 'vikingfile';
  if (/streamtape/.test(u)) return 'streamtape';
  if (/voe\.sx/.test(u)) return 'voe';
  if (/filepress/.test(u)) return 'filepress';
  if (/megaup\.net/.test(u)) return 'megaup';
  if (/multiup\.io/.test(u)) return 'multiup';
  if (/uploadflix/.test(u)) return 'uploadflix';
  if (/buzzheavier/.test(u)) return 'buzzheavier';
  if (/mediafire/.test(u)) return 'mediafire';
  if (/drive\.google/.test(u)) return 'gdrive';
  if (/mega\.nz/.test(u)) return 'mega';
  if (/\.r2\.(dev|cloudflarestorage)/.test(u)) return 'r2';
  return null;
}

function _guessLabel(server) {
  const map = {
    pixeldrain: 'PixelDrain', telegram: 'Telegram', skydrop: 'SkyDrop',
    one_click: 'One Click', vikingfile: 'VikingFile [Fast]',
    buzzheavier: 'BuzzHeavier', gofile: 'GoFile [Instant]',
    hubcloud: 'HubCloud', hubdrive: 'HubDrive', gdflix: 'GDFlix',
    fastdl: 'G-Direct [Instant]', mcloud: 'M-Cloud [Resumable]',
    '1fichier': '1Fichier [Direct]', streamtape: 'StreamTape',
    voe: 'VOE', filepress: 'FilePress', megaup: 'MegaUp',
    multiup: 'MultiUp', uploadflix: 'UploadFlix', r2: 'Direct Server [R2]',
  };
  return map[server] || server;
}

function _parseMeta(html, fallbackId) {
  const meta = { filename: fallbackId };
  const title = html.match(/<h1[^>]*class=["'][^"']*entry-title[^"']*["'][^>]*>([^<]{5,300})<\/h1>/i)
             || html.match(/<title[^>]*>([^<]{5,200})<\/title>/i)
             || html.match(/<h1[^>]*>([^<]{5,200})<\/h1>/i);
  if (title) meta.title = title[1].trim().replace(/\s*[-|]\s*[^-|]+$/, '').trim();
  return meta;
}

function _priority(server) {
  const p = {
    r2: 0, cdn: 0, fastdl: 1, pixeldrain: 2, gofile: 3, gdflix: 4,
    hubcloud: 5, hubdrive: 6, multicloud: 7, drivehub: 8, mcloud: 9,
    gdrive: 10, mega: 11, mediafire: 12, streamtape: 13, voe: 14,
    '1fichier': 15, vikingfile: 16, buzzheavier: 17, fuckingfast: 18,
    filepress: 19, megaup: 20, multiup: 21, uploadflix: 22, direct: 50,
  };
  return p[server] ?? 30;
}

module.exports = new MobileJSR();
