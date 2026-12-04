'use strict';

const BaseSite = require('../site-base');
const { rawGet, rawPost, sleep, CookieJar } = require('../http');

class MVLink extends BaseSite {
  constructor() {
    super();
    this.name    = 'MVLink';
    this.id      = 'mvlink';
    this.version = '2.1.0';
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

    let html1 = page.body || '';

    // ── Extract hshare link ───────────────────────────────────────────
    const hsMatch = html1.match(/href=["'](https?:\/\/hshare\.[a-z]+\/\?id=([^"']+))["']/i)
                 || html1.match(/(https?:\/\/hshare\.[a-z]+\/\?id=([^"'\s<>]+))/i);

    if (!hsMatch) {
      console.error('[mvlink] html snippet:', html1.slice(0, 1500));
      throw new Error('MVLink: hshare link not found');
    }

    const hshareUrl  = hsMatch[1];
    const rawFileId  = decodeURIComponent(hsMatch[2]);
    const hshareHost = new URL(hshareUrl).hostname;

    console.log(`[mvlink] hshare URL: ${hshareUrl}`);
    console.log(`[mvlink] raw file ID: ${rawFileId.slice(0, 60)}`);

    // ── Extract AJAX URL ──────────────────────────────────────────────
    const ajaxMatch = html1.match(/AJAX_URL\s*=\s*['"]([^'"]+admin-ajax\.php[^'"]*)['"]/) ||
                      html1.match(/['"]([^'"]+\/wp-admin\/admin-ajax\.php)['"]/);
    const ajaxUrl   = ajaxMatch
      ? ajaxMatch[1]
      : `https://${host}/wp-admin/admin-ajax.php`;

    console.log(`[mvlink] AJAX URL: ${ajaxUrl}`);

    // ── Stage 2: hindshare_sign AJAX call ────────────────────────────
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

    // Parse signed URL from AJAX response
    let signedUrl = null;
    try {
      const json = JSON.parse(ajaxRes.body || '');
      if (json.success && json.data && json.data.url) {
        signedUrl = json.data.url;
      } else if (json.url) {
        signedUrl = json.url;
      }
    } catch (_) {
      const urlMatch = (ajaxRes.body || '').match(/"url"\s*:\s*"([^"]+)"/);
      if (urlMatch) signedUrl = urlMatch[1].replace(/\\/g, '');
    }

    if (!signedUrl) {
      signedUrl = `https://${hshareHost}/dl/${encodedId}`;
      console.warn(`[mvlink] AJAX gave no URL, constructed: ${signedUrl}`);
    }

    console.log(`[mvlink] signed URL: ${signedUrl}`);

    // free early
    html1 = null;

    // ── Stage 3: GET hshare signed/dl page ───────────────────────────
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

    let html2 = dlPage.body || '';
    console.log(`[mvlink] dl page length: ${html2.length}`);

    // ── Stage 4: Extract links from dl page ──────────────────────────
    let servers = _extractDlLinks(html2, signedUrl);

    // Also fetch hshare f.php page for GDShine/HPage links
    const fPageMatch = html2.match(/href=["'](https?:\/\/hshare\.[a-z]+\/f\.php[^"']+)["']/i);

    if (fPageMatch) {
      try {
        await sleep(400);
        const fPage = await rawGet(fPageMatch[1], {
          jar,
          referer : signedUrl,
          headers : { 'Accept': 'text/html,*/*', 'Accept-Language': 'en-US,en;q=0.9' },
          timeout : 12000,
        });
        const fLinks = _extractDlLinks(fPage.body || '', fPageMatch[1]);
        const fSeen  = new Set(servers.map(s => s.url));
        for (const l of fLinks) {
          if (!fSeen.has(l.url)) {
            fSeen.add(l.url);
            servers.push(l);
          }
        }
        // free
        fPage.body = null;
      } catch (e) {
        console.warn(`[mvlink] f.php fetch failed: ${e.message}`);
      }
    }

    // free dl page as soon as extraction is done
    html2 = null;

    // ── Stage 4.5: Resolve hcloud links → workers.dev ────────────────
    const expandedServers = [];
    for (const link of servers) {
      if (link.server === 'hcloud') {
        try {
          console.log(`[mvlink] resolving hcloud: ${link.url.slice(0, 80)}`);
          const hcloudLinks = await _resolveHcloud(link.url, signedUrl, jar);
          if (hcloudLinks.length > 0) {
            expandedServers.push(...hcloudLinks);
            continue;
          }
        } catch (e) {
          console.warn(`[mvlink] hcloud resolve failed: ${e.message}`);
        }
      }
      expandedServers.push(link);
    }
    servers = expandedServers;

    // ── Stage 5: Resolve workers.dev → actual CDN (memory-safe) ──────
    const finalServers = [];
    const seen         = new Set();
    let workersResolved = 0;
    const MAX_WORKERS_RESOLVE = 3;   // hard limit – prevents OOM

    for (const link of servers) {
      if (link.server === 'workers' && workersResolved < MAX_WORKERS_RESOLVE) {
        try {
          const resolved = await _resolveWorkers(link.url, signedUrl, jar);
          if (resolved && !seen.has(resolved.url)) {
            seen.add(resolved.url);
            finalServers.push({
              ...resolved,
              label: link.label,
              via  : link.via || 'mvlink→hshare→workers',
            });
            workersResolved++;
            await sleep(120);
            continue;
          }
        } catch (e) {
          console.warn(`[mvlink] workers resolve failed: ${e.message}`);
        }
      }

      // non-workers or already-resolved workers → just keep the original link
      if (!seen.has(link.url)) {
        seen.add(link.url);
        finalServers.push(link);
      }
    }

    if (finalServers.length === 0 && servers.length === 0) {
      throw new Error('MVLink: no download links found');
    }

    const result = finalServers.length > 0 ? finalServers : servers;
    result.sort((a, b) => _priority(a.server) - _priority(b.server));

    // we no longer have html1/html2, so pass empty strings to meta parser
    const meta = _parseMeta('', '', id);

    return this._result(id, meta, result, {
      source_url : url,
      hshare_url : hshareUrl,
      signed_url : signedUrl,
      link_count : result.length,
    });
  }
}

// ── Resolve hcloud.ink/redirect.php → workers.dev page ───────────────────

async function _resolveHcloud(url, referer, jar) {
  const urlParam = new URL(url).searchParams.get('url');
  if (!urlParam) throw new Error('hcloud: no url param');

  let decodedUrl;
  try {
    decodedUrl = Buffer.from(urlParam, 'base64').toString('utf-8');
  } catch (e) {
    throw new Error(`hcloud: base64 decode failed: ${e.message}`);
  }

  console.log(`[hcloud] decoded URL: ${decodedUrl.slice(0, 100)}`);

  let innerUrl = null;
  try {
    const parsed   = new URL(decodedUrl);
    const innerB64 = parsed.searchParams.get('url');
    if (innerB64) {
      innerUrl = Buffer.from(innerB64, 'base64').toString('utf-8');
      console.log(`[hcloud] inner decoded: ${innerUrl.slice(0, 100)}`);
    }
  } catch (_) {}

  await sleep(400);

  const page = await rawGet(decodedUrl, {
    jar,
    referer,
    headers : {
      'Accept'          : 'text/html,application/xhtml+xml,*/*;q=0.8',
      'Accept-Language' : 'en-US,en;q=0.9',
      'Sec-Fetch-Dest'  : 'document',
      'Sec-Fetch-Mode'  : 'navigate',
      'Sec-Fetch-Site'  : 'cross-site',
    },
    timeout: 15000,
  });

  if (page.status >= 400) throw new Error(`hcloud: HTTP ${page.status}`);

  let html     = page.body || '';
  const finalUrl = page.finalUrl || decodedUrl;

  console.log(`[hcloud] page length: ${html.length}`);

  const links = [], seen = new Set();
  let m;

  const push = (label, rawUrl, server, extra = {}) => {
    const u = (rawUrl || '').trim().replace(/&amp;/g, '&').replace(/["'\s]+$/, '');
    if (!u || !u.startsWith('http') || seen.has(u)) return;
    if (u.includes('cloudflareinsights') || u.includes('bootstrapcdn') ||
        u.includes('jquery.com') || u.includes('googleapis')) return;
    seen.add(u);
    links.push({ label, url: u, server, bypassed: false, via: 'mvlink→hcloud', ...extra });
  };

  // workers.dev with id
  const wkIdRe = /href=["'](https?:\/\/[^"']*\.workers\.dev\/[^"']+)["'][^>]*id=["']download-btn(\d+)["']/gi;
  while ((m = wkIdRe.exec(html)) !== null) {
    push(`Server ${m[2]}`, m[1], 'workers', { resumable: true });
  }

  const wkIdRe2 = /id=["']download-btn(\d+)["'][^>]*href=["'](https?:\/\/[^"']*\.workers\.dev\/[^"']+)["']/gi;
  while ((m = wkIdRe2.exec(html)) !== null) {
    push(`Server ${m[1]}`, m[2], 'workers', { resumable: true });
  }

  // class="button"
  const wkBtnRe = /href=["'](https?:\/\/[^"']*\.workers\.dev\/[^"']+)["'][^>]*class=["'][^"']*button[^"']*["']/gi;
  while ((m = wkBtnRe.exec(html)) !== null) {
    push('Workers CDN', m[1], 'workers', { resumable: true });
  }

  // brute force
  const wkBrute = /(https?:\/\/[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev\/\?[^"'\s<>]+)/gi;
  while ((m = wkBrute.exec(html)) !== null) {
    push(`Workers ${links.length + 1}`, m[1], 'workers', { resumable: true });
  }

  // R2
  const r2Re = /href=["'](https?:\/\/[^"']+\.r2\.(?:dev|cloudflarestorage\.com)\/[^"']+)["']/gi;
  while ((m = r2Re.exec(html)) !== null) {
    push('Direct [R2]', m[1], 'r2', { bypassed: true, resumable: true });
  }

  // GDShine
  const gsRe = /href=["'](https?:\/\/gdshine\.[a-z]+\/[^"']+)["']/gi;
  while ((m = gsRe.exec(html)) !== null) push('GDShine', m[1], 'gdshine');

  // Direct files
  const fileRe = /href=["'](https?:\/\/[^"']+\.(?:mkv|mp4|avi|zip|rar|7z)[^"']*)["']/gi;
  while ((m = fileRe.exec(html)) !== null) {
    push('Direct File', m[1], 'direct', { bypassed: true });
  }

  if (finalUrl.includes('.workers.dev') && !seen.has(finalUrl)) {
    push('Workers CDN', finalUrl, 'workers', { bypassed: true, resumable: true });
  }

  // fallback redirects
  if (links.length === 0) {
    const metaRedir = html.match(/<meta[^>]+http-equiv=["']refresh["'][^>]+content=["'][^;]+;\s*url=([^"']+)["']/i);
    if (metaRedir) push('Redirect', metaRedir[1].trim(), _guessServer(metaRedir[1]));

    const jsRedir = html.match(/window\.location(?:\.href)?\s*=\s*["'](https?:\/\/[^"']+)["']/i);
    if (jsRedir) push('JS Redirect', jsRedir[1], _guessServer(jsRedir[1]));

    if (innerUrl && innerUrl.includes('.workers.dev')) {
      push('Workers Direct', innerUrl, 'workers', { resumable: true });
    }
  }

  // free the big HTML as soon as extraction is finished
  html = null;

  console.log(`[hcloud] found ${links.length} links`);
  links.forEach(l => console.log(`  → [${l.server}] ${l.url.slice(0, 80)}`));

  return links;
}

// ── Resolve workers.dev → actual CDN (HEAD-first, memory safe) ───────────

async function _resolveWorkers(workersUrl, referer, jar) {
  try {
    let r;

    // 1. Try HEAD first – zero body
    try {
      r = await rawGet(workersUrl, {
        jar,
        referer,
        method: 'HEAD',
        headers: {
          'Accept': '*/*',
          'Accept-Language': 'en-US,en;q=0.9',
        },
        timeout: 12000,
        maxRedirects: 8,
      });
    } catch (_) {
      // some workers reject HEAD → fall back to GET
      r = await rawGet(workersUrl, {
        jar,
        referer,
        headers: { 'Accept': '*/*' },
        timeout: 12000,
        maxRedirects: 8,
      });
    }

    const finalUrl = r.finalUrl || workersUrl;
    const ct = (r.headers?.get?.('content-type') || '').toLowerCase();
    const cd = (r.headers?.get?.('content-disposition') || '').toLowerCase();
    const cl = parseInt(r.headers?.get?.('content-length') || '0', 10);

    // Hard safety: anything > 5 MB → just return the URL, never keep body
    if (cl > 5 * 1024 * 1024) {
      return {
        url: finalUrl,
        server: _guessServer(finalUrl),
        bypassed: true,
        resumable: true,
        size: cl,
      };
    }

    // Redirected away from workers
    if (finalUrl !== workersUrl && !finalUrl.includes('.workers.dev')) {
      return {
        url: finalUrl,
        server: _guessServer(finalUrl),
        bypassed: true,
        resumable: true,
        size: cl || undefined,
      };
    }

    // Looks like a real file
    if (ct.includes('video') || ct.includes('octet-stream') || cd.includes('attachment')) {
      return {
        url: workersUrl,
        server: 'workers',
        bypassed: true,
        resumable: true,
        size: cl || undefined,
      };
    }

    // Only peek body if it is tiny
    const body = r.body || '';
    if (body.length > 0 && body.length < 8000) {
      const metaRedir = body.match(
        /<meta[^>]+http-equiv=["']refresh["'][^>]+content=["'][^;]+;\s*url=([^"']+)["']/i
      );
      if (metaRedir) {
        return {
          url: metaRedir[1].trim(),
          server: _guessServer(metaRedir[1]),
          bypassed: true,
          resumable: true,
        };
      }
    }

    // Default – workers itself is the endpoint
    return {
      url: workersUrl,
      server: 'workers',
      bypassed: true,
      resumable: true,
    };
  } catch (e) {
    return {
      url: workersUrl,
      server: 'workers',
      bypassed: false,
    };
  }
}

// ── Extract links from hshare dl / f.php pages ───────────────────────────

function _extractDlLinks(html, referer) {
  const links = [], seen = new Set();

  const push = (label, rawUrl, server, extra = {}) => {
    const u = (rawUrl || '').trim().replace(/&amp;/g, '&').replace(/["'\s]+$/, '');
    if (!u || !u.startsWith('http') || seen.has(u)) return;
    if (u.includes('cloudflareinsights') || u.includes('googleapis') ||
        u.includes('bootstrapcdn') || u.includes('jquery.com') ||
        u.includes('hshare.lol/f.php') || u.includes('hshare.ink/f.php')) return;
    seen.add(u);
    links.push({ label, url: u, server, bypassed: false, via: 'hshare', ...extra });
  };

  let m;

  const wkIdRe = /href=["'](https?:\/\/[^"']*\.workers\.dev\/[^"']+)["'][^>]*id=["']download-btn(\d+)["']/gi;
  while ((m = wkIdRe.exec(html)) !== null) {
    push(`Server ${m[2]}`, m[1], 'workers', { resumable: true });
  }

  const wkIdRe2 = /id=["']download-btn(\d+)["'][^>]*href=["'](https?:\/\/[^"']*\.workers\.dev\/[^"']+)["']/gi;
  while ((m = wkIdRe2.exec(html)) !== null) {
    push(`Server ${m[1]}`, m[2], 'workers', { resumable: true });
  }

  const wkBtnRe = /href=["'](https?:\/\/[^"']*\.workers\.dev\/[^"']+)["'][^>]*class=["'][^"']*button[^"']*["']/gi;
  while ((m = wkBtnRe.exec(html)) !== null) {
    push('Workers CDN', m[1], 'workers', { resumable: true });
  }

  const wkBrute = /(https?:\/\/[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev\/\?[^"'\s<>]+)/gi;
  while ((m = wkBrute.exec(html)) !== null) {
    push(`Workers ${links.length + 1}`, m[1], 'workers', { resumable: true });
  }

  const gsRe = /href=["'](https?:\/\/gdshine\.[a-z]+\/[^"']+)["']/gi;
  while ((m = gsRe.exec(html)) !== null) push('GDShine', m[1], 'gdshine');

  const hpRe = /href=["'](https?:\/\/hcloud\.ink\/redirect[^"']+)["']/gi;
  while ((m = hpRe.exec(html)) !== null) push('HPage', m[1], 'hcloud');

  const r2Re = /href=["'](https?:\/\/[^"']+\.r2\.(?:dev|cloudflarestorage\.com)\/[^"']+)["']/gi;
  while ((m = r2Re.exec(html)) !== null) {
    push('Direct [R2]', m[1], 'r2', { bypassed: true, resumable: true });
  }

  const fileRe = /href=["'](https?:\/\/[^"']+\.(?:mkv|mp4|avi|zip|rar|7z)[^"']*)["']/gi;
  while ((m = fileRe.exec(html)) !== null) {
    push('Direct File', m[1], 'direct', { bypassed: true });
  }

  return links;
}

// ── URL-safe base64 encode ────────────────────────────────────────────────

function _urlSafeBase64Encode(str) {
  const utf8 = encodeURIComponent(str).replace(
    /%([0-9A-F]{2})/g,
    (_, p1) => String.fromCharCode(parseInt(p1, 16))
  );
  const b64 = Buffer.from(utf8, 'binary').toString('base64');
  return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// ── Helpers ───────────────────────────────────────────────────────────────

function _parseMeta(html1, html2, fallback) {
  const meta = { filename: fallback };

  if (html1) {
    const t1 = html1.match(/<title[^>]*>([^<]+)<\/title>/i);
    if (t1) meta.title = t1[1].trim();
  }

  if (html2) {
    const fn = html2.match(/(?:File\s*Name|Name)\s*:\s*<\/?\w*>?\s*([^\n<"']{5,200})/i)
            || html2.match(/<h2[^>]*>(?:File\s*Name\s*:?\s*)?([^<]{5,200})<\/h2>/i)
            || html2.match(/>\s*Name:\s*([^<]{5,200})\s*</i);
    if (fn) meta.filename = fn[1].replace(/<[^>]+>/g, '').trim();

    const sz = html2.match(/Size[^:]*:\s*([0-9.]+ (?:MB|GB|KB|TB))/i);
    if (sz) meta.size = sz[1];

    const ty = html2.match(/Type\s*:\s*<\/?\w*>?\s*([^\n<"']{3,60})/i);
    if (ty) meta.type = ty[1].replace(/<[^>]+>/g, '').trim();
  }

  return meta;
}

function _guessServer(url) {
  const u = (url || '').toLowerCase();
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
