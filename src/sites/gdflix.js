'use strict';

const BaseSite = require('../site-base');
const { rawGet, rawPost, sleep, CookieJar } = require('../http');
const https = require('https');

class GDFlix extends BaseSite {
  constructor() {
    super();
    this.name    = 'GDFlix';
    this.id      = 'gdflix';
    this.version = '5.1.0';
    this.domains = [
      'gdflix.io',
      'new1.gdflix.io',  'new2.gdflix.io',  'new3.gdflix.io',
      'new4.gdflix.io',  'new5.gdflix.io',  'new6.gdflix.io',
      'new7.gdflix.io',  'new8.gdflix.io',  'new9.gdflix.io',
      'new10.gdflix.io', 'new11.gdflix.io', 'new12.gdflix.io',
      'new13.gdflix.io', 'new14.gdflix.io', 'new15.gdflix.io',
      'gdflix.lol', 'gdflix.mom', 'gdflix.dad', 'gdflix.sbs', 'gdflix.vip', 'gdflix.app',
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

    // ── staticKey — multiple patterns ────────────────────────────────
    const staticKey =
      html.match(/formData\.append\(["']key["'],\s*["']([a-f0-9]{40})["']\)/)?.[1]  ||
      html.match(/var\s+key\s*=\s*["']([a-f0-9]{40})["']/)?.[1]                      ||
      html.match(/name=["']key["']\s+value=["']([a-f0-9]{40})["']/)?.[1]             ||
      html.match(/["']key["']\s*:\s*["']([a-f0-9]{40})["']/)?.[1]                    ||
      html.match(/data-key=["']([a-f0-9]{40})["']/)?.[1]                              ||
      html.match(/append\("key",\s*"([a-f0-9]{40})"\)/)?.[1]                          ||
      '0ae13449dc27736320b4b05d1d9adb1d8d8d3694';

    // ── action_token — page se extract ───────────────────────────────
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

    // ── Step 4: POST — 3 variants ────────────────────────────────────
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
        finalServers.push({
          label : link.label,
          url   : link.url,
          server: link.type,
          via   : 'direct-fallback',
        });
      }
    }

    // ── Step 6: Agar sirf telegram — JS scan ─────────────────────────
    const hasRealServer = finalServers.some(s =>
      !['telegram', 'direct-fallback', 'unknown'].includes(s.server)
    );

    if (!hasRealServer) {
      console.log('[gdflix] only telegram — trying JS extraction');
      const jsLinks = _extractJsLinks(html, host);
      console.log(`[gdflix] JS links: ${jsLinks.length}`);
      for (const link of jsLinks) {
        if (finalServers.some(s => s.url === link.url)) continue;
        try {
          const servers = await _processLink(link, jar, UA, host);
          finalServers.push(...servers);
        } catch {
          finalServers.push({
            label : link.label,
            url   : link.url,
            server: link.type,
            via   : 'js-fallback',
          });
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

    // Sort: real servers pehle, telegram last
    const priority = {
      instant: 0, r2: 1, busycdn: 1, mgt: 2, cloud: 3,
      pixeldrain: 4, gofile: 5, hubcloud: 6,
      gdrive: 7, mega: 8, mediafire: 9,
      telegram: 99,
    };
    unique.sort((a, b) =>
      (priority[a.server] ?? 50) - (priority[b.server] ?? 50)
    );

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

  // HTML response — links directly extract karo
  if (!bodyStr.trim().startsWith('{') && !bodyStr.trim().startsWith('[')) {
    const html    = _decodeHtml(bodyStr);
    const links   = _extractAllLinks(html, host);
    const jsLinks = _extractJsLinks(html, host);
    return [...links, ...jsLinks].map(l => ({
      label : l.label,
      url   : l.url,
      server: l.type,
      via   : `post-html-${action}`,
    }));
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
      servers.push({
        label : fakeLink.label,
        url   : u,
        server: fakeLink.type,
        via   : `post-${action}`,
      });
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

  // ── Instant DL / foxcloud2 workers ───────────────────────────────
  const foxRe = /href=["'](https?:\/\/generate\.foxcloud2\.workers\.dev\/[^\s"'<>]+)["']/gi;
  while ((m = foxRe.exec(html)) !== null) push('instant', m[1], 'Instant DL [10GBPS]');

  const busyRe = /href=["'](https?:\/\/busycdn\.[^\s"'<>]+)["']/gi;
  while ((m = busyRe.exec(html)) !== null) push('instant', m[1], 'Instant DL [10GBPS]');

  const instadlRe = /href=["'](https?:\/\/[a-z0-9-]+\.instadl\.[^\s"'<>]+)["']/gi;
  while ((m = instadlRe.exec(html)) !== null) push('instant', m[1], 'Instant DL [10GBPS]');

  const workersRe = /href=["'](https?:\/\/[a-z0-9-]+\.workers\.dev\/\?url=[^\s"'<>]+)["']/gi;
  while ((m = workersRe.exec(html)) !== null) push('instant', m[1], 'Instant DL [Workers]');

  // ── R2 public bucket ──────────────────────────────────────────────
  const r2HrefRe = /href=["'](https?:\/\/pub-[a-f0-9]+\.r2\.dev\/[^\s"'<>]+)["']/gi;
  while ((m = r2HrefRe.exec(html)) !== null) push('r2', m[1], 'Cloud Download [R2]');

  const r2JsRe = /(https?:\/\/pub-[a-f0-9]+\.r2\.dev\/[a-f0-9]+\?token=[0-9]+)/g;
  while ((m = r2JsRe.exec(html)) !== null) push('r2', m[1], 'Cloud Download [R2]');

  // ── Cloud / ZipDisk — relative ────────────────────────────────────
  const cloudRelRe = /href=["'](\/cloud\/[^\s"'<>]+)["']/gi;
  while ((m = cloudRelRe.exec(html)) !== null) {
    const u = abs(m[1]);
    if (u) push('cloud', u, 'Fast Cloud / ZipDisk');
  }

  const cloudAbsRe = /href=["'](https?:\/\/[^\s"'<>]+\/cloud\/[^\s"'<>]+)["']/gi;
  while ((m = cloudAbsRe.exec(html)) !== null) push('cloud', m[1], 'Fast Cloud / ZipDisk');

  const cflareRelRe = /href=["'](\/cflare\/[^\s"'<>]+)["']/gi;
  while ((m = cflareRelRe.exec(html)) !== null) {
    const u = abs(m[1]);
    if (u) push('cloud', u, 'Fast Cloud / Cflare');
  }

  const cflareAbsRe = /href=["'](https?:\/\/[^\s"'<>]+\/cflare\/[^\s"'<>]+)["']/gi;
  while ((m = cflareAbsRe.exec(html)) !== null) push('cloud', m[1], 'Fast Cloud / Cflare');

  // ── MGT / bolt.indexserver ────────────────────────────────────────
  const boltRe = /href=["'](https?:\/\/bolt\.indexserver\.shop\/[^\s"'<>]+)["']/gi;
  while ((m = boltRe.exec(html)) !== null) push('mgt', m[1], 'Direct Server [MGT]');

  const idxSubRe = /href=["'](https?:\/\/[a-z0-9-]+\.indexserver\.shop\/[^\s"'<>]+)["']/gi;
  while ((m = idxSubRe.exec(html)) !== null) push('mgt', m[1], 'Direct Server [MGT]');

  const speedRe = /href=["'](https?:\/\/[a-z0-9-]*speed-dl\.[^\s"'<>]+)["']/gi;
  while ((m = speedRe.exec(html)) !== null) push('mgt', m[1], 'Direct Server [MGT]');

  const mxgRe = /href=["'](https?:\/\/[a-z0-9-]+\.mxgserver\.workers\.dev\/[^\s"'<>]+)["']/gi;
  while ((m = mxgRe.exec(html)) !== null) push('mgt', m[1], 'Direct Server [MGT]');

  // ── MGT onclick patterns ──────────────────────────────────────────
  const ocMgtRe = /onclick=["'][^"']*(?:window\.open|location(?:\.href)?)\s*[=(]\s*['"]?(https?:\/\/[^'")\s]+)['"]?[^"']*["']/gi;
  while ((m = ocMgtRe.exec(html)) !== null) {
    const c = _classifyUrl(m[1]);
    if (c.type === 'mgt') push('mgt', m[1], 'Direct Server [MGT]');
  }

  // ── PixelDrain ────────────────────────────────────────────────────
  const pdRe = /href=["'](https?:\/\/pixeldrain(?:\.dev|\.com)\/u\/[a-zA-Z0-9]+)["']/gi;
  while ((m = pdRe.exec(html)) !== null) push('pixeldrain', m[1], 'PixelDrain DL');

  // ── Telegram / FileGram ───────────────────────────────────────────
  const tgRe = /href=["'](https?:\/\/filesgram\.xyz\/[^\s"'<>]+)["']/gi;
  while ((m = tgRe.exec(html)) !== null) push('telegram', m[1], 'Telegram File');

  // ── GoFile ────────────────────────────────────────────────────────
  const gfRe = /href=["'](https?:\/\/gofile\.io\/d\/[a-zA-Z0-9]+)["']/gi;
  while ((m = gfRe.exec(html)) !== null) push('gofile', m[1], 'GoFile Server');

  const gfxRe = /href=["'](https?:\/\/goflix\.sbs\/[^\s"'<>]+)["']/gi;
  while ((m = gfxRe.exec(html)) !== null) push('gofile', m[1], 'GoFile [Multiup]');

  const multiupRelRe = /href=["'](\/realtime\/multiup\.php\?[^\s"'<>]+)["']/gi;
  while ((m = multiupRelRe.exec(html)) !== null) {
    const u = abs(m[1]);
    if (u) push('gofile', u, 'GoFile [Generate]');
  }

  // ── HubCloud ──────────────────────────────────────────────────────
  const hcRe = /href=["'](https?:\/\/hubcloud\.[a-z]+\/(?:drive|d|file)\/[a-zA-Z0-9_-]+)["']/gi;
  while ((m = hcRe.exec(html)) !== null) push('hubcloud', m[1], 'HubCloud Server');

  // ── Google Drive ──────────────────────────────────────────────────
  const gdRe = /href=["'](https?:\/\/drive\.google\.com\/[^\s"'<>]+)["']/gi;
  while ((m = gdRe.exec(html)) !== null) push('gdrive', m[1], 'Google Drive');

  // ── Mega ──────────────────────────────────────────────────────────
  const mgRe = /href=["'](https?:\/\/mega\.nz\/[^\s"'<>]+)["']/gi;
  while ((m = mgRe.exec(html)) !== null) push('mega', m[1], 'Mega.nz');

  // ── MediaFire ─────────────────────────────────────────────────────
  const mfRe = /href=["'](https?:\/\/[^\s"'<>]*mediafire[^\s"'<>]+)["']/gi;
  while ((m = mfRe.exec(html)) !== null) push('mediafire', m[1], 'MediaFire');

  // ── BuzzHeavier ───────────────────────────────────────────────────
  const bzRe = /href=["'](https?:\/\/[^\s"'<>]*buzzheavier[^\s"'<>]+)["']/gi;
  while ((m = bzRe.exec(html)) !== null) push('buzzheavier', m[1], 'BuzzHeavier');

  // ── FuckingFast ───────────────────────────────────────────────────
  const ffRe = /href=["'](https?:\/\/fuckingfast\.net\/[^\s"'<>]+)["']/gi;
  while ((m = ffRe.exec(html)) !== null) push('fuckingfast', m[1], 'FuckingFast');

  // ── TeraBox ───────────────────────────────────────────────────────
  const tbRe = /href=["'](https?:\/\/[^\s"'<>]*terabox[^\s"'<>]+)["']/gi;
  while ((m = tbRe.exec(html)) !== null) push('terabox', m[1], 'TeraBox');

  // ── 1Fichier ──────────────────────────────────────────────────────
  const ofRe = /href=["'](https?:\/\/1fichier\.com\/[^\s"'<>]+)["']/gi;
  while ((m = ofRe.exec(html)) !== null) push('1fichier', m[1], '1Fichier');

  // ── OneDrive ──────────────────────────────────────────────────────
  const odRe = /href=["'](https?:\/\/1drv\.ms\/[^\s"'<>]+|https?:\/\/onedrive\.live[^\s"'<>]+)["']/gi;
  while ((m = odRe.exec(html)) !== null) push('onedrive', m[1], 'OneDrive');

  // ── Dropbox ───────────────────────────────────────────────────────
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

  // window.open / window.location
  const winRe = /window\.(?:open|location(?:\.href)?)\s*[=(]\s*["'](https?:\/\/[^"']+)["']/g;
  while ((m = winRe.exec(html)) !== null) {
    const c = _classifyUrl(m[1]);
    push(c.type, m[1], c.label);
  }

  // fetch() / ajax url:
  const fetchRe = /(?:fetch|url)\s*[:(]\s*["'](https?:\/\/[^"']+)["']/g;
  while ((m = fetchRe.exec(html)) !== null) {
    const c = _classifyUrl(m[1]);
    push(c.type, m[1], c.label);
  }

  // var/const/let with download-related URLs
  const varRe = /(?:var|const|let)\s+\w+\s*=\s*["'](https?:\/\/[^"']{20,})["']/g;
  while ((m = varRe.exec(html)) !== null) {
    const u = m[1];
    if (
      u.includes('cdn') || u.includes('r2') || u.includes('download') ||
      u.includes('busycdn') || u.includes('token') || u.includes('.mkv') ||
      u.includes('.mp4') || u.includes('pixeldrain') || u.includes('gofile') ||
      u.includes('workers.dev') || u.includes('indexserver') || u.includes('foxcloud') ||
      u.includes('bolt.') || u.includes('speed-dl') || u.includes('mxgserver')
    ) {
      const c = _classifyUrl(u);
      push(c.type, u, c.label);
    }
  }

  // data-url / data-href attributes
  const dataRe = /data-(?:url|href|link|src)=["'](https?:\/\/[^"']+)["']/g;
  while ((m = dataRe.exec(html)) !== null) {
    const c = _classifyUrl(m[1]);
    push(c.type, m[1], c.label);
  }

  // action= form targets
  const actionRe = /action=["']([^"']+)["']/g;
  while ((m = actionRe.exec(html)) !== null) {
    const u = abs(m[1]);
    if (u) {
      const c = _classifyUrl(u);
      push(c.type, u, c.label);
    }
  }

  // foxcloud2 in script tags
  const foxJsRe = /(https?:\/\/generate\.foxcloud2\.workers\.dev\/\?url=[^\s"'<>]+)/g;
  while ((m = foxJsRe.exec(html)) !== null) push('instant', m[1], 'Instant DL [10GBPS]');

  // bolt.indexserver in script tags
  const boltJsRe = /(https?:\/\/bolt\.indexserver\.shop\/[^\s"'<>]+)/g;
  while ((m = boltJsRe.exec(html)) !== null) push('mgt', m[1], 'Direct Server [MGT]');

  // Any indexserver subdomain in script
  const idxJsRe = /(https?:\/\/[a-z0-9-]+\.indexserver\.shop\/[^\s"'<>]+)/g;
  while ((m = idxJsRe.exec(html)) !== null) push('mgt', m[1], 'Direct Server [MGT]');

  // speed-dl in script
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
    case 'r2':          return [{ label: link.label, url: link.url, server: 'r2',          via: 'direct' }];
    case 'cloud':       return _chainCloud(link.url, jar, UA, gdflixHost);
    case 'mgt':         return _chainMGT(link.url, jar, UA, gdflixHost);
    case 'pixeldrain':  return _chainPixelDrain(link.url);
    case 'telegram':    return [{ label: link.label, url: link.url, server: 'telegram',    via: 'direct' }];
    case 'gofile':      return _chainGoFile(link.url);
    case 'hubcloud':    return _chainHubCloud(link.url, jar, UA);
    case 'gdrive':      return [{ label: link.label, url: link.url, server: 'gdrive',      via: 'direct' }];
    case 'mega':        return [{ label: link.label, url: link.url, server: 'mega',        via: 'direct' }];
    case 'mediafire':   return [{ label: link.label, url: link.url, server: 'mediafire',   via: 'direct' }];
    case 'buzzheavier': return [{ label: link.label, url: link.url, server: 'buzzheavier', via: 'direct' }];
    case 'fuckingfast': return [{ label: link.label, url: link.url, server: 'fuckingfast', via: 'direct' }];
    case 'terabox':     return [{ label: link.label, url: link.url, server: 'terabox',     via: 'direct' }];
    case 'onedrive':    return [{ label: link.label, url: link.url, server: 'onedrive',    via: 'direct' }];
    case '1fichier':    return [{ label: link.label, url: link.url, server: '1fichier',    via: 'direct' }];
    case 'dropbox':     return [{ label: link.label, url: link.url, server: 'dropbox',     via: 'direct' }];
    default:
      return [{ label: link.label, url: link.url, server: link.type, via: 'direct' }];
  }
}

// ─────────────────────────────────────────────────────────────────────────────
//  Chain: Instant DL / foxcloud
// ─────────────────────────────────────────────────────────────────────────────

async function _chainInstantDL(url, jar, UA, gdflixHost) {
  try {
    const res      = await rawGet(url, {
      jar,
      headers        : _headers(UA, `https://${gdflixHost}/`),
      followRedirects: true,
      timeout        : 20000,
    });
    const finalUrl = res.finalUrl || url;

    if (finalUrl !== url &&
        !finalUrl.includes('instadl') &&
        !finalUrl.includes('busycdn') &&
        !finalUrl.includes('foxcloud')) {
      return [{ label: 'Instant DL [10GBPS]', url: finalUrl, server: 'busycdn', via: 'instadl-redirect' }];
    }

    const html  = _decodeHtml(res.body || '');
    const links = _extractAllLinks(html, gdflixHost);
    if (links.length > 0) {
      return links.map(l => ({ label: l.label, url: l.url, server: l.type, via: 'instadl-page' }));
    }
  } catch (e) {
    console.warn(`[gdflix] _chainInstantDL failed: ${e.message}`);
  }

  return [{ label: 'Instant DL [10GBPS]', url, server: 'busycdn', via: 'instadl-direct' }];
}

// ─────────────────────────────────────────────────────────────────────────────
//  Chain: Cloud / ZipDisk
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

    if (finalUrl !== url && !finalUrl.includes(gdflixHost)) {
      return [{ label: 'Fast Cloud / ZipDisk', url: finalUrl, server: 'cloud', via: 'cloud-redirect' }];
    }

    const html   = _decodeHtml(res.body || '');
    const dlLink = html.match(/href=["'](https?:\/\/[^"']*(?:\.r2\.dev|cdn|\.mkv|\.mp4|\.zip)[^"']*)["']/i)?.[1];
    if (dlLink) return [{ label: 'Fast Cloud / ZipDisk', url: dlLink, server: 'cloud', via: 'cloud-href' }];

    const iframe = html.match(/<iframe[^>]+src=["'](https?:\/\/[^"']+)["']/i)?.[1];
    if (iframe)  return [{ label: 'Fast Cloud / ZipDisk', url: iframe, server: 'cloud', via: 'cloud-iframe' }];
  } catch (e) {
    console.warn(`[gdflix] _chainCloud failed: ${e.message}`);
  }

  return [{ label: 'Fast Cloud / ZipDisk', url, server: 'cloud', via: 'cloud-direct' }];
}

// ─────────────────────────────────────────────────────────────────────────────
//  Chain: MGT / bolt.indexserver  (FULL REWRITE)
// ─────────────────────────────────────────────────────────────────────────────

async function _chainMGT(url, jar, UA, gdflixHost) {
  // ── Pass 1: GET + redirect follow ────────────────────────────────
  try {
    const res      = await rawGet(url, {
      jar,
      headers        : {
        ..._headers(UA, `https://${gdflixHost}/`),
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      },
      followRedirects: true,
      timeout        : 20000,
    });
    const finalUrl = res.finalUrl || url;
    const html     = _decodeHtml(res.body || '');

    // Case A: redirect hi final DL link hai
    if (
      finalUrl !== url &&
      !finalUrl.includes('indexserver') &&
      !finalUrl.includes('mxgserver') &&
      !finalUrl.includes('speed-dl') &&
      finalUrl.startsWith('http')
    ) {
      return [{ label: 'Direct Server [MGT]', url: finalUrl, server: 'mgt', via: 'mgt-redirect' }];
    }

    // Case B: page parse — 8 patterns
    const found = _mgtExtractFromPage(html, finalUrl, gdflixHost);
    if (found.length > 0) return found;

    // Case C: bolt.indexserver POST bypass
    if (url.includes('indexserver') || url.includes('bolt.')) {
      const postResult = await _mgtBoltPost(url, jar, UA, gdflixHost);
      if (postResult.length > 0) return postResult;
    }

    // Case D: workers.dev query param
    if (url.includes('workers.dev') || url.includes('mxgserver')) {
      try {
        const qUrl = new URL(url).searchParams.get('url');
        if (qUrl) {
          return [{ label: 'Direct Server [MGT]', url: decodeURIComponent(qUrl), server: 'mgt', via: 'mgt-workers-param' }];
        }
      } catch {}
    }

  } catch (e) {
    console.warn(`[gdflix] _chainMGT pass1 failed: ${e.message}`);
  }

  // ── Pass 2: HEAD — Content-Type / Location check ──────────────────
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

  // Fallback
  return [{ label: 'Direct Server [MGT]', url, server: 'mgt', via: 'mgt-direct' }];
}

// ─────────────────────────────────────────────────────────────────────────────
//  _mgtExtractFromPage — 8 patterns, priority ordered
// ─────────────────────────────────────────────────────────────────────────────

function _mgtExtractFromPage(html, pageUrl, gdflixHost) {
  const results = [];
  const seen    = new Set();
  const push    = (url, via) => {
    if (!url || !url.startsWith('http') || seen.has(url)) return;
    seen.add(url);
    results.push({ label: 'Direct Server [MGT]', url, server: 'mgt', via });
  };

  let m;

  // 1. Direct binary — .mkv / .mp4 / .zip / .rar href
  const binRe = /href=["'](https?:\/\/[^"']+\.(?:mkv|mp4|avi|zip|rar|mov|ts|m2ts)[^"']*?)["']/gi;
  while ((m = binRe.exec(html)) !== null) push(m[1], 'mgt-binary-href');

  // 2. R2 bucket link
  const r2Re = /href=["'](https?:\/\/pub-[a-f0-9]+\.r2\.dev\/[^"']+)["']/gi;
  while ((m = r2Re.exec(html)) !== null) push(m[1], 'mgt-r2-href');

  // 3. workers.dev links in page
  const wkRe = /href=["'](https?:\/\/[a-z0-9-]+\.workers\.dev\/[^"']+)["']/gi;
  while ((m = wkRe.exec(html)) !== null) push(m[1], 'mgt-workers-href');

  // 4. window.open / window.location in JS
  const winRe = /window\.(?:open|location(?:\.href)?)\s*[=(]\s*["'](https?:\/\/[^"']+)["']/g;
  while ((m = winRe.exec(html)) !== null) {
    const c = _classifyUrl(m[1]);
    if (['mgt','r2','instant','cloud'].includes(c.type) || m[1].includes('download')) {
      push(m[1], 'mgt-window-js');
    }
  }

  // 5. onclick= href patterns
  const ocRe = /onclick=["'][^"']*["'](https?:\/\/[^"']+)["'][^"']*["']/g;
  while ((m = ocRe.exec(html)) !== null) push(m[1], 'mgt-onclick');

  // 6. data-url / data-href
  const duRe = /data-(?:url|href|link)=["'](https?:\/\/[^"']+)["']/g;
  while ((m = duRe.exec(html)) !== null) {
    const c = _classifyUrl(m[1]);
    if (!['telegram','mega','gdrive'].includes(c.type)) push(m[1], 'mgt-data-attr');
  }

  // 7. fetch() / $.ajax url
  const fetchRe = /(?:fetch|url)\s*[:(]\s*["'](https?:\/\/[^"']{20,})["']/g;
  while ((m = fetchRe.exec(html)) !== null) {
    if (m[1].includes('cdn') || m[1].includes('download') || m[1].includes('r2')) {
      push(m[1], 'mgt-fetch-js');
    }
  }

  // 8. var/const/let assignment — download-looking URLs
  const varRe = /(?:var|const|let)\s+\w+\s*=\s*["'](https?:\/\/[^"']{30,})["']/g;
  while ((m = varRe.exec(html)) !== null) {
    const u = m[1];
    if (
      u.includes('cdn') || u.includes('r2') || u.includes('download') ||
      u.includes('token') || u.includes('.mkv') || u.includes('.mp4') ||
      u.includes('indexserver') || u.includes('mxgserver')
    ) push(u, 'mgt-var-js');
  }

  return results;
}

// ─────────────────────────────────────────────────────────────────────────────
//  _mgtBoltPost — bolt.indexserver.shop POST bypass
// ─────────────────────────────────────────────────────────────────────────────

async function _mgtBoltPost(url, jar, UA, gdflixHost) {
  const parsedHost = new URL(url).hostname;

  // Step 1: GET page — tokens extract karo
  let pageHtml = '', pageToken = '', fileKey = '', actionToken = '';
  try {
    const r = await rawGet(url, {
      jar,
      headers: _headers(UA, `https://${gdflixHost}/`, 'cross-site', 'navigate'),
      timeout: 15000,
    });
    pageHtml    = _decodeHtml(r.body || '');
    pageToken   = pageHtml.match(/name=["']_token["']\s+value=["']([^"']+)["']/)?.[1]        || '';
    fileKey     = pageHtml.match(/name=["']key["']\s+value=["']([^"']+)["']/)?.[1]           || '';
    actionToken = pageHtml.match(/name=["']action_token["']\s+value=["']([^"']+)["']/)?.[1]  || '';

    // Fallback: JS variable extraction
    if (!fileKey)
      fileKey = pageHtml.match(/var\s+key\s*=\s*["']([^"']+)["']/)?.[1] || '';
    if (!actionToken)
      actionToken = pageHtml.match(/var\s+action_token\s*=\s*["']([^"']+)["']/)?.[1] || '';

    console.log(`[gdflix] bolt tokens: _token=${pageToken ? 'found' : 'empty'} key=${fileKey ? fileKey.slice(0,8)+'...' : 'empty'} action_token=${actionToken ? 'found' : 'empty'}`);
  } catch (e) {
    console.warn(`[gdflix] bolt GET failed: ${e.message}`);
    return [];
  }

  // Step 2: POST variants
  const variants = [
    { action: 'download', _token: pageToken, key: fileKey, action_token: actionToken },
    { action: 'original', _token: pageToken, key: fileKey, action_token: actionToken },
    { action: 'direct',   _token: pageToken, key: fileKey },
    { action: 'download', key: fileKey },
  ];

  for (const body of variants) {
    // empty string values hatao
    const cleanBody = Object.fromEntries(
      Object.entries(body).filter(([, v]) => v !== '' && v !== undefined)
    );

    try {
      await sleep(400 + Math.random() * 300);
      const form = new URLSearchParams(cleanBody).toString();
      const res  = await rawPost(url, {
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
        body   : form,
        timeout: 20000,
      });

      const bodyStr = typeof res.body === 'string' ? res.body : JSON.stringify(res.body || '');

      // JSON response
      if (bodyStr.trim().startsWith('{') || bodyStr.trim().startsWith('[')) {
        let json = null;
        try { json = JSON.parse(bodyStr); } catch { continue; }
        for (const field of ['url', 'download_url', 'direct', 'link', 'visit_url', 'file_url', 'href']) {
          const v = json?.[field];
          if (v && typeof v === 'string' && v.startsWith('http')) {
            console.log(`[gdflix] bolt POST json hit: ${field}=${v.slice(0,60)}`);
            return [{ label: 'Direct Server [MGT]', url: v, server: 'mgt', via: `bolt-post-json-${cleanBody.action}` }];
          }
        }
      }

      // HTML response
      const html  = _decodeHtml(bodyStr);
      const found = _mgtExtractFromPage(html, url, gdflixHost);
      if (found.length > 0) {
        console.log(`[gdflix] bolt POST html hit: ${found.length} links`);
        return found;
      }

      // Redirect header
      const loc = res.headers?.['location'] || res.finalUrl;
      if (loc && loc !== url && loc.startsWith('http')) {
        console.log(`[gdflix] bolt POST redirect: ${loc.slice(0,60)}`);
        return [{ label: 'Direct Server [MGT]', url: loc, server: 'mgt', via: `bolt-post-redirect-${cleanBody.action}` }];
      }
    } catch (e) {
      console.warn(`[gdflix] bolt POST [${cleanBody.action}] failed: ${e.message}`);
    }
  }

  return [];
}

// ─────────────────────────────────────────────────────────────────────────────
//  Chain: PixelDrain
// ─────────────────────────────────────────────────────────────────────────────

async function _chainPixelDrain(url) {
  const id = url.match(/\/u\/([a-zA-Z0-9]+)/)?.[1];
  if (!id) return [{ label: 'PixelDrain', url, server: 'pixeldrain', via: 'direct' }];
  return [{
    label : 'PixelDrain [Direct]',
    url   : `https://pixeldrain.com/api/file/${id}?download`,
    server: 'pixeldrain',
    via   : 'pixeldrain-api',
  }];
}

// ─────────────────────────────────────────────────────────────────────────────
//  Chain: GoFile
// ─────────────────────────────────────────────────────────────────────────────

async function _chainGoFile(url) {
  // /realtime/multiup.php — generate karke redirect follow karo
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
      const res  = await rawGet(url, { followRedirects: true, timeout: 10000 });
      const html = res.body || '';
      id = html.match(/gofile\.io\/d\/([a-zA-Z0-9]+)/)?.[1]
        || (res.finalUrl || '').match(/\/d\/([a-zA-Z0-9]+)/)?.[1];
    } catch {}
  }
  if (!id) throw new Error(`GoFile: ID not found — ${url}`);

  const tokenRaw = await new Promise((resolve, reject) => {
    const req = https.request({
      hostname      : 'api.gofile.io',
      path          : '/accounts',
      method        : 'POST',
      headers       : {
        'Content-Type'  : 'application/json',
        'Content-Length': '2',
        'Origin'        : 'https://gofile.io',
        'Referer'       : 'https://gofile.io/',
      },
      timeout: 12000,
    }, res => {
      let raw = '';
      res.on('data', c => raw += c);
      res.on('end', () => resolve(raw));
    });
    req.on('error', reject);
    req.write('{}');
    req.end();
  });

  const tokenJson = JSON.parse(tokenRaw);
  if (tokenJson.status !== 'ok') throw new Error('GoFile: token request failed');
  const token = tokenJson.data.token;

  const r    = await rawGet(
    `https://api.gofile.io/contents/${id}?wt=4fd6sg89d7s6&cache=true&token=${token}`,
    { headers: { 'Referer': 'https://gofile.io/', 'Accept': 'application/json' }, timeout: 12000 }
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
        label : `[GF] ${child.name || 'GoFile'}`,
        url   : dlUrl,
        server: 'gofile',
        size  : child.size ? _fmtSize(child.size) : undefined,
        via   : 'gofile-api',
      });
    }
  }

  if (servers.length === 0) throw new Error('GoFile: no files in content');
  return servers;
}

// ─────────────────────────────────────────────────────────────────────────────
//  Chain: HubCloud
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

  const r2Re = /href=["'](https:\/\/[a-z0-9]+\.r2\.cloudflarestorage\.com\/[^"']+)["']/gi;
  while ((m = r2Re.exec(html))  !== null) push('Direct Server', m[1], 'r2');

  const gpRe = /href=["'](https:\/\/gpdl\.hubcloud[^"']+)["']/gi;
  while ((m = gpRe.exec(html))  !== null) push('10Gbps Server', m[1], '10gbps');

  const pxJs = html.match(/var\s+pxl\s*=\s*["'](https?:\/\/pixeldrain[^"']+)["']/);
  if (pxJs) push('PixelDrain', pxJs[1], 'pixeldrain');

  const pxRe = /href=["'](https?:\/\/pixeldrain[^"']+)["']/gi;
  while ((m = pxRe.exec(html))  !== null) push('PixelDrain', m[1], 'pixeldrain');

  const ffRe = /href=["'](https:\/\/fuckingfast\.net\/[^"']+)["']/gi;
  while ((m = ffRe.exec(html))  !== null) push('Buzz Server', m[1], 'buzz');

  return links;
}

// ─────────────────────────────────────────────────────────────────────────────
//  _classifyUrl
// ─────────────────────────────────────────────────────────────────────────────

function _classifyUrl(url) {
  if (!url) return { type: 'unknown', url, label: 'Unknown' };
  if (url.includes('busycdn') || url.includes('instadl') ||
      url.includes('foxcloud') || url.includes('workers.dev'))
                                                              return { type: 'instant',     url, label: 'Instant DL [10GBPS]' };
  if (url.includes('r2.dev'))                                 return { type: 'r2',          url, label: 'Cloud Download [R2]' };
  if (url.includes('/cloud/') || url.includes('/cflare/'))    return { type: 'cloud',       url, label: 'Fast Cloud / ZipDisk' };
  if (
    url.includes('mxgserver') || url.includes('speed-dl') ||
    url.includes('indexserver') || url.includes('bolt.') ||
    (url.includes('workers.dev') && (
      url.includes('mgt') || url.includes('dl') || url.includes('cdn')
    ))
  )                                                           return { type: 'mgt',         url, label: 'Direct Server [MGT]' };
  if (url.includes('pixeldrain'))                             return { type: 'pixeldrain',  url, label: 'PixelDrain' };
  if (url.includes('filesgram') || url.includes('t.me'))      return { type: 'telegram',    url, label: 'Telegram File' };
  if (url.includes('gofile.io') || url.includes('goflix.sbs') ||
      url.includes('multiup.php'))                            return { type: 'gofile',      url, label: 'GoFile' };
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
//  Misc helpers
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
