'use strict';

const BaseSite = require('../site-base');
const { rawGet, rawPost, sleep, CookieJar } = require('../http');
const https = require('https');

class Fastilinks extends BaseSite {
  constructor() {
    super();
    this.name    = 'Fastilinks';
    this.id      = 'fastilinks';
    this.version = '2.0.0';
    this.domains = [
      'fastilinks.beauty',
      'fastilinks.fun',
      'fastilinks.com',
      'fastilinks.to',
      'fastilinks.cc',
      'fastilinks.info',
    ];
  }

  extract(url) {
    const u     = new URL(url);
    const match = u.pathname.match(/\/view\/([a-zA-Z0-9_-]+)/);
    if (!match) throw new Error('Fastilinks: cannot extract view ID');
    return { id: match[1], host: u.hostname };
  }

  validate(html) {
    return {
      valid : html.includes('view-links') || html.includes('Unlock') || html.includes('_csrf_token'),
      reason: 'Missing Fastilinks structure',
    };
  }

  async bypass(url) {
    const { id, host } = this.extract(url);
    const jar     = new CookieJar();
    const baseUrl = `https://${host}`;
    const viewUrl = `${baseUrl}/view/${id}`;

    // ── Stage 1: GET page ─────────────────────────────────────────────
    const page = await rawGet(viewUrl, {
      jar,
      referer: 'https://www.google.com/',
      headers: {
        'Accept'                   : 'text/html,application/xhtml+xml,*/*;q=0.8',
        'Accept-Language'          : 'en-US,en;q=0.9',
        'Upgrade-Insecure-Requests': '1',
        'Sec-Fetch-Dest'           : 'document',
        'Sec-Fetch-Mode'           : 'navigate',
        'Sec-Fetch-Site'           : 'none',
        'Sec-Fetch-User'           : '?1',
      },
      timeout: 15000,
    });

    if (page.status === 404) throw new Error(`Fastilinks: not found (${id})`);
    if (page.status >= 400) throw new Error(`Fastilinks: HTTP ${page.status}`);

    let html = page.body || '';

    // already unlocked?
    if (!html.includes('view-well') || !html.includes('view-links')) {
      const csrf = _extractCsrf(html);
      if (!csrf) throw new Error('Fastilinks: CSRF token not found');

      // ── Stage 2: POST unlock ──────────────────────────────────────
      const r2 = await rawPost(viewUrl, { [csrf.name]: csrf.value }, {
        jar,
        referer: viewUrl,
        headers: {
          'Accept'                   : 'text/html,application/xhtml+xml,*/*;q=0.8',
          'Accept-Language'          : 'en-US,en;q=0.9',
          'Upgrade-Insecure-Requests': '1',
          'Sec-Fetch-Dest'           : 'document',
          'Sec-Fetch-Mode'           : 'navigate',
          'Sec-Fetch-Site'           : 'same-origin',
          'Sec-Fetch-User'           : '?1',
          'Origin'                   : baseUrl,
        },
        timeout: 15000,
      });
      html = r2.body || '';
    }

    if (!html.includes('view-well')) throw new Error('Fastilinks: unlock failed');

    // ── Stage 3: Extract intermediate links ──────────────────────────
    const intermediate = _parseLinks(html);
    if (intermediate.length === 0) throw new Error('Fastilinks: no links found');

    console.log(`[fastilinks] intermediate links: ${intermediate.length}`);
    intermediate.forEach(l => console.log(`  → [${l.server}] ${l.url}`));

    // ── Stage 4: Chain bypass each link ──────────────────────────────
    const finalServers = [];
    const seen         = new Set();

    for (const link of intermediate) {
      try {
        console.log(`[fastilinks] chaining [${link.server}]: ${link.url.slice(0, 70)}`);
        const chained = await _chainBypass(link, jar);
        for (const s of chained) {
          if (!s.url || seen.has(s.url)) continue;
          seen.add(s.url);
          finalServers.push(s);
        }
      } catch (e) {
        console.warn(`[fastilinks] chain failed [${link.server}]: ${e.message}`);
        // fallback — original link rakhlo
        if (!seen.has(link.url)) {
          seen.add(link.url);
          finalServers.push({
            label    : link.label,
            url      : link.url,
            server   : link.server,
            bypassed : false,
            via      : 'direct-fallback',
          });
        }
      }

      // small delay between chains
      await sleep(300);
    }

    if (finalServers.length === 0) throw new Error('Fastilinks: all chains failed');

    // sort — bypassed (direct) first
    finalServers.sort((a, b) => {
      const pa = _priority(a.server);
      const pb = _priority(b.server);
      return pa - pb;
    });

    return this._result(id, _parseMeta(html, id), finalServers, {
      intermediate_count: intermediate.length,
      final_count       : finalServers.length,
    });
  }
}

