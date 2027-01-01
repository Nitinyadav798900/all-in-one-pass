'use strict';

const BaseSite = require('../site-base');
const { rawGet, rawPost, sleep, CookieJar } = require('../http');
const https = require('https');

class GDFlix extends BaseSite {
  constructor() {
    super();
    this.name    = 'GDFlix';
    this.id      = 'gdflix';
    this.version = '5.2.0';
    this.domains = [
      'gdflix.io',
      'new1.gdflix.io',  'new2.gdflix.io',  'new3.gdflix.io', 'gdflix.cptn5dwrip.workers.dev', 'gdrex.buzz',
      'new4.gdflix.io',  'new5.gdflix.io',  'new6.gdflix.io',
      'new7.gdflix.io',  'new8.gdflix.io',  'new9.gdflix.io',
      'new10.gdflix.io', 'new11.gdflix.io', 'new12.gdflix.io',
      'new13.gdflix.io', 'new14.gdflix.io', 'new15.gdflix.io',
      'gdflix.lol', 'gdflix.mom', 'gdflix.dad', 'gdflix.sbs', 'gdflix.vip', 'gdflix.app', 'gdflix.dev', 'only-apis.com', 'dl.fastdlserver.site',
    ];
  }

  extract(url) {
    const u     = new URL(url);
    const match = u.pathname.match(/\/file\/([a-zA-Z0-9_-]+)/);
    if (!match) throw new Error(`GDFlix: URL se ID nahi mila — ${url}`);
    return { id: match[1], host: u.hostname };
  }

  async bypass(url) {
    const { id, host } = this.extract(url);
    const hostList = [host, ...this.domains.filter(d => d !== host)];

    for (const tryHost of hostList) {
      try {
        console.log(`[gdflix] trying host: ${tryHost}`);
        const result = await this._bypassHost(id, tryHost);
        if (result && result.servers.length > 0) return result;
      } catch (e) {
        console.warn(`[gdflix] host ${tryHost} failed: ${e.message}`);
      }
    }

    throw new Error('GDFlix: sab hosts fail ho gaye — CF protection active');
  }

