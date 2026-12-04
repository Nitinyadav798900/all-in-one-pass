'use strict';

const BaseSite = require('../site-base');
const { rawGet, rawPost, sleep, CookieJar } = require('../http');

class MVLink extends BaseSite {
  constructor() {
    super();
    this.name    = 'MVLink';
    this.id      = 'mvlink';
    this.version = '3.1.0';
    this.domains = [
      'mvlink.blog', 'mvlink.in', 'mvlink.lol',
      'mvlink.top',  'mvlink.art',
    ];
  }

  extract(url) {
    const u = new URL(url);
    const m = u.pathname.match(/\/([a-zA-Z0-9_-]+)\/?$/);
    if (!m) throw new Error('MVLink: cannot extract post ID');
    return { id: m[1], host: u.hostname };
  }

  validate(html) {
    return {
      valid : html.includes('hshare') || html.includes('get-link-btn'),
      reason: 'Missing MVLink structure',
    };
  }

  async bypass(url) {
    const { id, host } = this.extract(url);
    const jar = new CookieJar();

    // ── Stage 1: GET post page ────────────────────────────────────────
    let html1 = '';
    try {
      const page = await rawGet(url, {
        jar,
        referer : `https://${host}/`,
        headers : {
          'Sec-Fetch-Site': 'none',
          'Sec-Fetch-Mode': 'navigate',
          'Sec-Fetch-Dest': 'document',
        },
        timeout: 12000,
      });
      if (page.status >= 400) throw new Error(`HTTP ${page.status}`);
      html1 = page.body || '';
    } catch (e) {
      throw new Error(`MVLink: page fetch failed — ${e.message}`);
    }

    // ── Extract hshare link ───────────────────────────────────────────
    const hsMatch = html1.match(/href=["'](https?:\/\/hshare\.[a-z]+\/\?id=([^"'&\s<>]+))["']/i)
                 || html1.match(/(https?:\/\/hshare\.[a-z]+\/\?id=([^"'\s<>&]+))/i);

    if (!hsMatch) {
      console.error('[mvlink] html snippet:', html1.slice(0, 1500));
      throw new Error('MVLink: hshare link not found');
    }

    const hshareUrl  = hsMatch[1];
    const rawFileId  = _safeDecode(hsMatch[2]);
    const hshareHost = _safeHost(hshareUrl, 'hshare.lol');

    console.log(`[mvlink] hshare: ${hshareUrl}`);
    console.log(`[mvlink] fileId: ${rawFileId.slice(0, 60)}`);

    // ── Extract AJAX URL ──────────────────────────────────────────────
    const ajaxMatch = html1.match(/AJAX_URL\s*=\s*['"]([^'"]+admin-ajax\.php[^'"]*)['"]/i)
                   || html1.match(/['"]([^'"]+\/wp-admin\/admin-ajax\.php)['"]/i);
    const ajaxUrl   = ajaxMatch
      ? ajaxMatch[1]
      : `https://${host}/wp-admin/admin-ajax.php`;

    console.log(`[mvlink] ajaxUrl: ${ajaxUrl}`);

    // ── Stage 2: hindshare_sign AJAX ─────────────────────────────────
    let signedUrl = null;
    const encodedId = _urlSafeBase64Encode(rawFileId);
    console.log(`[mvlink] encodedId: ${encodedId.slice(0, 40)}`);

    try {
      await sleep(400);

      // body must be string — http.js rawPost passes it as-is after fix
      const postBody = `action=hindshare_sign&d=${encodeURIComponent(encodedId)}`;

      const ajaxRes = await rawPost(ajaxUrl, postBody, {
        jar,
        referer : url,
        headers : {
          'Content-Type'    : 'application/x-www-form-urlencoded; charset=UTF-8',
          'Accept'          : 'application/json, text/javascript, */*; q=0.01',
          'X-Requested-With': 'XMLHttpRequest',
          'Origin'          : `https://${host}`,
          'Sec-Fetch-Dest'  : 'empty',
          'Sec-Fetch-Mode'  : 'cors',
          'Sec-Fetch-Site'  : 'same-origin',
        },
        timeout: 10000,
      });

      const body = ajaxRes.body || '';
      console.log(`[mvlink] AJAX ${ajaxRes.status}: ${body.slice(0, 300)}`);

      try {
        const json = JSON.parse(body);
        if (json.success && json.data?.url) signedUrl = json.data.url;
        else if (json.url)                  signedUrl = json.url;
      } catch (_) {
        const m = body.match(/"url"\s*:\s*"(https?:[^"]+)"/);
        if (m) signedUrl = m[1].replace(/\\\//g, '/');
      }
    } catch (e) {
      console.warn(`[mvlink] AJAX error: ${e.message}`);
    }

    if (!signedUrl) {
      signedUrl = `https://${hshareHost}/dl/${encodedId}`;
      console.warn(`[mvlink] using fallback signed URL: ${signedUrl}`);
    }

    console.log(`[mvlink] signedUrl: ${signedUrl}`);

    // ── Stage 3: GET hshare signed/dl page ───────────────────────────
    let html2 = '', html2FinalUrl = signedUrl;
    try {
      await sleep(500);
      const dlPage = await rawGet(signedUrl, {
        jar,
        referer : url,
        headers : {
          'Sec-Fetch-Dest': 'document',
          'Sec-Fetch-Mode': 'navigate',
          'Sec-Fetch-Site': 'cross-site',
        },
        timeout: 12000,
      });
      if (dlPage.status < 400) {
        html2        = dlPage.body || '';
        html2FinalUrl = dlPage.finalUrl || signedUrl;
      } else {
        console.warn(`[mvlink] dl page HTTP ${dlPage.status}`);
      }
    } catch (e) {
      console.warn(`[mvlink] dl page fetch: ${e.message}`);
    }

    console.log(`[mvlink] dl page len=${html2.length} finalUrl=${html2FinalUrl.slice(0,80)}`);

    // ── Stage 4: Extract links ────────────────────────────────────────
    let servers = _extractDlLinks(html2, html2FinalUrl);

    // Try hshare f.php page (HindShare page — has GDShine + hcloud)
    const fMatch = (html2 + html1).match(
      /href=["'](https?:\/\/hshare\.[a-z]+\/f\.php[^"'<>]+)["']/i
    );
    if (fMatch) {
      try {
        await sleep(300);
        const fp = await rawGet(fMatch[1], {
          jar,
          referer : html2FinalUrl,
          headers : { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'navigate' },
          timeout : 10000,
        });
        if (fp.status < 400) {
          const fLinks = _extractDlLinks(fp.body || '', fp.finalUrl || fMatch[1]);
          const fSeen  = new Set(servers.map(s => s.url));
          for (const l of fLinks) if (!fSeen.has(l.url)) { fSeen.add(l.url); servers.push(l); }
        }
      } catch (e) { console.warn(`[mvlink] f.php: ${e.message}`); }
    }

    // ── Stage 4.5: Resolve hcloud → workers.dev ──────────────────────
    const expanded = [];
    for (const link of servers) {
      if (link.server === 'hcloud') {
        try {
          const hl = await _resolveHcloud(link.url, html2FinalUrl, jar);
          if (hl.length > 0) { expanded.push(...hl); continue; }
        } catch (e) { console.warn(`[mvlink] hcloud: ${e.message}`); }
      }
      expanded.push(link);
    }
    servers = expanded;

    // ── Stage 5: Resolve workers.dev → CDN ───────────────────────────
    const finalServers = [], seen = new Set();

    for (const link of servers) {
      if (link.server === 'workers') {
        try {
          const r = await _resolveWorkers(link.url, html2FinalUrl, jar);
          if (r && !seen.has(r.url)) {
            seen.add(r.url);
            finalServers.push({ ...r, label: link.label || 'Workers CDN', via: link.via || 'mvlink→workers' });
            await sleep(100);
            continue;
          }
        } catch (e) { console.warn(`[mvlink] workers: ${e.message}`); }
      }
      if (!seen.has(link.url)) { seen.add(link.url); finalServers.push(link); }
    }

    const result = (finalServers.length > 0 ? finalServers : servers);
    if (result.length === 0) throw new Error('MVLink: no download links found');

    result.sort((a, b) => _priority(a.server) - _priority(b.server));

    return this._result(id, _parseMeta(html1, html2, id), result, {
      source_url : url,
      hshare_url : hshareUrl,
      signed_url : signedUrl,
      link_count : result.length,
    });
  }
}

// ── Resolve hcloud.ink → workers.dev page ────────────────────────────────

async function _resolveHcloud(url, referer, jar) {
  // Step 1: base64 decode ?url= param
  let decodedUrl;
  try {
    const p = new URL(url).searchParams.get('url');
    if (!p) throw new Error('no url param');
    decodedUrl = Buffer.from(p, 'base64').toString('utf-8');
    console.log(`[hcloud] decoded: ${decodedUrl.slice(0, 100)}`);
  } catch (e) {
    throw new Error(`hcloud decode: ${e.message}`);
  }

  // Step 2: inner url double-decode
  let innerUrl = null;
  try {
    const inner = new URL(decodedUrl).searchParams.get('url');
    if (inner) innerUrl = Buffer.from(inner, 'base64').toString('utf-8');
  } catch (_) {}

  // Step 3: GET decoded URL
  await sleep(300);
  let html = '', finalUrl = decodedUrl;
  try {
    const r = await rawGet(decodedUrl, {
      jar, referer,
      headers : { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' },
      timeout : 12000,
    });
    if (r.status < 400) { html = r.body || ''; finalUrl = r.finalUrl || decodedUrl; }
    else console.warn(`[hcloud] HTTP ${r.status}`);
  } catch (e) { console.warn(`[hcloud] fetch: ${e.message}`); }

  return _parseWorkersLinks(html, finalUrl, innerUrl, 'mvlink→hcloud');
}

// ── Resolve workers.dev → actual CDN ─────────────────────────────────────

async function _resolveWorkers(url, referer, jar) {
  try {
    const r = await rawGet(url, {
      jar, referer,
      headers : { 'Accept': '*/*', 'Sec-Fetch-Mode': 'cors', 'Sec-Fetch-Dest': 'empty' },
      timeout : 15000,
    });

    const finalUrl = r.finalUrl || url;
    const ct       = (r.headers?.['content-type'] || '').toLowerCase();
    const cd       = (r.headers?.['content-disposition'] || '').toLowerCase();

    // Redirected away from workers
    if (finalUrl !== url && !finalUrl.includes('.workers.dev')) {
      return { url: finalUrl, server: _guessServer(finalUrl), bypassed: true, resumable: true };
    }

    // Actual file response
    if (ct.includes('video') || ct.includes('octet-stream') || cd.includes('attachment')) {
      return { url, server: 'workers', bypassed: true, resumable: true };
    }

    // Meta refresh in body
    const mr = (r.body || '').match(/<meta[^>]+http-equiv=["']refresh["'][^>]+content=["'][^;]+;\s*url=([^"']+)["']/i);
    if (mr) return { url: mr[1].trim(), server: _guessServer(mr[1]), bypassed: true, resumable: true };

  } catch (e) {
    console.warn(`[workers] ${e.message}`);
  }

  // workers IS the endpoint
  return { url, server: 'workers', bypassed: true, resumable: true };
}

// ── Parse workers.dev + other links from HTML ─────────────────────────────

function _parseWorkersLinks(html, finalUrl, innerUrl, via) {
  const links = [], seen = new Set();
  let m;

  const push = (label, rawUrl, server, extra = {}) => {
    const u = (rawUrl || '').replace(/&amp;/g, '&').trim().replace(/["'\s>]+$/, '');
    if (!u || !u.startsWith('http') || seen.has(u)) return;
    if (_isNoise(u)) return;
    seen.add(u);
    links.push({ label, url: u, server, bypassed: false, via, ...extra });
  };

  // workers.dev with download-btnN id — both attribute orders
  const wR1 = /href=["'](https?:\/\/[^"'<>]*\.workers\.dev\/[^"'<>]+)["'][^>]*id=["']download-btn(\d+)["']/gi;
  while ((m = wR1.exec(html)) !== null) push(`Server ${m[2]}`, m[1], 'workers', { resumable: true });

  const wR2 = /id=["']download-btn(\d+)["'][^>]*href=["'](https?:\/\/[^"'<>]*\.workers\.dev\/[^"'<>]+)["']/gi;
  while ((m = wR2.exec(html)) !== null) push(`Server ${m[1]}`, m[2], 'workers', { resumable: true });

  // class="button" workers
  const wR3 = /href=["'](https?:\/\/[^"'<>]*\.workers\.dev\/[^"'<>]+)["'][^>]*class=["'][^"']*button[^"']*["']/gi;
  while ((m = wR3.exec(html)) !== null) push('Workers CDN', m[1], 'workers', { resumable: true });

  // brute force workers.dev URLs
  const wR4 = /https?:\/\/[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev\/\?[^\s"'<>&]+(?:(?:&amp;|&)[^\s"'<>&]+)*/gi;
  while ((m = wR4.exec(html)) !== null) push(`Workers ${links.length + 1}`, m[0], 'workers', { resumable: true });

  // R2
  const rR5 = /href=["'](https?:\/\/[^"'<>]+\.r2\.(?:dev|cloudflarestorage\.com)\/[^"'<>]+)["']/gi;
  while ((m = rR5.exec(html)) !== null) push('R2 Direct', m[1], 'r2', { bypassed: true, resumable: true });

  // GDShine
  const rR6 = /href=["'](https?:\/\/gdshine\.[a-z]+\/[^"'<>]+)["']/gi;
  while ((m = rR6.exec(html)) !== null) push('GDShine', m[1], 'gdshine');

  // Direct file links (.mkv .mp4 etc)
  const rR7 = /href=["'](https?:\/\/[^"'<>]+\.(?:mkv|mp4|avi|zip|rar|7z)[^"'<>]*)["']/gi;
  while ((m = rR7.exec(html)) !== null) push('Direct File', m[1], 'direct', { bypassed: true });

  // Page redirected to workers
  if (finalUrl?.includes('.workers.dev') && !seen.has(finalUrl)) {
    push('Workers CDN', finalUrl, 'workers', { bypassed: true, resumable: true });
  }

  // Fallback: meta refresh / JS redirect / inner URL
  if (links.length === 0) {
    const mr = html.match(/<meta[^>]+http-equiv=["']refresh["'][^>]+content=["'][^;]+;\s*url=([^"']+)["']/i);
    if (mr) push('Redirect', mr[1].trim(), _guessServer(mr[1]));

    const jr = html.match(/window\.location(?:\.href)?\s*=\s*["'](https?:\/\/[^"']+)["']/i);
    if (jr) push('JS Redirect', jr[1], _guessServer(jr[1]));

    if (innerUrl?.includes('.workers.dev')) push('Workers', innerUrl, 'workers', { resumable: true });
  }

  console.log(`[hcloud] ${links.length} links`);
  return links;
}

// ── Extract links from hshare dl/f.php HTML ──────────────────────────────

function _extractDlLinks(html, referer) {
  if (!html) return [];
  return _parseWorkersLinks(html, referer, null, 'hshare');
}

// ── URL-safe base64 (mirrors hindshare JS) ───────────────────────────────

function _urlSafeBase64Encode(str) {
  try {
    const utf8 = encodeURIComponent(str).replace(
      /%([0-9A-F]{2})/g,
      (_, p) => String.fromCharCode(parseInt(p, 16))
    );
    return Buffer.from(utf8, 'binary').toString('base64')
      .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  } catch (_) {
    return Buffer.from(str).toString('base64')
      .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
}

// ── Helpers ───────────────────────────────────────────────────────────────

function _safeDecode(s) {
  try { return decodeURIComponent(s); } catch (_) { return s; }
}

function _safeHost(url, fallback) {
  try { return new URL(url).hostname; } catch (_) { return fallback; }
}

function _isNoise(url) {
  const noisy = [
    'cloudflareinsights', 'googleapis.com', 'bootstrapcdn.com',
    'jquery.com', 'google.com/recaptcha', 'gstatic.com',
  ];
  return noisy.some(n => url.includes(n));
}

function _parseMeta(html1, html2, fallback) {
  const meta = { filename: fallback };
  try {
    const t = html1.match(/<title[^>]*>([^<]+)<\/title>/i);
    if (t) meta.title = t[1].trim();
    const fn = html2.match(/(?:File\s*Name|Name)\s*:\s*(?:<[^>]+>)?\s*([^\n<"']{5,200})/i);
    if (fn) meta.filename = fn[1].replace(/<[^>]+>/g, '').trim();
    const sz = html2.match(/Size[^:]*:\s*([0-9.]+ (?:MB|GB|KB|TB))/i);
    if (sz) meta.size = sz[1];
    const ty = html2.match(/Type\s*:\s*(?:<[^>]+>)?\s*([^\n<"']{3,60})/i);
    if (ty) meta.type = ty[1].replace(/<[^>]+>/g, '').trim();
  } catch (_) {}
  return meta;
}

function _guessServer(url) {
  const u = (url || '').toLowerCase();
  if (u.includes('.workers.dev'))  return 'workers';
  if (u.includes('r2.dev') || u.includes('r2.cloudflare')) return 'r2';
  if (u.includes('gdshine'))       return 'gdshine';
  if (u.includes('hcloud'))        return 'hcloud';
  if (u.includes('drive.google'))  return 'gdrive';
  if (u.includes('mega.nz'))       return 'mega';
  if (u.includes('pixeldrain'))    return 'pixeldrain';
  if (u.includes('gofile'))        return 'gofile';
  if (u.includes('mediafire'))     return 'mediafire';
  if (u.includes('buzzheavier'))   return 'buzzheavier';
  if (u.includes('fuckingfast'))   return 'fuckingfast';
  return 'direct';
}

function _priority(server) {
  const p = {
    r2:0, workers:1, gdshine:2, hcloud:3,
    pixeldrain:4, gofile:5, gdrive:6,
    mega:7, mediafire:8, buzzheavier:9,
    fuckingfast:10, direct:20,
  };
  return p[server] ?? 50;
}

module.exports = new MVLink();
