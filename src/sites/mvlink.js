'use strict';

const BaseSite = require('../site-base');
const { rawGet, rawPost, sleep, CookieJar } = require('../http');

class MVLink extends BaseSite {
  constructor() {
    super();
    this.name    = 'MVLink';
    this.id      = 'mvlink';
    this.version = '3.0.0';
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
          'Accept'          : 'text/html,application/xhtml+xml,*/*;q=0.8',
          'Accept-Language' : 'en-US,en;q=0.9',
          'Sec-Fetch-Dest'  : 'document',
          'Sec-Fetch-Mode'  : 'navigate',
          'Sec-Fetch-Site'  : 'none',
        },
        timeout: 12000,
      });
      if (page.status >= 400) throw new Error(`MVLink: HTTP ${page.status}`);
      html1 = page.body || '';
    } catch (e) {
      throw new Error(`MVLink: page fetch failed — ${e.message}`);
    }

    // ── Extract hshare link ───────────────────────────────────────────
    const hsMatch = html1.match(/href=["'](https?:\/\/hshare\.[a-z]+\/\?id=([^"'&\s]+))["']/i)
                 || html1.match(/(https?:\/\/hshare\.[a-z]+\/\?id=([^"'\s<>&]+))/i);

    if (!hsMatch) {
      throw new Error('MVLink: hshare link not found in page');
    }

    const hshareUrl  = hsMatch[1];
    const rawFileId  = _safeDecodeURI(hsMatch[2]);
    const hshareHost = (() => { try { return new URL(hshareUrl).hostname; } catch { return 'hshare.lol'; } })();

    console.log(`[mvlink] hshare: ${hshareUrl.slice(0, 80)}`);

    // ── Extract AJAX URL ──────────────────────────────────────────────
    const ajaxMatch = html1.match(/AJAX_URL\s*=\s*['"]([^'"]+admin-ajax\.php[^'"]*)['"]/)
                   || html1.match(/['"]([^'"]+\/wp-admin\/admin-ajax\.php)['"]/);
    const ajaxUrl   = ajaxMatch
      ? ajaxMatch[1]
      : `https://${host}/wp-admin/admin-ajax.php`;

    // ── Stage 2: hindshare_sign AJAX ─────────────────────────────────
    let signedUrl = null;
    try {
      const encodedId = _urlSafeBase64Encode(rawFileId);
      await sleep(400);

      const formData = new URLSearchParams({
        action: 'hindshare_sign',
        d     : encodedId,
      });

      const ajaxRes = await rawPost(ajaxUrl, formData.toString(), {
        jar,
        referer : url,
        headers : {
          'Content-Type'    : 'application/x-www-form-urlencoded; charset=UTF-8',
          'Accept'          : 'application/json, */*; q=0.01',
          'X-Requested-With': 'XMLHttpRequest',
          'Origin'          : `https://${host}`,
          'Sec-Fetch-Dest'  : 'empty',
          'Sec-Fetch-Mode'  : 'cors',
          'Sec-Fetch-Site'  : 'same-origin',
        },
        timeout: 12000,
      });

      const body = ajaxRes.body || '';
      console.log(`[mvlink] AJAX ${ajaxRes.status}: ${body.slice(0, 200)}`);

      try {
        const json = JSON.parse(body);
        signedUrl  = (json.success && json.data?.url) ? json.data.url
                   : json.url || null;
      } catch (_) {
        const m = body.match(/"url"\s*:\s*"(https?:\\?\/\\?\/[^"]+)"/);
        if (m) signedUrl = m[1].replace(/\\\//g, '/');
      }

      if (!signedUrl) {
        signedUrl = `https://${hshareHost}/dl/${encodedId}`;
        console.warn(`[mvlink] AJAX no URL, fallback: ${signedUrl}`);
      }
    } catch (e) {
      // AJAX failed — try constructed URL
      const encodedId = _urlSafeBase64Encode(rawFileId);
      signedUrl = `https://${hshareHost}/dl/${encodedId}`;
      console.warn(`[mvlink] AJAX error: ${e.message}, using: ${signedUrl}`);
    }

    console.log(`[mvlink] signed URL: ${signedUrl}`);

    // ── Stage 3: GET hshare signed page ──────────────────────────────
    let html2 = '';
    try {
      await sleep(500);
      const dlPage = await rawGet(signedUrl, {
        jar,
        referer : url,
        headers : {
          'Accept'          : 'text/html,application/xhtml+xml,*/*;q=0.8',
          'Accept-Language' : 'en-US,en;q=0.9',
          'Sec-Fetch-Dest'  : 'document',
          'Sec-Fetch-Mode'  : 'navigate',
          'Sec-Fetch-Site'  : 'cross-site',
        },
        timeout: 12000,
      });
      if (dlPage.status < 400) html2 = dlPage.body || '';
      else console.warn(`[mvlink] dl page HTTP ${dlPage.status}`);
    } catch (e) {
      console.warn(`[mvlink] dl page fetch failed: ${e.message}`);
    }

    // ── Stage 4: Extract links from dl page ──────────────────────────
    let servers = _extractDlLinks(html2, signedUrl);

    // Try hshare f.php page
    const fPageMatch = (html2 + html1).match(
      /href=["'](https?:\/\/hshare\.[a-z]+\/f\.php[^"']+)["']/i
    );
    if (fPageMatch) {
      try {
        await sleep(300);
        const fPage = await rawGet(fPageMatch[1], {
          jar,
          referer : signedUrl,
          headers : { 'Accept': 'text/html,*/*' },
          timeout : 10000,
        });
        if (fPage.status < 400) {
          const fLinks = _extractDlLinks(fPage.body || '', fPageMatch[1]);
          const fSeen  = new Set(servers.map(s => s.url));
          for (const l of fLinks) {
            if (!fSeen.has(l.url)) { fSeen.add(l.url); servers.push(l); }
          }
        }
      } catch (e) {
        console.warn(`[mvlink] f.php: ${e.message}`);
      }
    }

    // ── Stage 4.5: Resolve hcloud → workers.dev ──────────────────────
    const expanded = [];
    for (const link of servers) {
      if (link.server === 'hcloud') {
        try {
          const hLinks = await _resolveHcloud(link.url, signedUrl, jar);
          if (hLinks.length > 0) { expanded.push(...hLinks); continue; }
        } catch (e) {
          console.warn(`[mvlink] hcloud: ${e.message}`);
        }
      }
      expanded.push(link);
    }
    servers = expanded;

    // ── Stage 5: Resolve workers.dev ─────────────────────────────────
    const finalServers = [];
    const seen         = new Set();

    for (const link of servers) {
      if (link.server === 'workers') {
        try {
          const resolved = await _resolveWorkers(link.url, signedUrl, jar);
          if (resolved && !seen.has(resolved.url)) {
            seen.add(resolved.url);
            finalServers.push({
              ...resolved,
              label: link.label || 'Workers CDN',
              via  : link.via   || 'mvlink→workers',
            });
            await sleep(100);
            continue;
          }
        } catch (e) {
          console.warn(`[mvlink] workers: ${e.message}`);
        }
      }
      if (!seen.has(link.url)) {
        seen.add(link.url);
        finalServers.push(link);
      }
    }

    const result = finalServers.length > 0 ? finalServers : servers;

    if (result.length === 0) {
      throw new Error('MVLink: no download links found after all stages');
    }

    result.sort((a, b) => _priority(a.server) - _priority(b.server));

    return this._result(id, _parseMeta(html1, html2, id), result, {
      source_url : url,
      hshare_url : hshareUrl,
      signed_url : signedUrl,
      link_count : result.length,
    });
  }
}

// ── Resolve hcloud ────────────────────────────────────────────────────────

async function _resolveHcloud(url, referer, jar) {
  let decodedUrl;
  try {
    const urlParam = new URL(url).searchParams.get('url');
    if (!urlParam) throw new Error('no url param');
    decodedUrl = Buffer.from(urlParam, 'base64').toString('utf-8');
    console.log(`[hcloud] decoded: ${decodedUrl.slice(0, 100)}`);
  } catch (e) {
    throw new Error(`hcloud decode failed: ${e.message}`);
  }

  // Double-decode inner url param
  let innerUrl = null;
  try {
    const p = new URL(decodedUrl);
    const b = p.searchParams.get('url');
    if (b) innerUrl = Buffer.from(b, 'base64').toString('utf-8');
  } catch (_) {}

  await sleep(300);

  let html = '', finalUrl = decodedUrl;
  try {
    const r = await rawGet(decodedUrl, {
      jar,
      referer,
      headers : {
        'Accept'         : 'text/html,application/xhtml+xml,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
        'Sec-Fetch-Dest' : 'document',
        'Sec-Fetch-Mode' : 'navigate',
        'Sec-Fetch-Site' : 'cross-site',
      },
      timeout: 12000,
    });
    if (r.status < 400) {
      html     = r.body || '';
      finalUrl = r.finalUrl || decodedUrl;
    }
  } catch (e) {
    console.warn(`[hcloud] fetch failed: ${e.message}`);
  }

  const links = [], seen = new Set();
  let m;

  const push = (label, rawUrl, server, extra = {}) => {
    const u = (rawUrl || '').trim().replace(/&amp;/g, '&').replace(/["'\s>]+$/, '');
    if (!u || !u.startsWith('http') || seen.has(u)) return;
    if (u.includes('cloudflareinsights') || u.includes('bootstrapcdn') ||
        u.includes('jquery.com') || u.includes('googleapis.com')) return;
    seen.add(u);
    links.push({ label, url: u, server, bypassed: false, via: 'mvlink→hcloud', ...extra });
  };

  // workers.dev with download-btnN id
  const r1 = /href=["'](https?:\/\/[^"'<>]*\.workers\.dev\/[^"'<>]+)["'][^>]*id=["']download-btn(\d+)["']/gi;
  while ((m = r1.exec(html)) !== null) push(`Server ${m[2]}`, m[1], 'workers', { resumable: true });

  const r2 = /id=["']download-btn(\d+)["'][^>]*href=["'](https?:\/\/[^"'<>]*\.workers\.dev\/[^"'<>]+)["']/gi;
  while ((m = r2.exec(html)) !== null) push(`Server ${m[1]}`, m[2], 'workers', { resumable: true });

  // class=button workers
  const r3 = /href=["'](https?:\/\/[^"'<>]*\.workers\.dev\/[^"'<>]+)["'][^>]*class=["'][^"']*button[^"']*["']/gi;
  while ((m = r3.exec(html)) !== null) push('Workers CDN', m[1], 'workers', { resumable: true });

  // brute force workers.dev URLs
  const r4 = /https?:\/\/[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev\/\?[^\s"'<>&]+(?:&[^\s"'<>&]+)*/gi;
  while ((m = r4.exec(html)) !== null) push(`Workers ${links.length + 1}`, m[0].replace(/&amp;/g,'&'), 'workers', { resumable: true });

  // R2
  const r5 = /href=["'](https?:\/\/[^"'<>]+\.r2\.(?:dev|cloudflarestorage\.com)\/[^"'<>]+)["']/gi;
  while ((m = r5.exec(html)) !== null) push('R2 Direct', m[1], 'r2', { bypassed: true, resumable: true });

  // GDShine
  const r6 = /href=["'](https?:\/\/gdshine\.[a-z]+\/[^"'<>]+)["']/gi;
  while ((m = r6.exec(html)) !== null) push('GDShine', m[1], 'gdshine');

  // Direct file
  const r7 = /href=["'](https?:\/\/[^"'<>]+\.(?:mkv|mp4|avi|zip|rar|7z)[^"'<>]*)["']/gi;
  while ((m = r7.exec(html)) !== null) push('Direct File', m[1], 'direct', { bypassed: true });

  // Redirected to workers
  if (finalUrl !== decodedUrl && finalUrl.includes('.workers.dev')) {
    push('Workers Direct', finalUrl, 'workers', { bypassed: true, resumable: true });
  }

  // Fallbacks
  if (links.length === 0) {
    const mr = html.match(/<meta[^>]+http-equiv=["']refresh["'][^>]+content=["'][^;]+;\s*url=([^"']+)["']/i);
    if (mr) push('Redirect', mr[1].trim(), _guessServer(mr[1]));

    const jr = html.match(/window\.location(?:\.href)?\s*=\s*["'](https?:\/\/[^"']+)["']/i);
    if (jr) push('JS Redirect', jr[1], _guessServer(jr[1]));

    if (innerUrl?.includes('.workers.dev')) push('Workers', innerUrl, 'workers', { resumable: true });
  }

  console.log(`[hcloud] ${links.length} links found`);
  return links;
}

// ── Resolve workers.dev → CDN ─────────────────────────────────────────────

async function _resolveWorkers(workersUrl, referer, jar) {
  try {
    const r = await rawGet(workersUrl, {
      jar,
      referer,
      headers : {
        'Accept'         : '*/*',
        'Accept-Language': 'en-US,en;q=0.9',
      },
      timeout    : 15000,
      maxRedirects: 10,
    });

    const finalUrl = r.finalUrl || workersUrl;
    const body     = r.body || '';
    const ct       = r.headers?.get?.('content-type') || '';
    const cd       = r.headers?.get?.('content-disposition') || '';

    if (finalUrl !== workersUrl && !finalUrl.includes('.workers.dev')) {
      return { url: finalUrl, server: _guessServer(finalUrl), bypassed: true, resumable: true };
    }

    if (ct.includes('video') || ct.includes('octet-stream') || cd.includes('attachment')) {
      return { url: workersUrl, server: 'workers', bypassed: true, resumable: true };
    }

    const mr = body.match(/<meta[^>]+http-equiv=["']refresh["'][^>]+content=["'][^;]+;\s*url=([^"']+)["']/i);
    if (mr) return { url: mr[1].trim(), server: _guessServer(mr[1]), bypassed: true, resumable: true };

  } catch (_) {}

  return { url: workersUrl, server: 'workers', bypassed: true, resumable: true };
}

// ── Extract links from hshare HTML pages ─────────────────────────────────

function _extractDlLinks(html, referer) {
  if (!html) return [];
  const links = [], seen = new Set();
  let m;

  const push = (label, rawUrl, server, extra = {}) => {
    const u = (rawUrl || '').trim().replace(/&amp;/g, '&').replace(/["'\s>]+$/, '');
    if (!u || !u.startsWith('http') || seen.has(u)) return;
    if (u.includes('cloudflareinsights') || u.includes('googleapis') ||
        u.includes('bootstrapcdn') || u.includes('jquery.com')) return;
    seen.add(u);
    links.push({ label, url: u, server, bypassed: false, via: 'hshare', ...extra });
  };

  // workers.dev Server N buttons
  const r1 = /href=["'](https?:\/\/[^"'<>]*\.workers\.dev\/[^"'<>]+)["'][^>]*id=["']download-btn(\d+)["']/gi;
  while ((m = r1.exec(html)) !== null) push(`Server ${m[2]}`, m[1], 'workers', { resumable: true });

  const r2 = /id=["']download-btn(\d+)["'][^>]*href=["'](https?:\/\/[^"'<>]*\.workers\.dev\/[^"'<>]+)["']/gi;
  while ((m = r2.exec(html)) !== null) push(`Server ${m[1]}`, m[2], 'workers', { resumable: true });

  const r3 = /href=["'](https?:\/\/[^"'<>]*\.workers\.dev\/[^"'<>]+)["'][^>]*class=["'][^"']*button[^"']*["']/gi;
  while ((m = r3.exec(html)) !== null) push('Workers CDN', m[1], 'workers', { resumable: true });

  // brute workers
  const r4 = /https?:\/\/[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev\/\?[^\s"'<>&]+(?:&[^\s"'<>&]+)*/gi;
  while ((m = r4.exec(html)) !== null) push(`Workers ${links.length + 1}`, m[0].replace(/&amp;/g,'&'), 'workers', { resumable: true });

  // GDShine
  const r5 = /href=["'](https?:\/\/gdshine\.[a-z]+\/[^"'<>]+)["']/gi;
  while ((m = r5.exec(html)) !== null) push('GDShine', m[1], 'gdshine');

  // hcloud
  const r6 = /href=["'](https?:\/\/hcloud\.ink\/redirect[^"'<>]+)["']/gi;
  while ((m = r6.exec(html)) !== null) push('HPage', m[1], 'hcloud');

  // R2
  const r7 = /href=["'](https?:\/\/[^"'<>]+\.r2\.(?:dev|cloudflarestorage\.com)\/[^"'<>]+)["']/gi;
  while ((m = r7.exec(html)) !== null) push('R2 Direct', m[1], 'r2', { bypassed: true, resumable: true });

  // Direct file
  const r8 = /href=["'](https?:\/\/[^"'<>]+\.(?:mkv|mp4|avi|zip|rar|7z)[^"'<>]*)["']/gi;
  while ((m = r8.exec(html)) !== null) push('Direct File', m[1], 'direct', { bypassed: true });

  return links;
}

// ── Helpers ───────────────────────────────────────────────────────────────

function _urlSafeBase64Encode(str) {
  try {
    const utf8 = encodeURIComponent(str).replace(
      /%([0-9A-F]{2})/g,
      (_, p) => String.fromCharCode(parseInt(p, 16))
    );
    return Buffer.from(utf8, 'binary').toString('base64')
      .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  } catch (e) {
    return Buffer.from(str).toString('base64')
      .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
}

function _safeDecodeURI(str) {
  try { return decodeURIComponent(str); }
  catch (_) { return str; }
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
    r2:0, workers:1, gdshine:2,
    hcloud:3, pixeldrain:4, gofile:5,
    gdrive:6, mega:7, mediafire:8,
    buzzheavier:9, fuckingfast:10, direct:20,
  };
  return p[server] ?? 50;
}

module.exports = new MVLink();