  async _bypassHost(id, host) {
    const jar = new CookieJar();
    const UA  = _randomUA();

    // ── Step 1: Root warm-up ─────────────────────────────────────────
    try {
      await rawGet(`https://${host}/`, {
        jar,
        headers        : _headers(UA, null, 'none', 'navigate'),
        followRedirects: true,
        timeout        : 15000,
      });
      await sleep(800 + Math.random() * 600);
    } catch (e) {
      console.warn(`[gdflix] root warmup failed: ${e.message}`);
    }

    // ── Step 2: File page load ───────────────────────────────────────
    const fileUrl = `https://${host}/file/${id}`;
    const page    = await rawGet(fileUrl, {
      jar,
      headers        : _headers(UA, `https://${host}/`, 'same-origin', 'navigate'),
      followRedirects: true,
      timeout        : 25000,
    });

    if (page.status === 403) throw new Error(`GDFlix: 403 on ${host}`);
    if (page.status === 404) throw new Error(`GDFlix: 404 — file not found`);
    if (page.status >= 400)  throw new Error(`GDFlix: HTTP ${page.status}`);

    const html = _decodeHtml(page.body || '');
    if (html.length < 500) throw new Error(`GDFlix: page too short — ${html.length} bytes`);

    const meta = _parseMeta(html, id);

    // ── staticKey ────────────────────────────────────────────────────
    const staticKey =
      html.match(/formData\.append\(["']key["'],\s*["']([a-f0-9]{40})["']\)/)?.[1]  ||
      html.match(/var\s+key\s*=\s*["']([a-f0-9]{40})["']/)?.[1]                      ||
      html.match(/name=["']key["']\s+value=["']([a-f0-9]{40})["']/)?.[1]             ||
      html.match(/["']key["']\s*:\s*["']([a-f0-9]{40})["']/)?.[1]                    ||
      html.match(/data-key=["']([a-f0-9]{40})["']/)?.[1]                              ||
      html.match(/append\("key",\s*"([a-f0-9]{40})"\)/)?.[1]                          ||
      '0ae13449dc27736320b4b05d1d9adb1d8d8d3694';

    // ── action_token ─────────────────────────────────────────────────
    const actionToken =
      html.match(/name=["']action_token["']\s+value=["']([^"']+)["']/)?.[1]         ||
      html.match(/["']action_token["']\s*:\s*["']([^"']{10,})["']/)?.[1]             ||
      html.match(/action_token['"]\s*,\s*['"]([^'"]{10,})['"]/)?.[1]                 ||
      html.match(/var\s+action_token\s*=\s*["']([^"']+)["']/)?.[1]                   ||
      html.match(/cf_token\s*=\s*["']([^"']+)["']/)?.[1]                              ||
      '';

    console.log(`[gdflix] host=${host} id=${id} key=${staticKey} token=${actionToken ? actionToken.slice(0,8)+'...' : 'EMPTY'}`);

    // ── Step 3: Visible links ────────────────────────────────────────
    const serverLinks = _extractAllLinks(html, host);
    console.log(`[gdflix] visible links: ${serverLinks.length}`);
    serverLinks.forEach(l => console.log(`  → [${l.type}] ${l.label} :: ${l.url.slice(0, 90)}`));

    const finalServers = [];

    // ── Step 4: POST variants ────────────────────────────────────────
    const postVariants = [
      { action: 'original', key: staticKey, action_token: actionToken },
      { action: 'download', key: staticKey, action_token: actionToken },
      { action: 'direct',   key: staticKey, action_token: actionToken },
    ];

    for (const variant of postVariants) {
      try {
        await sleep(300 + Math.random() * 400);
        const postResult = await _postBypass(id, host, jar, UA, variant);
        if (postResult.length > 0) {
          finalServers.push(...postResult);
          console.log(`[gdflix] POST [${variant.action}]: ${postResult.length} links`);
          const hasReal = postResult.some(s =>
            !['telegram', 'direct-fallback', 'unknown'].includes(s.server)
          );
          if (hasReal) break;
        }
      } catch (e) {
        console.warn(`[gdflix] POST [${variant.action}] failed: ${e.message}`);
      }
    }

    // ── Step 5: Visible links chain ──────────────────────────────────
    for (const link of serverLinks) {
      if (finalServers.some(s => s.url === link.url)) continue;
      try {
        const servers = await _processLink(link, jar, UA, host);
        finalServers.push(...servers);
      } catch (e) {
        console.warn(`[gdflix] chain failed [${link.type}]: ${e.message}`);
        finalServers.push({ label: link.label, url: link.url, server: link.type, via: 'direct-fallback' });
      }
    }

    // ── Step 6: JS scan fallback ─────────────────────────────────────
    const hasRealServer = finalServers.some(s =>
      !['telegram', 'direct-fallback', 'unknown'].includes(s.server)
    );

    if (!hasRealServer) {
      console.log('[gdflix] only telegram/fallback — trying JS extraction');
      const jsLinks = _extractJsLinks(html, host);
      console.log(`[gdflix] JS links: ${jsLinks.length}`);
      for (const link of jsLinks) {
        if (finalServers.some(s => s.url === link.url)) continue;
        try {
          const servers = await _processLink(link, jar, UA, host);
          finalServers.push(...servers);
        } catch {
          finalServers.push({ label: link.label, url: link.url, server: link.type, via: 'js-fallback' });
        }
      }
    }

    if (finalServers.length === 0)
      throw new Error(`GDFlix: koi server nahi mila on ${host}`);

    // Deduplicate
    const seen   = new Set();
    const unique = finalServers.filter(s => {
      if (!s.url || seen.has(s.url)) return false;
      seen.add(s.url);
      return true;
    });

    // Sort priority
    const priority = {
      instant: 0, r2: 1, busycdn: 1, mgt: 2, cloud: 3,
      pixeldrain: 4, gofile: 5, hubcloud: 6,
      gdrive: 7, mega: 8, mediafire: 9,
      telegram: 99,
    };
    unique.sort((a, b) => (priority[a.server] ?? 50) - (priority[b.server] ?? 50));

    console.log(`[gdflix] done — ${unique.length} unique servers`);
    return this._result(id, meta, unique);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
//  POST bypass
// ─────────────────────────────────────────────────────────────────────────────

async function _postBypass(fileId, host, jar, UA, { action, key, action_token }) {
  const form = new URLSearchParams();
  form.append('action',       action);
  form.append('key',          key);
  form.append('action_token', action_token);

  const res = await rawPost(`https://${host}/file/${fileId}`, {
    jar,
    headers: {
      'User-Agent'         : UA,
      'Content-Type'       : 'application/x-www-form-urlencoded',
      'x-token'            : host,
      'Referer'            : `https://${host}/file/${fileId}`,
      'Origin'             : `https://${host}`,
      'Accept'             : 'application/json, text/javascript, */*; q=0.01',
      'Accept-Language'    : 'en-US,en;q=0.9',
      'X-Requested-With'   : 'XMLHttpRequest',
      'Sec-Fetch-Dest'     : 'empty',
      'Sec-Fetch-Mode'     : 'cors',
      'Sec-Fetch-Site'     : 'same-origin',
      'sec-ch-ua'          : '"Chromium";v="124", "Google Chrome";v="124", "Not-A.Brand";v="99"',
      'sec-ch-ua-mobile'   : '?0',
      'sec-ch-ua-platform' : '"Windows"',
    },
    body   : form.toString(),
    timeout: 20000,
  });

  const bodyStr = typeof res.body === 'string' ? res.body : JSON.stringify(res.body || '');

  if (!bodyStr.trim().startsWith('{') && !bodyStr.trim().startsWith('[')) {
    const html    = _decodeHtml(bodyStr);
    const links   = _extractAllLinks(html, host);
    const jsLinks = _extractJsLinks(html, host);
    return [...links, ...jsLinks].map(l => ({ label: l.label, url: l.url, server: l.type, via: `post-html-${action}` }));
  }

  let json = null;
  try { json = JSON.parse(bodyStr); } catch { return []; }
  if (!json) return [];

  const servers       = [];
  const urlsToProcess = [];

  for (const field of ['url', 'visit_url', 'download_url', 'link', 'direct', 'file_url']) {
    const v = json[field];
    if (v && typeof v === 'string' && v.startsWith('http')) urlsToProcess.push(v);
  }

  if (Array.isArray(json.servers)) {
    for (const s of json.servers) {
      const u = s.url || s.link || s.href;
      if (u && u.startsWith('http')) urlsToProcess.push(u);
    }
  }

  for (const u of urlsToProcess) {
    const fakeLink = _classifyUrl(u);
    try {
      const chained = await _processLink(fakeLink, jar, UA, host);
      servers.push(...chained);
    } catch {
      servers.push({ label: fakeLink.label, url: u, server: fakeLink.type, via: `post-${action}` });
    }
  }

  return servers;
}

// ─────────────────────────────────────────────────────────────────────────────
//  _extractAllLinks
// ─────────────────────────────────────────────────────────────────────────────

function _extractAllLinks(html, host = '') {
  const links = [], seen = new Set();
  const push  = (type, url, label) => {
    if (!url || !url.startsWith('http') || seen.has(url)) return;
    seen.add(url);
    links.push({ type, url, label });
  };

  const abs = (path) => {
    if (!path) return null;
    if (path.startsWith('http')) return path;
    if (path.startsWith('/') && host) return `https://${host}${path}`;
    return null;
  };

  let m;

  // Instant DL
  const foxRe     = /href=["'](https?:\/\/generate\.foxcloud2\.workers\.dev\/[^\s"'<>]+)["']/gi;
  while ((m = foxRe.exec(html))     !== null) push('instant', m[1], 'Instant DL [10GBPS]');
  const busyRe    = /href=["'](https?:\/\/busycdn\.[^\s"'<>]+)["']/gi;
  while ((m = busyRe.exec(html))    !== null) push('instant', m[1], 'Instant DL [10GBPS]');
  const instadlRe = /href=["'](https?:\/\/[a-z0-9-]+\.instadl\.[^\s"'<>]+)["']/gi;
  while ((m = instadlRe.exec(html)) !== null) push('instant', m[1], 'Instant DL [10GBPS]');
  const workersRe = /href=["'](https?:\/\/[a-z0-9-]+\.workers\.dev\/\?url=[^\s"'<>]+)["']/gi;
  while ((m = workersRe.exec(html)) !== null) push('instant', m[1], 'Instant DL [Workers]');

  // R2
  const r2HrefRe = /href=["'](https?:\/\/pub-[a-f0-9]+\.r2\.dev\/[^\s"'<>]+)["']/gi;
  while ((m = r2HrefRe.exec(html)) !== null) push('r2', m[1], 'Cloud Download [R2]');
  const r2JsRe   = /(https?:\/\/pub-[a-f0-9]+\.r2\.dev\/[a-f0-9]+\?token=[0-9]+)/g;
  while ((m = r2JsRe.exec(html))   !== null) push('r2', m[1], 'Cloud Download [R2]');

  // Cloud / ZipDisk
  const cloudRelRe  = /href=["'](\/cloud\/[^\s"'<>]+)["']/gi;
  while ((m = cloudRelRe.exec(html))  !== null) { const u = abs(m[1]); if (u) push('cloud', u, 'Fast Cloud / ZipDisk'); }
  const cloudAbsRe  = /href=["'](https?:\/\/[^\s"'<>]+\/cloud\/[^\s"'<>]+)["']/gi;
  while ((m = cloudAbsRe.exec(html))  !== null) push('cloud', m[1], 'Fast Cloud / ZipDisk');
  const cflareRelRe = /href=["'](\/cflare\/[^\s"'<>]+)["']/gi;
  while ((m = cflareRelRe.exec(html)) !== null) { const u = abs(m[1]); if (u) push('cloud', u, 'Fast Cloud / Cflare'); }
  const cflareAbsRe = /href=["'](https?:\/\/[^\s"'<>]+\/cflare\/[^\s"'<>]+)["']/gi;
  while ((m = cflareAbsRe.exec(html)) !== null) push('cloud', m[1], 'Fast Cloud / Cflare');

  // MGT
  const boltRe    = /href=["'](https?:\/\/bolt\.indexserver\.shop\/[^\s"'<>]+)["']/gi;
  while ((m = boltRe.exec(html))    !== null) push('mgt', m[1], 'Direct Server [MGT]');
  const idxSubRe  = /href=["'](https?:\/\/[a-z0-9-]+\.indexserver\.shop\/[^\s"'<>]+)["']/gi;
  while ((m = idxSubRe.exec(html))  !== null) push('mgt', m[1], 'Direct Server [MGT]');
  const speedRe   = /href=["'](https?:\/\/[a-z0-9-]*speed-dl\.[^\s"'<>]+)["']/gi;
  while ((m = speedRe.exec(html))   !== null) push('mgt', m[1], 'Direct Server [MGT]');
  const mxgRe     = /href=["'](https?:\/\/[a-z0-9-]+\.mxgserver\.workers\.dev\/[^\s"'<>]+)["']/gi;
  while ((m = mxgRe.exec(html))     !== null) push('mgt', m[1], 'Direct Server [MGT]');
  const ocMgtRe   = /onclick=["'][^"']*(?:window\.open|location(?:\.href)?)\s*[=(]\s*['"]?(https?:\/\/[^'")\s]+)['"]?[^"']*["']/gi;
  while ((m = ocMgtRe.exec(html))   !== null) { const c = _classifyUrl(m[1]); if (c.type === 'mgt') push('mgt', m[1], 'Direct Server [MGT]'); }

  // PixelDrain
  const pdRe = /href=["'](https?:\/\/pixeldrain(?:\.dev|\.com)\/u\/[a-zA-Z0-9]+)["']/gi;
  while ((m = pdRe.exec(html)) !== null) push('pixeldrain', m[1], 'PixelDrain DL');

  // Telegram
  const tgRe = /href=["'](https?:\/\/filesgram\.xyz\/[^\s"'<>]+)["']/gi;
  while ((m = tgRe.exec(html)) !== null) push('telegram', m[1], 'Telegram File');

  // GoFile
  const gfRe        = /href=["'](https?:\/\/gofile\.io\/d\/[a-zA-Z0-9]+)["']/gi;
  while ((m = gfRe.exec(html))        !== null) push('gofile', m[1], 'GoFile Server');
  const gfxRe       = /href=["'](https?:\/\/goflix\.sbs\/[^\s"'<>]+)["']/gi;
  while ((m = gfxRe.exec(html))       !== null) push('gofile', m[1], 'GoFile [Multiup]');
  const multiupRelRe= /href=["'](\/realtime\/multiup\.php\?[^\s"'<>]+)["']/gi;
  while ((m = multiupRelRe.exec(html)) !== null) { const u = abs(m[1]); if (u) push('gofile', u, 'GoFile [Generate]'); }

  // HubCloud
  const hcRe = /href=["'](https?:\/\/hubcloud\.[a-z]+\/(?:drive|d|file)\/[a-zA-Z0-9_-]+)["']/gi;
  while ((m = hcRe.exec(html)) !== null) push('hubcloud', m[1], 'HubCloud Server');

  // Google Drive
  const gdRe = /href=["'](https?:\/\/drive\.google\.com\/[^\s"'<>]+)["']/gi;
  while ((m = gdRe.exec(html)) !== null) push('gdrive', m[1], 'Google Drive');

  // Mega
  const mgRe = /href=["'](https?:\/\/mega\.nz\/[^\s"'<>]+)["']/gi;
  while ((m = mgRe.exec(html)) !== null) push('mega', m[1], 'Mega.nz');

  // MediaFire
  const mfRe = /href=["'](https?:\/\/[^\s"'<>]*mediafire[^\s"'<>]+)["']/gi;
  while ((m = mfRe.exec(html)) !== null) push('mediafire', m[1], 'MediaFire');

  // BuzzHeavier
  const bzRe = /href=["'](https?:\/\/[^\s"'<>]*buzzheavier[^\s"'<>]+)["']/gi;
  while ((m = bzRe.exec(html)) !== null) push('buzzheavier', m[1], 'BuzzHeavier');

  // FuckingFast
  const ffRe = /href=["'](https?:\/\/fuckingfast\.net\/[^\s"'<>]+)["']/gi;
  while ((m = ffRe.exec(html)) !== null) push('fuckingfast', m[1], 'FuckingFast');

  // TeraBox
  const tbRe = /href=["'](https?:\/\/[^\s"'<>]*terabox[^\s"'<>]+)["']/gi;
  while ((m = tbRe.exec(html)) !== null) push('terabox', m[1], 'TeraBox');

  // 1Fichier
  const ofRe = /href=["'](https?:\/\/1fichier\.com\/[^\s"'<>]+)["']/gi;
  while ((m = ofRe.exec(html)) !== null) push('1fichier', m[1], '1Fichier');

  // OneDrive
  const odRe = /href=["'](https?:\/\/1drv\.ms\/[^\s"'<>]+|https?:\/\/onedrive\.live[^\s"'<>]+)["']/gi;
  while ((m = odRe.exec(html)) !== null) push('onedrive', m[1], 'OneDrive');

  // Dropbox
  const dboxRe = /href=["'](https?:\/\/[^\s"'<>]*dropbox\.com[^\s"'<>]+)["']/gi;
  while ((m = dboxRe.exec(html)) !== null) push('dropbox', m[1], 'Dropbox');

  return links;
}

// ─────────────────────────────────────────────────────────────────────────────
//  _extractJsLinks
// ─────────────────────────────────────────────────────────────────────────────

function _extractJsLinks(html, host = '') {
  const links = [], seen = new Set();
  const push  = (type, url, label) => {
    if (!url || !url.startsWith('http') || seen.has(url)) return;
    seen.add(url);
    links.push({ type, url, label });
  };

  const abs = (path) => {
    if (!path) return null;
    if (path.startsWith('http')) return path;
    if (path.startsWith('/') && host) return `https://${host}${path}`;
    return null;
  };

  let m;

  const winRe = /window\.(?:open|location(?:\.href)?)\s*[=(]\s*["'](https?:\/\/[^"']+)["']/g;
  while ((m = winRe.exec(html)) !== null) { const c = _classifyUrl(m[1]); push(c.type, m[1], c.label); }

  const fetchRe = /(?:fetch|url)\s*[:(]\s*["'](https?:\/\/[^"']+)["']/g;
  while ((m = fetchRe.exec(html)) !== null) { const c = _classifyUrl(m[1]); push(c.type, m[1], c.label); }

  const varRe = /(?:var|const|let)\s+\w+\s*=\s*["'](https?:\/\/[^"']{20,})["']/g;
  while ((m = varRe.exec(html)) !== null) {
    const u = m[1];
    if (
      u.includes('cdn') || u.includes('r2') || u.includes('download') ||
      u.includes('busycdn') || u.includes('token') || u.includes('.mkv') ||
      u.includes('.mp4') || u.includes('pixeldrain') || u.includes('gofile') ||
      u.includes('workers.dev') || u.includes('indexserver') || u.includes('foxcloud') ||
      u.includes('bolt.') || u.includes('speed-dl') || u.includes('mxgserver')
    ) { const c = _classifyUrl(u); push(c.type, u, c.label); }
  }

  const dataRe = /data-(?:url|href|link|src)=["'](https?:\/\/[^"']+)["']/g;
  while ((m = dataRe.exec(html)) !== null) { const c = _classifyUrl(m[1]); push(c.type, m[1], c.label); }

  const actionRe = /action=["']([^"']+)["']/g;
  while ((m = actionRe.exec(html)) !== null) { const u = abs(m[1]); if (u) { const c = _classifyUrl(u); push(c.type, u, c.label); } }

  const foxJsRe   = /(https?:\/\/generate\.foxcloud2\.workers\.dev\/\?url=[^\s"'<>]+)/g;
  while ((m = foxJsRe.exec(html))   !== null) push('instant', m[1], 'Instant DL [10GBPS]');
  const boltJsRe  = /(https?:\/\/bolt\.indexserver\.shop\/[^\s"'<>]+)/g;
  while ((m = boltJsRe.exec(html))  !== null) push('mgt', m[1], 'Direct Server [MGT]');
  const idxJsRe   = /(https?:\/\/[a-z0-9-]+\.indexserver\.shop\/[^\s"'<>]+)/g;
  while ((m = idxJsRe.exec(html))   !== null) push('mgt', m[1], 'Direct Server [MGT]');
  const speedJsRe = /(https?:\/\/[a-z0-9-]*speed-dl\.[^\s"'<>]+)/g;
  while ((m = speedJsRe.exec(html)) !== null) push('mgt', m[1], 'Direct Server [MGT]');

  return links;
}

// ─────────────────────────────────────────────────────────────────────────────
//  Link dispatcher
// ─────────────────────────────────────────────────────────────────────────────

async function _processLink(link, jar, UA, gdflixHost) {
  switch (link.type) {
    case 'instant':     return _chainInstantDL(link.url, jar, UA, gdflixHost);
    case 'r2':          return _chainR2(link.url);
    case 'cloud':       return _chainCloud(link.url, jar, UA, gdflixHost);
    case 'mgt':         return _chainMGT(link.url, jar, UA, gdflixHost);
    case 'pixeldrain':  return _chainPixelDrain(link.url);
    case 'telegram':    return _chainTelegram(link.url, jar, UA);
    case 'gofile':      return _chainGoFile(link.url);
    case 'hubcloud':    return _chainHubCloud(link.url, jar, UA);
    case 'gdrive':      return _chainGDrive(link.url, jar, UA);
    case 'mega':        return [{ label: link.label, url: link.url, server: 'mega',        via: 'direct', note: 'AES-128-CTR encrypted — use mega-cmd or megadl CLI' }];
    case 'mediafire':   return _chainMediaFire(link.url, jar, UA);
    case 'buzzheavier': return _chainBuzzHeavier(link.url, jar, UA);
    case 'fuckingfast': return _chainFuckingFast(link.url, jar, UA);
    case 'terabox':     return _chainTeraBox(link.url, jar, UA);
    case 'onedrive':    return _chainOneDrive(link.url, jar, UA);
    case '1fichier':    return [{ label: link.label, url: link.url, server: '1fichier',    via: 'direct', note: 'login/captcha gate — open in browser' }];
    case 'dropbox':     return _chainDropbox(link.url);
    default:
      return [{ label: link.label, url: link.url, server: link.type, via: 'direct' }];
  }
}

// ─────────────────────────────────────────────────────────────────────────────
//  Chain: Instant DL / BusyCDN / FoxCloud2
//  Final: https://busycdn.com/dl/<token>/<file>  OR  CDN binary URL
// ─────────────────────────────────────────────────────────────────────────────

async function _chainInstantDL(url, jar, UA, gdflixHost) {
  // workers.dev ?url= param — decode karo
  try {
    const qUrl = new URL(url).searchParams.get('url');
    if (qUrl) {
      const decoded = decodeURIComponent(qUrl);
      // If decoded URL is itself a workers proxy, follow again
      if (decoded.includes('workers.dev') || decoded.includes('busycdn') || decoded.includes('foxcloud')) {
        return _chainInstantDL(decoded, jar, UA, gdflixHost);
      }
      return [{ label: 'Instant DL [10GBPS]', url: decoded, server: 'busycdn', via: 'workers-param-decode' }];
    }
  } catch {}

  try {
    const res      = await rawGet(url, {
      jar,
      headers        : _headers(UA, `https://${gdflixHost}/`),
      followRedirects: true,
      timeout        : 20000,
    });
    const finalUrl = res.finalUrl || url;

    // Final URL is binary CDN
    if (
      finalUrl !== url &&
      !finalUrl.includes('instadl') &&
      !finalUrl.includes('busycdn') &&
      !finalUrl.includes('foxcloud') &&
      !finalUrl.includes('workers.dev')
    ) {
      return [{ label: 'Instant DL [10GBPS]', url: finalUrl, server: 'busycdn', via: 'instadl-redirect-final' }];
    }

    // Parse page for real links
    const html  = _decodeHtml(res.body || '');

    // Direct download link in page
    const dlM = html.match(/href=["'](https?:\/\/[^"']+\.(?:mkv|mp4|avi|zip|rar|mov|ts|m2ts)[^"']*)["']/i);
    if (dlM) return [{ label: 'Instant DL [10GBPS]', url: dlM[1], server: 'busycdn', via: 'instadl-binary-href' }];

    // R2 direct
    const r2M = html.match(/href=["'](https?:\/\/pub-[a-f0-9]+\.r2\.dev\/[^"']+)["']/i);
    if (r2M) return [{ label: 'Instant DL [10GBPS]', url: r2M[1], server: 'r2', via: 'instadl-r2' }];

    const links = _extractAllLinks(html, gdflixHost);
    if (links.length > 0) return links.map(l => ({ label: l.label, url: l.url, server: l.type, via: 'instadl-page' }));
  } catch (e) {
    console.warn(`[gdflix] _chainInstantDL failed: ${e.message}`);
  }

  return [{ label: 'Instant DL [10GBPS]', url, server: 'busycdn', via: 'instadl-direct' }];
}

// ─────────────────────────────────────────────────────────────────────────────
//  Chain: R2 Public Bucket
//  Final: https://pub-<hex>.r2.dev/<id>?token=<ts>  — direct, no further chain
// ─────────────────────────────────────────────────────────────────────────────

async function _chainR2(url) {
  // R2 URLs with token are already final — verify token not expired
  try {
    const u     = new URL(url);
    const token = u.searchParams.get('token');
    if (token) {
      const expiry = parseInt(token, 10);
      if (expiry && expiry < Math.floor(Date.now() / 1000)) {
        console.warn('[gdflix] R2 token expired — returning as-is, may need refresh');
      }
    }
  } catch {}
  return [{ label: 'Cloud Download [R2]', url, server: 'r2', via: 'r2-direct' }];
}

// ─────────────────────────────────────────────────────────────────────────────
//  Chain: Cloud / ZipDisk / Cflare
//  Final: https://zipdisk.net/dl/<id>/<file>  OR  R2 URL
// ─────────────────────────────────────────────────────────────────────────────

async function _chainCloud(url, jar, UA, gdflixHost) {
  try {
    const res      = await rawGet(url, {
      jar,
      headers        : _headers(UA, `https://${gdflixHost}/`),
      followRedirects: true,
      timeout        : 20000,
    });
    const finalUrl = res.finalUrl || url;

    // Redirect to external = final
    if (finalUrl !== url && !finalUrl.includes(gdflixHost)) {
      return [{ label: 'Fast Cloud / ZipDisk', url: finalUrl, server: 'cloud', via: 'cloud-redirect-final' }];
    }

    const html = _decodeHtml(res.body || '');

    // Binary file href
    const binM = html.match(/href=["'](https?:\/\/[^"']+\.(?:mkv|mp4|avi|zip|rar)[^"']*)["']/i);
    if (binM) return [{ label: 'Fast Cloud / ZipDisk', url: binM[1], server: 'cloud', via: 'cloud-binary' }];

    // R2
    const r2M = html.match(/href=["'](https?:\/\/pub-[a-f0-9]+\.r2\.dev\/[^"']+)["']/i);
    if (r2M) return [{ label: 'Fast Cloud / ZipDisk', url: r2M[1], server: 'r2', via: 'cloud-r2' }];

    // CDN href
    const cdnM = html.match(/href=["'](https?:\/\/[^"']*(?:cdn|dl|download)[^"']*(?:\.mkv|\.mp4|\.zip|token=)[^"']*)["']/i);
    if (cdnM) return [{ label: 'Fast Cloud / ZipDisk', url: cdnM[1], server: 'cloud', via: 'cloud-cdn' }];

    // iframe src
    const iframeM = html.match(/<iframe[^>]+src=["'](https?:\/\/[^"']+)["']/i);
    if (iframeM) return [{ label: 'Fast Cloud / ZipDisk', url: iframeM[1], server: 'cloud', via: 'cloud-iframe' }];
  } catch (e) {
    console.warn(`[gdflix] _chainCloud failed: ${e.message}`);
  }

  return [{ label: 'Fast Cloud / ZipDisk', url, server: 'cloud', via: 'cloud-direct' }];
}

// ─────────────────────────────────────────────────────────────────────────────
//  Chain: MGT / bolt.indexserver
//  Final: https://<mgt>.indexserver.shop/dl/<id>/<file>  OR  R2
// ─────────────────────────────────────────────────────────────────────────────

async function _chainMGT(url, jar, UA, gdflixHost) {
  // workers.dev ?url= decode
  try {
    const qUrl = new URL(url).searchParams.get('url');
    if (qUrl) {
      const decoded = decodeURIComponent(qUrl);
      return [{ label: 'Direct Server [MGT]', url: decoded, server: 'mgt', via: 'mgt-workers-decode' }];
    }
  } catch {}

  // Pass 1: GET
  try {
    const res      = await rawGet(url, {
      jar,
      headers        : { ..._headers(UA, `https://${gdflixHost}/`), 'Accept': 'text/html,application/xhtml+xml,*/*' },
      followRedirects: true,
      timeout        : 20000,
    });
    const finalUrl = res.finalUrl || url;
    const html     = _decodeHtml(res.body || '');

    // Redirect to external binary
    if (
      finalUrl !== url &&
      !finalUrl.includes('indexserver') &&
      !finalUrl.includes('mxgserver') &&
      !finalUrl.includes('speed-dl') &&
      finalUrl.startsWith('http')
    ) {
      return [{ label: 'Direct Server [MGT]', url: finalUrl, server: 'mgt', via: 'mgt-redirect-final' }];
    }

    // Page parse — 8 patterns
    const found = _mgtExtractFromPage(html, finalUrl, gdflixHost);
    if (found.length > 0) return found;

    // bolt.indexserver POST
    if (url.includes('indexserver') || url.includes('bolt.')) {
      const postResult = await _mgtBoltPost(url, jar, UA, gdflixHost);
      if (postResult.length > 0) return postResult;
    }
  } catch (e) {
    console.warn(`[gdflix] _chainMGT pass1 failed: ${e.message}`);
  }

  // Pass 2: HEAD
  try {
    const head = await rawGet(url, {
      jar,
      headers        : _headers(UA, `https://${gdflixHost}/`),
      followRedirects: true,
      timeout        : 10000,
      method         : 'HEAD',
    });
    const ct  = (head.headers?.['content-type'] || '').toLowerCase();
    const loc = head.headers?.['location'] || head.finalUrl;
    if (ct.includes('video') || ct.includes('octet-stream') || ct.includes('binary')) {
      return [{ label: 'Direct Server [MGT]', url: loc || url, server: 'mgt', via: 'mgt-head-binary' }];
    }
    if (loc && loc !== url) {
      return [{ label: 'Direct Server [MGT]', url: loc, server: 'mgt', via: 'mgt-head-redirect' }];
    }
  } catch {}

  return [{ label: 'Direct Server [MGT]', url, server: 'mgt', via: 'mgt-direct' }];
}

function _mgtExtractFromPage(html, pageUrl, gdflixHost) {
  const results = [], seen = new Set();
  const push    = (url, via) => {
    if (!url || !url.startsWith('http') || seen.has(url)) return;
    seen.add(url);
    results.push({ label: 'Direct Server [MGT]', url, server: 'mgt', via });
  };
  let m;

  const binRe   = /href=["'](https?:\/\/[^"']+\.(?:mkv|mp4|avi|zip|rar|mov|ts|m2ts)[^"']*?)["']/gi;
  while ((m = binRe.exec(html))   !== null) push(m[1], 'mgt-binary-href');
  const r2Re    = /href=["'](https?:\/\/pub-[a-f0-9]+\.r2\.dev\/[^"']+)["']/gi;
  while ((m = r2Re.exec(html))    !== null) push(m[1], 'mgt-r2-href');
  const wkRe    = /href=["'](https?:\/\/[a-z0-9-]+\.workers\.dev\/[^"']+)["']/gi;
  while ((m = wkRe.exec(html))    !== null) push(m[1], 'mgt-workers-href');
  const winRe   = /window\.(?:open|location(?:\.href)?)\s*[=(]\s*["'](https?:\/\/[^"']+)["']/g;
  while ((m = winRe.exec(html))   !== null) {
    const c = _classifyUrl(m[1]);
    if (['mgt','r2','instant','cloud'].includes(c.type) || m[1].includes('download')) push(m[1], 'mgt-window-js');
  }
  const ocRe    = /onclick=["'][^"']*["'](https?:\/\/[^"']+)["'][^"']*["']/g;
  while ((m = ocRe.exec(html))    !== null) push(m[1], 'mgt-onclick');
  const duRe    = /data-(?:url|href|link)=["'](https?:\/\/[^"']+)["']/g;
  while ((m = duRe.exec(html))    !== null) { const c = _classifyUrl(m[1]); if (!['telegram','mega','gdrive'].includes(c.type)) push(m[1], 'mgt-data-attr'); }
  const fetchRe = /(?:fetch|url)\s*[:(]\s*["'](https?:\/\/[^"']{20,})["']/g;
  while ((m = fetchRe.exec(html)) !== null) { if (m[1].includes('cdn') || m[1].includes('download') || m[1].includes('r2')) push(m[1], 'mgt-fetch-js'); }
  const varRe   = /(?:var|const|let)\s+\w+\s*=\s*["'](https?:\/\/[^"']{30,})["']/g;
  while ((m = varRe.exec(html))   !== null) {
    const u = m[1];
    if (u.includes('cdn') || u.includes('r2') || u.includes('download') || u.includes('token') || u.includes('.mkv') || u.includes('.mp4') || u.includes('indexserver') || u.includes('mxgserver'))
      push(u, 'mgt-var-js');
  }

  return results;
}

async function _mgtBoltPost(url, jar, UA, gdflixHost) {
  const parsedHost = new URL(url).hostname;
  let pageHtml = '', pageToken = '', fileKey = '', actionToken = '';

  try {
    const r = await rawGet(url, {
      jar,
      headers: _headers(UA, `https://${gdflixHost}/`, 'cross-site', 'navigate'),
      timeout: 15000,
    });
    pageHtml    = _decodeHtml(r.body || '');
    pageToken   = pageHtml.match(/name=["']_token["']\s+value=["']([^"']+)["']/)?.[1]       || '';
    fileKey     = pageHtml.match(/name=["']key["']\s+value=["']([^"']+)["']/)?.[1]          || '';
    actionToken = pageHtml.match(/name=["']action_token["']\s+value=["']([^"']+)["']/)?.[1] || '';
    if (!fileKey)     fileKey     = pageHtml.match(/var\s+key\s*=\s*["']([^"']+)["']/)?.[1]          || '';
    if (!actionToken) actionToken = pageHtml.match(/var\s+action_token\s*=\s*["']([^"']+)["']/)?.[1] || '';
    console.log(`[gdflix] bolt tokens: _token=${pageToken?'found':'empty'} key=${fileKey?fileKey.slice(0,8)+'...':'empty'}`);
  } catch (e) {
    console.warn(`[gdflix] bolt GET failed: ${e.message}`);
    return [];
  }

  const variants = [
    { action: 'download', _token: pageToken, key: fileKey, action_token: actionToken },
    { action: 'original', _token: pageToken, key: fileKey, action_token: actionToken },
    { action: 'direct',   _token: pageToken, key: fileKey },
    { action: 'download', key: fileKey },
  ];

  for (const body of variants) {
    const cleanBody = Object.fromEntries(Object.entries(body).filter(([, v]) => v !== '' && v !== undefined));
    try {
      await sleep(400 + Math.random() * 300);
      const res = await rawPost(url, {
        jar,
        headers: {
          'User-Agent'      : UA,
          'Content-Type'    : 'application/x-www-form-urlencoded',
          'Referer'         : url,
          'Origin'          : `https://${parsedHost}`,
          'X-Requested-With': 'XMLHttpRequest',
          'Accept'          : 'application/json, text/html, */*',
          'Sec-Fetch-Site'  : 'same-origin',
          'Sec-Fetch-Mode'  : 'cors',
          'Sec-Fetch-Dest'  : 'empty',
        },
        body   : new URLSearchParams(cleanBody).toString(),
        timeout: 20000,
      });

      const bodyStr = typeof res.body === 'string' ? res.body : JSON.stringify(res.body || '');

      if (bodyStr.trim().startsWith('{') || bodyStr.trim().startsWith('[')) {
        let json = null;
        try { json = JSON.parse(bodyStr); } catch { continue; }
        for (const field of ['url', 'download_url', 'direct', 'link', 'visit_url', 'file_url', 'href']) {
          const v = json?.[field];
          if (v && typeof v === 'string' && v.startsWith('http')) {
            return [{ label: 'Direct Server [MGT]', url: v, server: 'mgt', via: `bolt-json-${cleanBody.action}` }];
          }
        }
      }

      const html  = _decodeHtml(bodyStr);
      const found = _mgtExtractFromPage(html, url, gdflixHost);
      if (found.length > 0) return found;

      const loc = res.headers?.['location'] || res.finalUrl;
      if (loc && loc !== url && loc.startsWith('http')) {
        return [{ label: 'Direct Server [MGT]', url: loc, server: 'mgt', via: `bolt-redirect-${cleanBody.action}` }];
      }
    } catch (e) {
      console.warn(`[gdflix] bolt POST [${cleanBody.action}] failed: ${e.message}`);
    }
  }

  return [];
}

// ─────────────────────────────────────────────────────────────────────────────
//  Chain: PixelDrain
//  Final: https://pixeldrain.com/api/file/<ID>?download
// ─────────────────────────────────────────────────────────────────────────────

async function _chainPixelDrain(url) {
  const id = url.match(/\/u\/([a-zA-Z0-9]+)/)?.[1];
  if (!id) return [{ label: 'PixelDrain', url, server: 'pixeldrain', via: 'direct' }];
  return [{
    label : 'PixelDrain [Direct API]',
    url   : `https://pixeldrain.com/api/file/${id}?download`,
    server: 'pixeldrain',
    via   : 'pixeldrain-api',
  }];
}

// ─────────────────────────────────────────────────────────────────────────────
//  Chain: Telegram / FileGram
//  Final: filesgram.xyz proxy URL (streams from TG CDN)
// ─────────────────────────────────────────────────────────────────────────────

async function _chainTelegram(url, jar, UA) {
  try {
    const res      = await rawGet(url, {
      jar,
      headers        : { 'User-Agent': UA, 'Referer': 'https://filesgram.xyz/' },
      followRedirects: true,
      timeout        : 15000,
    });
    const finalUrl = res.finalUrl || url;

    // If redirected to actual TG CDN
    if (finalUrl !== url && finalUrl.includes('cdn.telegram.org')) {
      return [{ label: 'Telegram CDN [Direct]', url: finalUrl, server: 'telegram', via: 'telegram-cdn-redirect' }];
    }

    // Parse page for stream URL
    const html   = _decodeHtml(res.body || '');
    const streamM = html.match(/href=["'](https?:\/\/cdn[0-9]*\.telegram\.org\/[^"']+)["']/i);
    if (streamM) return [{ label: 'Telegram CDN [Direct]', url: streamM[1], server: 'telegram', via: 'telegram-cdn-href' }];

    const dlM = html.match(/<a[^>]+download[^>]+href=["'](https?:\/\/[^"']+)["']/i);
    if (dlM) return [{ label: 'Telegram File', url: dlM[1], server: 'telegram', via: 'telegram-dl-attr' }];
  } catch (e) {
    console.warn(`[gdflix] _chainTelegram failed: ${e.message}`);
  }

  return [{ label: 'Telegram File', url, server: 'telegram', via: 'filesgram-proxy', note: 'streams from TG CDN via proxy' }];
}

// ─────────────────────────────────────────────────────────────────────────────
//  Chain: GoFile
//  Final: https://cdn<N>.gofile.io/download/<ts>/<id>/<file>
// ─────────────────────────────────────────────────────────────────────────────

async function _chainGoFile(url) {
  if (url.includes('/realtime/multiup.php')) {
    try {
      const res      = await rawGet(url, { followRedirects: true, timeout: 20000 });
      const html     = _decodeHtml(res.body || '');
      const finalUrl = res.finalUrl || url;
      if (finalUrl.includes('gofile.io/d/')) return _chainGoFile(finalUrl);
      const gfM = html.match(/href=["'](https?:\/\/gofile\.io\/d\/[a-zA-Z0-9]+)["']/i);
      if (gfM) return _chainGoFile(gfM[1]);
      return [{ label: 'GoFile [Generate]', url: finalUrl || url, server: 'gofile', via: 'multiup-redirect' }];
    } catch {
      return [{ label: 'GoFile [Generate]', url, server: 'gofile', via: 'multiup-direct' }];
    }
  }

  let id = url.match(/\/d\/([a-zA-Z0-9]+)/)?.[1];
  if (!id) {
    try {
      const res = await rawGet(url, { followRedirects: true, timeout: 10000 });
      const html = res.body || '';
      id = html.match(/gofile\.io\/d\/([a-zA-Z0-9]+)/)?.[1]
        || (res.finalUrl || '').match(/\/d\/([a-zA-Z0-9]+)/)?.[1];
    } catch {}
  }
  if (!id) throw new Error(`GoFile: ID not found — ${url}`);

  // Get guest token
  const tokenRaw = await new Promise((resolve, reject) => {
    const req = https.request({
      hostname: 'api.gofile.io', path: '/accounts', method: 'POST',
      headers : { 'Content-Type': 'application/json', 'Content-Length': '2', 'Origin': 'https://gofile.io', 'Referer': 'https://gofile.io/' },
      timeout : 12000,
    }, res => { let raw = ''; res.on('data', c => raw += c); res.on('end', () => resolve(raw)); });
    req.on('error', reject); req.write('{}'); req.end();
  });

  const tokenJson = JSON.parse(tokenRaw);
  if (tokenJson.status !== 'ok') throw new Error('GoFile: token request failed');
  const token = tokenJson.data.token;

  const r    = await rawGet(
    `https://api.gofile.io/contents/${id}?wt=4fd6sg89d7s6&cache=true&token=${token}`,
    { headers: { 'Referer': 'https://gofile.io/', 'Accept': 'application/json', 'Cookie': `accountToken=${token}` }, timeout: 12000 }
  );
  const json = JSON.parse(r.body);
  if (json.status !== 'ok') throw new Error(`GoFile: API returned ${json.status}`);

  const servers  = [];
  const children = json.data?.children ? Object.values(json.data.children) : [json.data];

  for (const child of children) {
    if (child.type !== 'file') continue;
    const dlUrl = child.link || child.directLink;
    if (dlUrl) {
      servers.push({
        label  : `[GF] ${child.name || 'GoFile'}`,
        url    : dlUrl,
        server : 'gofile',
        size   : child.size ? _fmtSize(child.size) : undefined,
        via    : 'gofile-api',
        headers: { 'Cookie': `accountToken=${token}` },
      });
    }
  }

  if (servers.length === 0) throw new Error('GoFile: no files in content');
  return servers;
}

// ─────────────────────────────────────────────────────────────────────────────
//  Chain: HubCloud
//  Final: https://<bucket>.r2.cloudflarestorage.com/<file>?X-Amz-*
// ─────────────────────────────────────────────────────────────────────────────

async function _chainHubCloud(url, jar, UA) {
  let id = null;
  for (const p of [/\/(?:drive|d)\/([a-zA-Z0-9_-]+)/, /\/file\/([a-zA-Z0-9_-]+)/]) {
    const m = url.match(p);
    if (m) { id = m[1]; break; }
  }
  if (!id) throw new Error('HubCloud: ID not found');

  const HOSTS = ['hubcloud.mov','hubcloud.cx','hubcloud.in','hubcloud.pw','hubcloud.fans'];
  let html1 = null, url1 = null;

  for (const h of HOSTS) {
    try {
      const r = await rawGet(`https://${h}/drive/${id}`, {
        headers: { 'User-Agent': UA, 'Referer': 'https://www.google.com/' },
        timeout: 12000,
      });
      if (r.status === 200 && r.body.length > 500) {
        html1 = _decodeHtml(r.body);
        url1  = r.finalUrl || `https://${h}/drive/${id}`;
        break;
      }
    } catch {}
  }
  if (!html1) throw new Error('HubCloud: page not reachable');

  const tokenUrl =
    html1.match(/href=["'](https:\/\/gamerxyt\.com[^"']+)["']/i)?.[1] ||
    html1.match(/(https?:\/\/gamerxyt\.com\/[^\s"'<>]+)/i)?.[1];
  if (!tokenUrl) throw new Error('HubCloud: gamerxyt token URL not found');

  await sleep(2600);

  const r2      = await rawGet(tokenUrl, {
    headers: { 'User-Agent': UA, 'Referer': url1 },
    timeout: 15000,
  });
  const servers = _parseHubCloudPage(_decodeHtml(r2.body));
  if (servers.length === 0) throw new Error('HubCloud: no links on final page');
  return servers.map(s => ({ ...s, label: `[HC] ${s.label}`, via: 'hubcloud' }));
}

function _parseHubCloudPage(html) {
  const links = [], seen = new Set();
  const push  = (label, url, server) => {
    if (!url || !url.startsWith('http') || seen.has(url)) return;
    seen.add(url);
    links.push({ label, url, server });
  };
  let m;

  // R2 CloudFlare storage — final signed URL
  const r2Re = /href=["'](https:\/\/[a-z0-9-]+\.r2\.cloudflarestorage\.com\/[^"']+)["']/gi;
  while ((m = r2Re.exec(html))  !== null) push('Direct Server [R2]', m[1], 'r2');

  // 10Gbps gpdl
  const gpRe = /href=["'](https:\/\/gpdl\.hubcloud[^"']+)["']/gi;
  while ((m = gpRe.exec(html))  !== null) push('10Gbps Server', m[1], '10gbps');

  // PixelDrain via JS var
  const pxJs = html.match(/var\s+pxl\s*=\s*["'](https?:\/\/pixeldrain[^"']+)["']/);
  if (pxJs) push('PixelDrain', pxJs[1], 'pixeldrain');

  // PixelDrain href
  const pxRe = /href=["'](https?:\/\/pixeldrain[^"']+)["']/gi;
  while ((m = pxRe.exec(html))  !== null) push('PixelDrain', m[1], 'pixeldrain');

  // FuckingFast
  const ffRe = /href=["'](https:\/\/fuckingfast\.net\/[^"']+)["']/gi;
  while ((m = ffRe.exec(html))  !== null) push('FuckingFast', m[1], 'fuckingfast');

  return links;
}

// ─────────────────────────────────────────────────────────────────────────────
//  Chain: Google Drive
//  Final: https://drive.google.com/uc?id=<ID>&export=download
// ─────────────────────────────────────────────────────────────────────────────

async function _chainGDrive(url, jar, UA) {
  // Extract file ID
  const id =
    url.match(/\/file\/d\/([a-zA-Z0-9_-]+)/)?.[1] ||
    url.match(/[?&]id=([a-zA-Z0-9_-]+)/)?.[1]     ||
    url.match(/\/d\/([a-zA-Z0-9_-]+)/)?.[1];

  if (!id) return [{ label: 'Google Drive', url, server: 'gdrive', via: 'direct' }];

  // Large file: get confirm token
  const confirmUrl = `https://drive.google.com/uc?id=${id}&export=download`;
  try {
    const res  = await rawGet(confirmUrl, {
      jar,
      headers        : { 'User-Agent': UA },
      followRedirects: false,
      timeout        : 15000,
    });
    const html = _decodeHtml(res.body || '');

    // Virus scan warning page — extract confirm token
    const confirmToken = html.match(/confirm=([0-9A-Za-z_-]+)/)?.[1];
    if (confirmToken) {
      const finalUrl = `https://drive.google.com/uc?id=${id}&export=download&confirm=${confirmToken}`;
      return [{ label: 'Google Drive [Direct]', url: finalUrl, server: 'gdrive', via: 'gdrive-confirm' }];
    }

    // Direct redirect
    const loc = res.headers?.['location'];
    if (loc && loc.startsWith('http')) {
      return [{ label: 'Google Drive [Direct]', url: loc, server: 'gdrive', via: 'gdrive-redirect' }];
    }
  } catch (e) {
    console.warn(`[gdflix] _chainGDrive failed: ${e.message}`);
  }

  return [{ label: 'Google Drive', url: confirmUrl, server: 'gdrive', via: 'gdrive-uc' }];
}

// ─────────────────────────────────────────────────────────────────────────────
//  Chain: MediaFire
//  Final: https://download<N>.mediafire.com/<session>/<id>/<filename>
// ─────────────────────────────────────────────────────────────────────────────

async function _chainMediaFire(url, jar, UA) {
  try {
    const res  = await rawGet(url, {
      jar,
      headers        : { 'User-Agent': UA, 'Referer': 'https://www.mediafire.com/' },
      followRedirects: true,
      timeout        : 20000,
    });
    const html = _decodeHtml(res.body || '');

    // Direct download button href
    const dlM = html.match(/id="downloadButton"[^>]*href=["'](https?:\/\/[^"']+)["']/i)
      || html.match(/href=["'](https?:\/\/download[0-9]*\.mediafire\.com\/[^"']+)["']/i)
      || html.match(/window\.location\s*=\s*["'](https?:\/\/download[^"']+)["']/i);

    if (dlM) return [{ label: 'MediaFire [Direct]', url: dlM[1], server: 'mediafire', via: 'mediafire-dl-btn' }];

    // aria2 / download attribute
    const ariaM = html.match(/<a[^>]+download[^>]+href=["'](https?:\/\/download[0-9]*\.mediafire\.com\/[^"']+)["']/i);
    if (ariaM) return [{ label: 'MediaFire [Direct]', url: ariaM[1], server: 'mediafire', via: 'mediafire-aria' }];
  } catch (e) {
    console.warn(`[gdflix] _chainMediaFire failed: ${e.message}`);
  }

  return [{ label: 'MediaFire', url, server: 'mediafire', via: 'direct' }];
}

// ─────────────────────────────────────────────────────────────────────────────
//  Chain: BuzzHeavier
//  Final: https://fuckingfast.net/<ID> → CDN binary
// ─────────────────────────────────────────────────────────────────────────────

async function _chainBuzzHeavier(url, jar, UA) {
  try {
    const res      = await rawGet(url, {
      jar,
      headers        : { 'User-Agent': UA, 'Referer': 'https://buzzheavier.com/' },
      followRedirects: true,
      timeout        : 20000,
    });
    const finalUrl = res.finalUrl || url;
    const html     = _decodeHtml(res.body || '');

    // Redirect to fuckingfast
    if (finalUrl.includes('fuckingfast')) return _chainFuckingFast(finalUrl, jar, UA);

    // Page has fuckingfast link
    const ffM = html.match(/href=["'](https?:\/\/fuckingfast\.net\/[^"']+)["']/i);
    if (ffM) return _chainFuckingFast(ffM[1], jar, UA);

    // window.location
    const winM = html.match(/window\.location\s*=\s*["'](https?:\/\/[^"']+)["']/i);
    if (winM) return [{ label: 'BuzzHeavier [Final]', url: winM[1], server: 'buzzheavier', via: 'buzz-window' }];

    if (finalUrl !== url) return [{ label: 'BuzzHeavier [Final]', url: finalUrl, server: 'buzzheavier', via: 'buzz-redirect' }];
  } catch (e) {
    console.warn(`[gdflix] _chainBuzzHeavier failed: ${e.message}`);
  }

  return [{ label: 'BuzzHeavier', url, server: 'buzzheavier', via: 'direct' }];
}

// ─────────────────────────────────────────────────────────────────────────────
//  Chain: FuckingFast
//  Final: https://<cdn>.fuckingfast.net/files/<hash>/<filename>
// ─────────────────────────────────────────────────────────────────────────────

async function _chainFuckingFast(url, jar, UA) {
  try {
    const res      = await rawGet(url, {
      jar,
      headers        : { 'User-Agent': UA, 'Referer': 'https://fuckingfast.net/' },
      followRedirects: true,
      timeout        : 20000,
    });
    const finalUrl = res.finalUrl || url;
    const html     = _decodeHtml(res.body || '');

    // Redirect = final CDN
    if (finalUrl !== url && !finalUrl.includes('fuckingfast.net')) {
      return [{ label: 'FuckingFast [CDN]', url: finalUrl, server: 'fuckingfast', via: 'ff-cdn-redirect' }];
    }

    // Parse download link
    const dlM = html.match(/href=["'](https?:\/\/[^"']*fuckingfast\.net\/files\/[^"']+)["']/i)
      || html.match(/<a[^>]+download[^>]+href=["'](https?:\/\/[^"']+)["']/i);
    if (dlM) return [{ label: 'FuckingFast [CDN]', url: dlM[1], server: 'fuckingfast', via: 'ff-dl-href' }];

    // window.location
    const winM = html.match(/window\.location(?:\.href)?\s*=\s*["'](https?:\/\/[^"']+)["']/i);
    if (winM && !winM[1].includes('fuckingfast.net/')) {
      return [{ label: 'FuckingFast [CDN]', url: winM[1], server: 'fuckingfast', via: 'ff-window' }];
    }
  } catch (e) {
    console.warn(`[gdflix] _chainFuckingFast failed: ${e.message}`);
  }

  return [{ label: 'FuckingFast', url, server: 'fuckingfast', via: 'direct' }];
}

// ─────────────────────────────────────────────────────────────────────────────
//  Chain: TeraBox
//  Final: https://d.terabox.com/file/<path>?<auth_params>
// ─────────────────────────────────────────────────────────────────────────────

async function _chainTeraBox(url, jar, UA) {
  try {
    const res  = await rawGet(url, {
      jar,
      headers        : { 'User-Agent': UA, 'Referer': 'https://terabox.com/' },
      followRedirects: true,
      timeout        : 20000,
    });
    const html = _decodeHtml(res.body || '');

    // Direct download link
    const dlM = html.match(/href=["'](https?:\/\/d\.terabox\.com\/[^"']+)["']/i)
      || html.match(/(https?:\/\/d[0-9]*\.terabox\.com\/file\/[^\s"'<>]+)/i);
    if (dlM) return [{ label: 'TeraBox [Direct]', url: dlM[1], server: 'terabox', via: 'terabox-direct-link' }];

    // dlink in JSON/JS
    const dlinkM = html.match(/"dlink"\s*:\s*"([^"]+)"/i);
    if (dlinkM) return [{ label: 'TeraBox [dlink]', url: dlinkM[1].replace(/\\u0026/g, '&'), server: 'terabox', via: 'terabox-dlink-json' }];
  } catch (e) {
    console.warn(`[gdflix] _chainTeraBox failed: ${e.message}`);
  }

  return [{ label: 'TeraBox', url, server: 'terabox', via: 'direct', note: 'may require login' }];
}

// ─────────────────────────────────────────────────────────────────────────────
//  Chain: OneDrive
//  Final: https://onedrive.live.com/download?<params>
// ─────────────────────────────────────────────────────────────────────────────

async function _chainOneDrive(url, jar, UA) {
  // 1drv.ms shortlink — expand
  if (url.includes('1drv.ms')) {
    try {
      const res      = await rawGet(url, {
        jar,
        headers        : { 'User-Agent': UA },
        followRedirects: false,
        timeout        : 10000,
      });
      const loc = res.headers?.['location'] || res.finalUrl;
      if (loc && loc.includes('onedrive')) {
        const dlUrl = loc.replace('redir?', 'download?').replace('&action=locate', '').replace('&action=default', '');
        return [{ label: 'OneDrive [Direct]', url: dlUrl, server: 'onedrive', via: 'onedrive-1drv-expand' }];
      }
    } catch {}
  }

  // Convert share URL to direct download
  if (url.includes('sharepoint.com') || url.includes('onedrive.live.com')) {
    const dlUrl = url.replace('/s/', '/download?resid=').replace('?e=', '&authkey=');
    if (dlUrl !== url) return [{ label: 'OneDrive [Direct]', url: dlUrl, server: 'onedrive', via: 'onedrive-url-convert' }];
  }

  return [{ label: 'OneDrive', url, server: 'onedrive', via: 'direct' }];
}

// ─────────────────────────────────────────────────────────────────────────────
//  Chain: Dropbox
//  Final: https://dl.dropboxusercontent.com/s/<ID>/<file>
// ─────────────────────────────────────────────────────────────────────────────

async function _chainDropbox(url) {
  // Convert share URL to direct download
  const dlUrl = url
    .replace('www.dropbox.com', 'dl.dropboxusercontent.com')
    .replace('?dl=0', '?dl=1')
    .replace('?dl=1&', '?dl=1&')
    .replace(/[?&]dl=0/, '?dl=1');

  const finalUrl = dlUrl.includes('dl.dropboxusercontent.com')
    ? dlUrl
    : dlUrl.replace('dropbox.com/s/', 'dropboxusercontent.com/s/').replace(/[?&]?dl=0/, '') + '?dl=1';

  return [{ label: 'Dropbox [Direct]', url: finalUrl, server: 'dropbox', via: 'dropbox-direct-convert' }];
}

// ─────────────────────────────────────────────────────────────────────────────
//  _classifyUrl
// ─────────────────────────────────────────────────────────────────────────────

function _classifyUrl(url) {
  if (!url) return { type: 'unknown', url, label: 'Unknown' };
  if (url.includes('busycdn') || url.includes('instadl') || url.includes('foxcloud'))
                                                              return { type: 'instant',     url, label: 'Instant DL [10GBPS]' };
  if (url.includes('r2.dev'))                                 return { type: 'r2',          url, label: 'Cloud Download [R2]' };
  if (url.includes('/cloud/') || url.includes('/cflare/'))    return { type: 'cloud',       url, label: 'Fast Cloud / ZipDisk' };
  if (
    url.includes('mxgserver') || url.includes('speed-dl') ||
    url.includes('indexserver') || url.includes('bolt.')
  )                                                           return { type: 'mgt',         url, label: 'Direct Server [MGT]' };
  if (url.includes('workers.dev'))                            return { type: 'instant',     url, label: 'Instant DL [Workers]' };
  if (url.includes('pixeldrain'))                             return { type: 'pixeldrain',  url, label: 'PixelDrain' };
  if (url.includes('filesgram') || url.includes('t.me'))      return { type: 'telegram',    url, label: 'Telegram File' };
  if (url.includes('gofile.io') || url.includes('goflix.sbs') || url.includes('multiup.php'))
                                                              return { type: 'gofile',      url, label: 'GoFile' };
  if (url.includes('hubcloud'))                               return { type: 'hubcloud',    url, label: 'HubCloud' };
  if (url.includes('drive.google.com'))                       return { type: 'gdrive',      url, label: 'Google Drive' };
  if (url.includes('mega.nz'))                                return { type: 'mega',        url, label: 'Mega.nz' };
  if (url.includes('mediafire'))                              return { type: 'mediafire',   url, label: 'MediaFire' };
  if (url.includes('buzzheavier'))                            return { type: 'buzzheavier', url, label: 'BuzzHeavier' };
  if (url.includes('fuckingfast'))                            return { type: 'fuckingfast', url, label: 'FuckingFast' };
  if (url.includes('terabox'))                                return { type: 'terabox',     url, label: 'TeraBox' };
  if (url.includes('1fichier'))                               return { type: '1fichier',    url, label: '1Fichier' };
  if (url.includes('1drv.ms') || url.includes('onedrive'))    return { type: 'onedrive',    url, label: 'OneDrive' };
  if (url.includes('dropbox'))                                return { type: 'dropbox',     url, label: 'Dropbox' };
  return { type: 'direct', url, label: 'Direct Link' };
}

// ─────────────────────────────────────────────────────────────────────────────
//  Helpers
// ─────────────────────────────────────────────────────────────────────────────

function _headers(UA, referer = null, fetchSite = 'none', fetchMode = 'navigate') {
  const h = {
    'User-Agent'                : UA,
    'Accept'                    : 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
    'Accept-Language'           : 'en-US,en;q=0.9',
    'Accept-Encoding'           : 'gzip, deflate, br',
    'Connection'                : 'keep-alive',
    'Upgrade-Insecure-Requests' : '1',
    'Sec-Fetch-Dest'            : fetchMode === 'navigate' ? 'document' : 'empty',
    'Sec-Fetch-Mode'            : fetchMode,
    'Sec-Fetch-Site'            : fetchSite,
    'Sec-Fetch-User'            : fetchMode === 'navigate' ? '?1' : undefined,
    'sec-ch-ua'                 : '"Chromium";v="124", "Google Chrome";v="124", "Not-A.Brand";v="99"',
    'sec-ch-ua-mobile'          : '?0',
    'sec-ch-ua-platform'        : '"Windows"',
    'Cache-Control'             : 'max-age=0',
  };
  if (referer) h['Referer'] = referer;
  Object.keys(h).forEach(k => h[k] === undefined && delete h[k]);
  return h;
}

function _randomUA() {
  const UAs = [
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36',
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:125.0) Gecko/20100101 Firefox/125.0',
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  ];
  return UAs[Math.floor(Math.random() * UAs.length)];
}

function _decodeHtml(html) {
  return html
    .replace(/&amp;/g,  '&')
    .replace(/&lt;/g,   '<')
    .replace(/&gt;/g,   '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g,  "'");
}

function _parseMeta(html, fallbackId) {
  const meta      = {};
  const nameMatch = html.match(/Name\s*:\s*([^<]{5,300}?)(?:<\/li>|<\/td>|\n)/i);
  meta.filename   = nameMatch ? nameMatch[1].trim().replace(/\s+/g, ' ') : fallbackId;
  const szMatch   = html.match(/Size\s*:\s*(\d+(?:\.\d+)?\s*(?:GB|MB|KB|TB))/i);
  if (szMatch)  meta.size   = szMatch[1];
  const fmtMatch  = html.match(/Format\s*:\s*([a-z0-9]+)/i);
  if (fmtMatch) meta.format = fmtMatch[1];
  return meta;
}

function _fmtSize(bytes) {
  if (!bytes) return undefined;
  const units = ['B','KB','MB','GB','TB'];
  let i = 0;
  while (bytes >= 1024 && i < 4) { bytes /= 1024; i++; }
  return `${bytes.toFixed(1)} ${units[i]}`;
}

module.exports = new GDFlix();
