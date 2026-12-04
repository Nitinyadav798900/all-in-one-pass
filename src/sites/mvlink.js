'use strict';

const BaseSite = require('../site-base');
const { rawGet, rawPost, sleep, CookieJar } = require('../http');

/**
 * MVLink / HindShare chain
 * Domains: mvlink.blog, mvlink.in, mvlink.lol
 *
 * Flow:
 *   1. GET mvlink.blog/POST_ID
 *      → extract hshare.lol/?id=FILENAME link
 *      → extract AJAX_URL (wp-admin/admin-ajax.php)
 *
 *   2. Decode JS inline base64 script to get:
 *      - urlSafeBase64Encode(rawId) function
 *      - action: 'hindshare_sign'
 *      - POST to AJAX_URL with {action, d: encodedId}
 *      → returns {success: true, data: {url: "https://hshare.lol/dl/BASE64"}}
 *
 *   3. GET hshare.lol/dl/BASE64
 *      → Download File page with workers.dev hrefs
 *      → also check hshare.lol/f.php?id=... page (HindShare page)
 *      → extract all Server 1/2/3/4 workers.dev links
 *      → also extract GDShine, HPage links
 */
class MVLink extends BaseSite {
  constructor() {
    super();
    this.name    = 'MVLink';
    this.id      = 'mvlink';
    this.version = '1.0.0';
    this.domains = [
      'mvlink.blog', 'mvlink.in', 'mvlink.lol',
      'mvlink.top',  'mvlink.art',
    ];
  }

  extract(url) {
    const u = new URL(url);
    // /POST_ID or /slug
    const m = u.pathname.match(/\/([a-zA-Z0-9_-]+)\/?$/);
    if (!m) throw new Error('MVLink: cannot extract post ID');
    return { id: m[1], host: u.hostname };
  }

  validate(html) {
    return {
      valid : html.includes('hshare') || html.includes('hindshare') ||
              html.includes('get-link-btn') || html.includes('hindshare_sign'),
      reason: 'Missing MVLink structure',
    };
  }