// ── Priority sort ─────────────────────────────────────────────────────────

function _priority(server) {
  const map = {
    r2        : 0,
    gdrive_cdn: 0,
    busycdn   : 1,
    instant   : 1,
    pixeldrain: 2,
    gofile    : 3,
    gdflix    : 4,
    drivehub  : 5,
    hubcloud  : 6,
    vikingfile: 7,
    megaup    : 8,
    mega      : 9,
    gdrive    : 10,
    sendnow   : 11,
    uploadhub : 12,
    telegram  : 99,
  };
  return map[server] ?? 50;
}

// ── Chain bypass dispatcher ───────────────────────────────────────────────

async function _chainBypass(link, jar) {
  switch (link.server) {
    case 'gdflix':    return _chainGdflix(link.url, jar);
    case 'drivehub':  return _chainDrivehub(link.url, jar);
    case 'gofile':    return _chainGofile(link.url);
    case 'hubcloud':  return _chainHubcloud(link.url, jar);
    case 'pixeldrain':return _chainPixeldrain(link.url);
    case 'vikingfile':return _chainVikingfile(link.url, jar);
    case 'megaup':    return _chainMegaup(link.url, jar);
    case 'sendnow':   return _chainSendnow(link.url, jar);
    default:
      return [{
        label   : link.label,
        url     : link.url,
        server  : link.server,
        bypassed: false,
        via     : 'direct',
      }];
  }
}

// ── GDFlix chain ──────────────────────────────────────────────────────────

async function _chainGdflix(url, jar) {
  const u    = new URL(url);
  const host = u.hostname;
  const id   = u.pathname.match(/\/file\/([a-zA-Z0-9_-]+)/)?.[1];
  if (!id) throw new Error('GDFlix: ID not found');

  const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

  const page = await rawGet(url, {
    jar,
    referer: `https://${host}/`,
    headers: { 'User-Agent': UA, 'Accept': 'text/html,*/*' },
    timeout: 20000,
  });

  const html = page.body || '';

  // extract staticKey
  const key = html.match(/formData\.append\(["']key["'],\s*["']([a-f0-9]{40})["']\)/)?.[1]
           || html.match(/var\s+key\s*=\s*["']([a-f0-9]{40})["']/)?.[1]
           || '0ae13449dc27736320b4b05d1d9adb1d8d8d3694';

  const actionToken = html.match(/name=["']action_token["']\s+value=["']([^"']+)["']/)?.[1] || '';

  const servers = [];

  for (const action of ['original', 'download', 'direct']) {
    try {
      const form = new URLSearchParams();
      form.append('action',       action);
      form.append('key',          key);
      form.append('action_token', actionToken);

      const r = await rawPost(`https://${host}/file/${id}`, {}, {
        jar,
        headers: {
          'User-Agent'      : UA,
          'Content-Type'    : 'application/x-www-form-urlencoded',
          'x-token'         : host,
          'Referer'         : url,
          'Origin'          : `https://${host}`,
          'Accept'          : 'application/json, */*',
          'X-Requested-With': 'XMLHttpRequest',
        },
        body   : form.toString(),
        timeout: 20000,
      });

      const body = typeof r.body === 'string' ? r.body : '';

      // try JSON
      try {
        const json = JSON.parse(body);
        for (const field of ['url', 'visit_url', 'download_url', 'link']) {
          const u = json[field];
          if (u && u.startsWith('http')) {
            servers.push({ label: `GDFlix [${action}]`, url: u, server: _guessServer(u), bypassed: true, via: `gdflix-${action}` });
          }
        }
        if (servers.length > 0) break;
      } catch (_) {}

      // try HTML links
      const links = _parseHtmlLinks(body);
      if (links.length > 0) {
        links.forEach(l => servers.push({ ...l, bypassed: true, via: `gdflix-html-${action}` }));
        break;
      }
    } catch (_) {}
  }

  // fallback
  if (servers.length === 0) {
    const links = _parseHtmlLinks(html);
    links.forEach(l => servers.push({ ...l, bypassed: true, via: 'gdflix-page' }));
  }

  if (servers.length === 0) {
    servers.push({ label: 'GDFlix', url, server: 'gdflix', bypassed: false, via: 'direct-fallback' });
  }

  return servers;
}

// ── DriveHub chain ────────────────────────────────────────────────────────

async function _chainDrivehub(url, jar) {
  const u    = new URL(url);
  const host = u.hostname;

  const page = await rawGet(url, {
    jar,
    referer: `https://${host}/`,
    headers: { 'Accept': 'text/html,*/*' },
    timeout: 15000,
  });

  const html    = page.body || '';
  const links   = _parseHtmlLinks(html);

  if (links.length > 0) return links.map(l => ({ ...l, bypassed: true, via: 'drivehub' }));

  // try POST
  const csrf = html.match(/<meta[^>]*name=["']csrf-token["'][^>]*content=["']([^"']+)["']/i)?.[1]
            || html.match(/name=["']_token["'][^>]*value=["']([^"']+)["']/i)?.[1] || '';

  const id = u.pathname.match(/\/file\/([a-zA-Z0-9_-]+)/)?.[1] || '';

  try {
    const r = await rawPost(url, { _token: csrf, action: 'download', id }, {
      jar,
      referer: url,
      headers: { 'Accept': 'application/json, text/html, */*' },
      timeout: 15000,
    });

    const postLinks = _parseHtmlLinks(r.body || '');
    if (postLinks.length > 0) return postLinks.map(l => ({ ...l, bypassed: true, via: 'drivehub-post' }));

    try {
      const json = JSON.parse(r.body || '');
      const dl   = json.url || json.link || json.download_url;
      if (dl) return [{ label: 'DriveHub Direct', url: dl, server: _guessServer(dl), bypassed: true, via: 'drivehub-json' }];
    } catch (_) {}
  } catch (_) {}

  return [{ label: 'DriveHub', url, server: 'drivehub', bypassed: false, via: 'direct-fallback' }];
}

// ── GoFile chain ──────────────────────────────────────────────────────────

async function _chainGofile(url) {
  const id = url.match(/\/d\/([a-zA-Z0-9]+)/)?.[1];
  if (!id) throw new Error('GoFile: ID not found');

  const tokenRaw = await new Promise((resolve, reject) => {
    const req = https.request({
      hostname: 'api.gofile.io', path: '/accounts', method: 'POST',
      headers : { 'Content-Type': 'application/json', 'Content-Length': '2', 'Origin': 'https://gofile.io', 'Referer': 'https://gofile.io/' },
      timeout : 12000,
    }, (res) => { let raw = ''; res.on('data', c => raw += c); res.on('end', () => resolve(raw)); });
    req.on('error', reject); req.write('{}'); req.end();
  });

  const tokenJson = JSON.parse(tokenRaw);
  if (tokenJson.status !== 'ok') throw new Error('GoFile: token failed');
  const token = tokenJson.data.token;

  const r    = await rawGet(`https://api.gofile.io/contents/${id}?wt=4fd6sg89d7s6&cache=true&token=${token}`, {
    headers: { 'Referer': 'https://gofile.io/', 'Accept': 'application/json' },
  });
  const json = JSON.parse(r.body);
  if (json.status !== 'ok') throw new Error(`GoFile: ${json.status}`);

  const servers  = [];
  const children = json.data?.children ? Object.values(json.data.children) : [json.data];
  for (const child of children) {
    if (child.type !== 'file') continue;
    const dl = child.link || child.directLink;
    if (dl) servers.push({
      label   : `GoFile — ${child.name || 'file'}`,
      url     : dl,
      server  : 'gofile',
      size    : child.size ? _fmtSize(child.size) : undefined,
      bypassed: true,
      via     : 'gofile-api',
    });
  }

  return servers.length > 0 ? servers : [{ label: 'GoFile', url, server: 'gofile', bypassed: false, via: 'direct-fallback' }];
}

// ── HubCloud chain ────────────────────────────────────────────────────────

async function _chainHubcloud(url, jar) {
  const id = url.match(/\/(?:drive|d)\/([a-zA-Z0-9_-]+)/)?.[1];
  if (!id) throw new Error('HubCloud: ID not found');

  const HOSTS = ['hubcloud.mov','hubcloud.cx','hubcloud.in','hubcloud.pw'];
  let html1 = null, url1 = null;

  for (const h of HOSTS) {
    try {
      const r = await rawGet(`https://${h}/drive/${id}`, {
        referer: 'https://www.google.com/',
        timeout: 12000,
      });
      if (r.status === 200 && r.body.length > 500) { html1 = r.body; url1 = r.finalUrl; break; }
    } catch (_) {}
  }
  if (!html1) throw new Error('HubCloud: page not found');

  const tokenUrl = html1.match(/href=["'](https:\/\/gamerxyt\.com[^"']+)["']/i)?.[1]
                || html1.match(/(https?:\/\/gamerxyt\.com\/[^\s"'<>]+)/i)?.[1];
  if (!tokenUrl) throw new Error('HubCloud: token not found');

  await sleep(2600);
  const r2      = await rawGet(tokenUrl, { referer: url1, timeout: 15000 });
  const servers = _parseHubCloudPage(r2.body);

  return servers.length > 0
    ? servers.map(s => ({ ...s, bypassed: true, via: 'hubcloud-chain' }))
    : [{ label: 'HubCloud', url, server: 'hubcloud', bypassed: false, via: 'direct-fallback' }];
}

function _parseHubCloudPage(html) {
  const links = [], seen = new Set();
  const push  = (label, url, server) => {
    if (!url || !url.startsWith('http') || seen.has(url)) return;
    seen.add(url); links.push({ label, url, server });
  };
  let m;
  const r2Re = /href=["'](https:\/\/[a-z0-9]+\.r2\.cloudflarestorage\.com\/[^"']+)["']/gi;
  while ((m = r2Re.exec(html)) !== null) push('Direct Server [R2]', m[1], 'r2');
  const gpRe = /href=["'](https:\/\/gpdl\.hubcloud[^"']+)["']/gi;
  while ((m = gpRe.exec(html)) !== null) push('10Gbps Server', m[1], '10gbps');
  const pxJs = html.match(/var\s+pxl\s*=\s*["'](https?:\/\/pixeldrain[^"']+)["']/);
  if (pxJs) push('PixelDrain', pxJs[1], 'pixeldrain');
  const pxRe = /href=["'](https?:\/\/pixeldrain[^"']+)["']/gi;
  while ((m = pxRe.exec(html)) !== null) push('PixelDrain', m[1], 'pixeldrain');
  const ffRe = /href=["'](https:\/\/fuckingfast\.net\/[^"']+)["']/gi;
  while ((m = ffRe.exec(html)) !== null) push('Buzz Server', m[1], 'buzz');
  return links;
}

// ── PixelDrain chain ──────────────────────────────────────────────────────

async function _chainPixeldrain(url) {
  const id = url.match(/\/u\/([a-zA-Z0-9]+)/)?.[1];
  if (!id) return [{ label: 'PixelDrain', url, server: 'pixeldrain', bypassed: false, via: 'direct' }];
  return [{
    label   : 'PixelDrain Direct',
    url     : `https://pixeldrain.com/api/file/${id}?download`,
    server  : 'pixeldrain',
    bypassed: true,
    via     : 'pixeldrain-api',
  }];
}

// ── VikingFile chain ──────────────────────────────────────────────────────

async function _chainVikingfile(url, jar) {
  try {
    const page = await rawGet(url, {
      jar,
      referer: 'https://vikingfile.com/',
      headers: { 'Accept': 'text/html,*/*' },
      timeout: 15000,
    });

    const html    = page.body || '';
    const finalUrl = page.finalUrl || url;

    if (finalUrl !== url && !finalUrl.includes('vikingfile')) {
      return [{ label: 'VikingFile CDN', url: finalUrl, server: _guessServer(finalUrl), bypassed: true, via: 'vikingfile-redirect' }];
    }

    // look for direct download link
    const dlLink = html.match(/href=["'](https?:\/\/[^"']*(?:\.mp4|\.mkv|\.zip|\.rar|download)[^"']*)["']/i)?.[1];
    if (dlLink) return [{ label: 'VikingFile Direct', url: dlLink, server: _guessServer(dlLink), bypassed: true, via: 'vikingfile-href' }];

    // look for download button
    const btnLink = html.match(/(?:download|dl)[^>]*href=["']([^"']+)["']/i)?.[1]
                 || html.match(/href=["']([^"']+)["'][^>]*(?:download|dl)/i)?.[1];
    if (btnLink && btnLink.startsWith('http')) {
      return [{ label: 'VikingFile', url: btnLink, server: _guessServer(btnLink), bypassed: true, via: 'vikingfile-btn' }];
    }
  } catch (_) {}

  return [{ label: 'VikingFile', url, server: 'vikingfile', bypassed: false, via: 'direct-fallback' }];
}

// ── MegaUp chain ──────────────────────────────────────────────────────────

async function _chainMegaup(url, jar) {
  try {
    const page     = await rawGet(url, { jar, referer: 'https://megaup.net/', timeout: 15000 });
    const html     = page.body || '';
    const finalUrl = page.finalUrl || url;

    // direct redirect
    if (finalUrl !== url && !finalUrl.includes('megaup')) {
      return [{ label: 'MegaUp CDN', url: finalUrl, server: _guessServer(finalUrl), bypassed: true, via: 'megaup-redirect' }];
    }

    // find download link
    const dlLink = html.match(/href=["'](https?:\/\/[^"']*(?:\.mp4|\.mkv|\.zip|\.rar)[^"']*)["']/i)?.[1]
                || html.match(/(?:download_url|direct_link)\s*[:=]\s*["']([^"']+)["']/i)?.[1];
    if (dlLink) return [{ label: 'MegaUp Direct', url: dlLink, server: _guessServer(dlLink), bypassed: true, via: 'megaup-href' }];
  } catch (_) {}

  // megaup direct links are usually already direct
  return [{ label: 'MegaUp Direct', url, server: 'megaup', bypassed: false, via: 'direct' }];
}

// ── Send.Now chain ────────────────────────────────────────────────────────

async function _chainSendnow(url, jar) {
  try {
    const page     = await rawGet(url, { jar, referer: 'https://send.now/', timeout: 15000 });
    const finalUrl = page.finalUrl || url;

    if (finalUrl !== url && !finalUrl.includes('send.now')) {
      return [{ label: 'Send.Now CDN', url: finalUrl, server: _guessServer(finalUrl), bypassed: true, via: 'sendnow-redirect' }];
    }

    const html   = page.body || '';
    const dlLink = html.match(/href=["'](https?:\/\/[^"']*(?:\.mp4|\.mkv|\.zip|download)[^"']*)["']/i)?.[1];
    if (dlLink) return [{ label: 'Send.Now Direct', url: dlLink, server: _guessServer(dlLink), bypassed: true, via: 'sendnow-href' }];
  } catch (_) {}

  return [{ label: 'Send.Now', url, server: 'sendnow', bypassed: false, via: 'direct' }];
}

// ── Generic HTML link parser ──────────────────────────────────────────────

function _parseHtmlLinks(html) {
  const links = [], seen = new Set();
  const push  = (label, url, server) => {
    url = url.replace(/["'\s]+$/, '').trim();
    if (!url || !url.startsWith('http') || seen.has(url)) return;
    seen.add(url);
    links.push({ label, url, server });
  };
  let m;
  const patterns = [
    [/href=["'](https?:\/\/[^"']*\.r2\.cloudflarestorage[^"']+)["']/gi, 'Direct Server [R2]', 'r2'],
    [/href=["'](https?:\/\/[^"']*\.r2\.dev\/[^"']+)["']/gi,             'Cloud [R2]',         'r2'],
    [/href=["'](https?:\/\/pixeldrain[^"']+)["']/gi,                     'PixelDrain',         'pixeldrain'],
    [/href=["'](https?:\/\/gofile\.io\/d\/[^"']+)["']/gi,               'GoFile',             'gofile'],
    [/href=["'](https?:\/\/mega\.nz\/[^"']+)["']/gi,                    'Mega',               'mega'],
    [/href=["'](https?:\/\/drive\.google\.com\/[^"']+)["']/gi,          'Google Drive',       'gdrive'],
    [/href=["'](https?:\/\/fuckingfast\.net\/[^"']+)["']/gi,            'FuckingFast',        'fuckingfast'],
    [/href=["'](https?:\/\/[^"']*buzzheavier[^"']+)["']/gi,             'BuzzHeavier',        'buzzheavier'],
    [/href=["'](https?:\/\/1fichier\.com\/[^"']+)["']/gi,               '1Fichier',           '1fichier'],
    [/href=["'](https?:\/\/mediafire[^"']+)["']/gi,                     'MediaFire',          'mediafire'],
    [/href=["'](https?:\/\/hubcloud\.[a-z]+\/[^"']+)["']/gi,            'HubCloud',           'hubcloud'],
    [/href=["'](https?:\/\/[^"']+(?:\.mp4|\.mkv|\.zip|\.rar)[^"']*)["']/gi, 'Direct File',   'direct'],
  ];
  for (const [re, label, server] of patterns) {
    while ((m = re.exec(html)) !== null) push(label, m[1], server);
  }
  return links;
}

// ── Page link parser (fastilinks view-well) ───────────────────────────────

function _parseLinks(html) {
  const links = [], seen = new Set();
  const push  = (label, url, server) => {
    url = url.replace(/["'\s]+$/, '').trim();
    if (!url || !url.startsWith('http') || seen.has(url)) return;
    seen.add(url);
    links.push({ label, url, server });
  };

  const wellMatch = html.match(/<div[^>]*class=["'][^"']*view-well[^"']*["'][^>]*>([\s\S]*?)<\/div>/i);
  const target    = wellMatch ? wellMatch[1] : html;

  let m;
  const hrefRe = /href=["']([^"']{10,})["']/gi;
  while ((m = hrefRe.exec(target)) !== null) {
    const url    = m[1].replace(/["'\s]+$/, '').trim();
    if (!url.startsWith('http')) continue;
    const server = _guessServer(url);
    const label  = _guessLabel(url);
    push(label, url, server);
  }

  return links;
}

// ── Helpers ───────────────────────────────────────────────────────────────

function _extractCsrf(html) {
  const m = html.match(/<input[^>]+name=["'](_csrf_token_[^"']+)["'][^>]+value=["']([^"']+)["']/i)
         || html.match(/<input[^>]+value=["']([^"']+)["'][^>]+name=["'](_csrf_token_[^"']+)["']/i);
  if (!m) return null;
  const isNameFirst = m[1].startsWith('_csrf');
  return { name: isNameFirst ? m[1] : m[2], value: isNameFirst ? m[2] : m[1] };
}

function _guessServer(url) {
  if (url.includes('gdflix'))          return 'gdflix';
  if (url.includes('drivehub'))        return 'drivehub';
  if (url.includes('gofile.io'))       return 'gofile';
  if (url.includes('vikingfile'))      return 'vikingfile';
  if (url.includes('megaup'))          return 'megaup';
  if (url.includes('uploadhub'))       return 'uploadhub';
  if (url.includes('send.now'))        return 'sendnow';
  if (url.includes('pixeldrain'))      return 'pixeldrain';
  if (url.includes('hubcloud'))        return 'hubcloud';
  if (url.includes('mega.nz'))         return 'mega';
  if (url.includes('drive.google'))    return 'gdrive';
  if (url.includes('mediafire'))       return 'mediafire';
  if (url.includes('buzzheavier'))     return 'buzzheavier';
  if (url.includes('fuckingfast'))     return 'fuckingfast';
  if (url.includes('1fichier'))        return '1fichier';
  if (url.includes('r2.cloudflare') || url.includes('r2.dev')) return 'r2';
  if (url.includes('filebee'))         return 'filebee';
  if (url.includes('t.me'))            return 'telegram';
  if (url.includes('busycdn') || url.includes('foxcloud') || url.includes('workers.dev')) return 'busycdn';
  return 'direct';
}

function _guessLabel(url) {
  if (url.includes('gdflix'))          return 'GDFlix';
  if (url.includes('drivehub'))        return 'DriveHub';
  if (url.includes('gofile.io'))       return 'GoFile';
  if (url.includes('vikingfile'))      return 'VikingFile';
  if (url.includes('megaup'))          return 'MegaUp';
  if (url.includes('uploadhub'))       return 'UploadHub';
  if (url.includes('send.now'))        return 'Send.Now';
  if (url.includes('pixeldrain'))      return 'PixelDrain';
  if (url.includes('hubcloud'))        return 'HubCloud';
  if (url.includes('mega.nz'))         return 'Mega';
  if (url.includes('drive.google'))    return 'Google Drive';
  if (url.includes('mediafire'))       return 'MediaFire';
  if (url.includes('buzzheavier'))     return 'BuzzHeavier';
  if (url.includes('fuckingfast'))     return 'FuckingFast';
  if (url.includes('1fichier'))        return '1Fichier';
  if (url.includes('r2.cloudflare') || url.includes('r2.dev')) return 'Direct Server';
  if (url.includes('filebee'))         return 'FileBee';
  if (url.includes('t.me'))            return 'Telegram';
  return 'Download Link';
}

function _parseMeta(html, fallbackId) {
  const meta  = { filename: fallbackId };
  const title = html.match(/<title[^>]*>([^<]{5,200})<\/title>/i);
  if (title) meta.title = title[1].trim();
  const date  = html.match(/Created On<\/i>\s*<em[^>]*>([^<]+)<\/em>/i);
  if (date)  meta.created = date[1].trim();
  return meta;
}

function _fmtSize(bytes) {
  if (!bytes) return undefined;
  const units = ['B','KB','MB','GB','TB'];
  let i = 0;
  while (bytes >= 1024 && i < 4) { bytes /= 1024; i++; }
  return `${bytes.toFixed(1)} ${units[i]}`;
}

module.exports = new Fastilinks();