  async bypass(url) {
    const { id, host } = this.extract(url);
    const jar = new CookieJar();

    // ── Stage 1: GET MVLink post page ─────────────────────────────────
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
      timeout: 15000,
    });

    if (page.status === 403) throw new Error('MVLink: 403 blocked');
    if (page.status >= 400) throw new Error(`MVLink: HTTP ${page.status}`);

    const html1 = page.body || '';

    // ── Extract hshare link ────────────────────────────────────────────
    // <a href="https://hshare.lol/?id=FILENAME" class="get-link-btn">
    const hsMatch = html1.match(/href=["'](https?:\/\/hshare\.[a-z]+\/\?id=([^"']+))["']/i);
    if (!hsMatch) {
      console.error('[mvlink] html snippet:', html1.slice(0, 2000));
      throw new Error('MVLink: hshare link not found');
    }

    const hshareUrl  = hsMatch[1];
    const rawFileId  = decodeURIComponent(hsMatch[2]);
    const hshareHost = new URL(hshareUrl).hostname; // hshare.lol

    console.log(`[mvlink] hshare URL: ${hshareUrl}`);
    console.log(`[mvlink] raw file ID: ${rawFileId.slice(0, 60)}...`);

    // ── Extract AJAX URL from inline script ───────────────────────────
    // var AJAX_URL='https://mvlink.blog/wp-admin/admin-ajax.php'
    const ajaxMatch = html1.match(/AJAX_URL\s*=\s*['"]([^'"]+admin-ajax\.php[^'"]*)['"]/i)
                   || html1.match(/['"]([^'"]+\/wp-admin\/admin-ajax\.php)['"]/i);

    const ajaxUrl = ajaxMatch
      ? ajaxMatch[1]
      : `https://${host}/wp-admin/admin-ajax.php`;

    console.log(`[mvlink] AJAX URL: ${ajaxUrl}`);

    // ── Stage 2: Call hindshare_sign AJAX ────────────────────────────
    // JS does: urlSafeBase64Encode(rawId) = btoa(encodeURIComponent(rawId))
    //           .replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'')
    const encodedId = _urlSafeBase64Encode(rawFileId);
    console.log(`[mvlink] encodedId: ${encodedId.slice(0, 40)}...`);

    await sleep(500);

    const formData = new URLSearchParams({
      action: 'hindshare_sign',
      d     : encodedId,
    });

    const ajaxRes = await rawPost(ajaxUrl, formData.toString(), {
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
      timeout: 15000,
    });

    console.log(`[mvlink] AJAX status: ${ajaxRes.status}`);
    console.log(`[mvlink] AJAX body: ${(ajaxRes.body || '').slice(0, 300)}`);

    // Parse AJAX JSON response
    // {success: true, data: {url: "https://hshare.lol/dl/BASE64_ENCODED_ID"}}
    let signedUrl = null;
    try {
      const json = JSON.parse(ajaxRes.body || '');
      if (json.success && json.data && json.data.url) {
        signedUrl = json.data.url;
      } else if (json.url) {
        signedUrl = json.url;
      }
    } catch (_) {
      // try regex extract
      const urlMatch = (ajaxRes.body || '').match(/"url"\s*:\s*"([^"]+)"/);
      if (urlMatch) signedUrl = urlMatch[1].replace(/\\/g, '');
    }

    // Fallback: construct hshare dl URL manually
    if (!signedUrl) {
      signedUrl = `https://${hshareHost}/dl/${encodedId}`;
      console.warn(`[mvlink] AJAX failed, using constructed URL: ${signedUrl}`);
    }

    console.log(`[mvlink] signed URL: ${signedUrl}`);

    // ── Stage 3: GET hshare download page ────────────────────────────
    await sleep(600);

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
      timeout: 15000,
    });

    if (dlPage.status >= 400) throw new Error(`MVLink: hshare dl page HTTP ${dlPage.status}`);

    const html2 = dlPage.body || '';
    console.log(`[mvlink] dl page length: ${html2.length}`);

    // ── Stage 4: Extract all download server links ────────────────────
    let servers = _extractDlLinks(html2, signedUrl);

    // Also try hshare f.php page (HindShare page with GDShine/HPage)
    const fPageMatch = html2.match(/href=["'](https?:\/\/hshare\.[a-z]+\/f\.php[^"']+)["']/i)
                    || html1.match(/href=["'](https?:\/\/hshare\.[a-z]+\/f\.php[^"']+)["']/i);

    if (fPageMatch && servers.filter(s => s.server === 'gdshine').length === 0) {
      try {
        await sleep(400);
        const fPage = await rawGet(fPageMatch[1], {
          jar,
          referer : signedUrl,
          headers : { 'Accept': 'text/html,*/*', 'Accept-Language': 'en-US,en;q=0.9' },
          timeout : 12000,
        });
        const fLinks = _extractDlLinks(fPage.body || '', fPageMatch[1]);
        // merge new links
        const seen = new Set(servers.map(s => s.url));
        for (const l of fLinks) {
          if (!seen.has(l.url)) { seen.add(l.url); servers.push(l); }
        }
      } catch (e) {
        console.warn(`[mvlink] f.php fetch failed: ${e.message}`);
      }
    }

    if (servers.length === 0) {
      console.error('[mvlink] dl page snippet:', html2.slice(0, 3000));
      throw new Error('MVLink: no download links found on hshare page');
    }

    // ── Stage 5: Resolve workers.dev URLs to final CDN ───────────────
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
              label: link.label,
              via  : 'mvlink→hshare→workers',
            });
            continue;
          }
        } catch (e) {
          console.warn(`[mvlink] workers resolve failed: ${e.message}`);
        }
      }

      if (!seen.has(link.url)) {
        seen.add(link.url);
        finalServers.push(link);
      }
    }

    const result = finalServers.length > 0 ? finalServers : servers;
    result.sort((a, b) => _priority(a.server) - _priority(b.server));

    const meta = _parseMeta(html1, html2, id);

    return this._result(id, meta, result, {
      source_url  : url,
      hshare_url  : hshareUrl,
      signed_url  : signedUrl,
      link_count  : result.length,
    });
  }
}

// ── Resolve workers.dev → actual CDN URL ─────────────────────────────────

async function _resolveWorkers(workersUrl, referer, jar) {
  // workers.dev URLs are proxies — HEAD/GET to get redirect or Content-Disposition
  try {
    const r = await rawGet(workersUrl, {
      jar,
      referer,
      headers : {
        'Accept'          : '*/*',
        'Accept-Language' : 'en-US,en;q=0.9',
        'Sec-Fetch-Dest'  : 'empty',
        'Sec-Fetch-Mode'  : 'cors',
        'Sec-Fetch-Site'  : 'cross-site',
      },
      timeout    : 20000,
      maxRedirects: 10,
    });

    const finalUrl = r.finalUrl || workersUrl;

    // If redirected to actual CDN
    if (finalUrl !== workersUrl && finalUrl.startsWith('http')) {
      return {
        url     : finalUrl,
        server  : _guessServer(finalUrl),
        bypassed: true,
      };
    }

    // Check Content-Disposition for filename
    const cd = r.headers?.get?.('content-disposition') || '';
    const cl = r.headers?.get?.('content-length') || '';
    const ct = r.headers?.get?.('content-type') || '';

    if (ct.includes('video') || ct.includes('octet-stream') || cd.includes('attachment')) {
      return {
        url      : workersUrl,
        server   : 'workers',
        bypassed : true,
        resumable: true,
        size     : cl ? parseInt(cl) : undefined,
      };
    }

    // Parse body for redirect/meta links
    const body = r.body || '';
    const metaRedir = body.match(/<meta[^>]+http-equiv=["']refresh["'][^>]+content=["']\d+;\s*url=([^"']+)["']/i);
    if (metaRedir) {
      return {
        url     : metaRedir[1].trim(),
        server  : _guessServer(metaRedir[1]),
        bypassed: true,
      };
    }

    // Return workers URL as-is — it IS the download endpoint
    return {
      url      : workersUrl,
      server   : 'workers',
      bypassed : true,
      resumable: true,
    };
  } catch (e) {
    return {
      url     : workersUrl,
      server  : 'workers',
      bypassed: false,
    };
  }
}

// ── Extract download links from hshare pages ──────────────────────────────

function _extractDlLinks(html, referer) {
  const links = [], seen = new Set();

  const push = (label, url, server, extra = {}) => {
    url = (url || '').trim().replace(/&amp;/g, '&').replace(/["'\s]+$/, '');
    if (!url || !url.startsWith('http') || seen.has(url)) return;
    // skip cloudflare beacon, recaptcha etc
    if (url.includes('cloudflareinsights') || url.includes('googleapis') ||
        url.includes('bootstrapcdn') || url.includes('jquery.com')) return;
    seen.add(url);
    links.push({ label, url, server, bypassed: false, via: 'hshare', ...extra });
  };

  let m;

  // workers.dev Server 1/2/3/4 buttons
  const wkRe = /href=["'](https?:\/\/[^"']*\.workers\.dev\/[^"']+)["'][^>]*(?:id=["']download-btn(\d+)["'])?/gi;
  while ((m = wkRe.exec(html)) !== null) {
    const num = m[2] || '';
    push(`Server ${num || '?'}`, m[1], 'workers', { resumable: true });
  }

  // GDShine
  const gsRe = /href=["'](https?:\/\/gdshine\.[a-z]+\/[^"']+)["']/gi;
  while ((m = gsRe.exec(html)) !== null) push('GDShine', m[1], 'gdshine');

  // HPage / hcloud.ink
  const hpRe = /href=["'](https?:\/\/hcloud\.ink\/redirect[^"']+)["']/gi;
  while ((m = hpRe.exec(html)) !== null) push('HPage', m[1], 'hcloud');

  // Generic download buttons with workers pattern
  const btn1 = /<a[^>]+href=["'](https?:\/\/[^"']*workers\.dev[^"']*)["'][^>]*class=["'][^"']*button[^"']*["']/gi;
  while ((m = btn1.exec(html)) !== null) push('Workers CDN', m[1], 'workers', { resumable: true });

  // Any .workers.dev URL in HTML
  const wkBrute = /(https?:\/\/[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev\/\?[^"'\s<>]+)/gi;
  while ((m = wkBrute.exec(html)) !== null) push('Workers CDN', m[1], 'workers', { resumable: true });

  // R2 direct
  const r2Re = /href=["'](https?:\/\/[^"']+\.r2\.(?:dev|cloudflarestorage\.com)\/[^"']+)["']/gi;
  while ((m = r2Re.exec(html)) !== null) push('Direct [R2]', m[1], 'r2', { bypassed: true, resumable: true });

  // Direct video/file extensions
  const fileRe = /href=["'](https?:\/\/[^"']+\.(?:mkv|mp4|avi|zip|rar|7z)[^"']*)["']/gi;
  while ((m = fileRe.exec(html)) !== null) push('Direct File', m[1], 'direct', { bypassed: true });

  return links;
}

// ── URL-safe base64 encode (mirrors JS in mvlink page) ───────────────────

function _urlSafeBase64Encode(str) {
  // JS: btoa(unescape(encodeURIComponent(str)))
  //     .replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'')
  const utf8  = encodeURIComponent(str).replace(/%([0-9A-F]{2})/g,
    (_, p1) => String.fromCharCode(parseInt(p1, 16)));
  const b64   = Buffer.from(utf8, 'binary').toString('base64');
  return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// ── Helpers ───────────────────────────────────────────────────────────────

function _parseMeta(html1, html2, fallback) {
  const meta = { filename: fallback };

  // Title from post
  const t1 = html1.match(/<title[^>]*>([^<]+)<\/title>/i);
  if (t1) meta.title = t1[1].trim();

  // Filename from hshare page
  const fn = html2.match(/(?:File\s*Name|Name)\s*:\s*([^\n<"']{5,200})/i)
          || html2.match(/<h2[^>]*>(?:File\s*Name\s*:?\s*)?([^<]{5,200})<\/h2>/i);
  if (fn) meta.filename = fn[1].trim().replace(/<[^>]+>/g, '').trim();

  // Size
  const sz = html2.match(/Size[^:]*:\s*([0-9.]+ (?:MB|GB|KB))/i);
  if (sz) meta.size = sz[1];

  // Type
  const ty = html2.match(/Type\s*:\s*([^\n<"']{3,50})/i);
  if (ty) meta.type = ty[1].trim().replace(/<[^>]+>/g, '').trim();

  return meta;
}

function _guessServer(url) {
  const u = url.toLowerCase();
  if (u.includes('.workers.dev'))              return 'workers';
  if (u.includes('r2.dev') ||
      u.includes('r2.cloudflare'))             return 'r2';
  if (u.includes('gdshine'))                   return 'gdshine';
  if (u.includes('hcloud'))                    return 'hcloud';
  if (u.includes('drive.google'))              return 'gdrive';
  if (u.includes('mega.nz'))                   return 'mega';
  if (u.includes('pixeldrain'))                return 'pixeldrain';
  if (u.includes('gofile'))                    return 'gofile';
  if (u.includes('mediafire'))                 return 'mediafire';
  if (u.includes('buzzheavier'))               return 'buzzheavier';
  if (u.includes('fuckingfast'))               return 'fuckingfast';
  return 'direct';
}

function _priority(server) {
  const p = {
    r2: 0, workers: 1,
    gdshine: 2, hcloud: 3,
    pixeldrain: 4, gofile: 5,
    gdrive: 6, mega: 7,
    mediafire: 8, buzzheavier: 9,
    fuckingfast: 10, direct: 20,
  };
  return p[server] ?? 50;
}

module.exports = new MVLink();
