'use strict';

const BaseSite = require('../site-base');
const { rawGet, rawPost, sleep, CookieJar } = require('../http');

class MVLink extends BaseSite {
  constructor() {
    super();
    this.name    = 'MVLink';
    this.id      = 'mvlink';
    this.version = '3.2.0';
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
    const hsMatch =
      html1.match(/href=["'](https?:\/\/hshare\.[a-z]+\/\?id=([^"'&\s<>]+))["']/i) ||
      html1.match(/(https?:\/\/hshare\.[a-z]+\/\?id=([^"'\s<>&]+))/i);

    if (!hsMatch) {
      throw new Error('MVLink: hshare link not found');
    }

    const hshareUrl  = hsMatch[1];
    const rawFileId  = _safeDecode(hsMatch[2]);
    const hshareHost = _safeHost(hshareUrl, 'hshare.lol');
    const encodedId  = _urlSafeBase64Encode(rawFileId);

    console.log(`[mvlink] hshare: ${hshareUrl}`);
    console.log(`[mvlink] fileId: ${rawFileId.slice(0, 60)}`);

    // ── Extract AJAX URL ──────────────────────────────────────────────
    const ajaxMatch =
      html1.match(/AJAX_URL\s*=\s*['"]([^'"]+admin-ajax\.php[^'"]*)['"]/i) ||
      html1.match(/['"]([^'"]+\/wp-admin\/admin-ajax\.php)['"]/i);
    const ajaxUrl = ajaxMatch
      ? ajaxMatch[1]
      : `https://${host}/wp-admin/admin-ajax.php`;

    // free html1 — no longer needed
    html1 = null;

    // ── Stage 2: hindshare_sign AJAX ─────────────────────────────────
    let signedUrl = null;
    try {
      await sleep(400);
      const postBody = `action=hindshare_sign&d=${encodeURIComponent(encodedId)}`;

      const ajaxRes = await rawPost(ajaxUrl, postBody, {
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
        timeout: 10000,
      });

      const body = ajaxRes.body || '';
      console.log(`[mvlink] AJAX ${ajaxRes.status}: ${body.slice(0, 200)}`);

      try {
        const json = JSON.parse(body);
        if (json.success && json.data?.url)  signedUrl = json.data.url;
        else if (json.url)                   signedUrl = json.url;
      } catch (_) {
        const m = body.match(/"url"\s*:\s*"(https?:[^"]+)"/);
        if (m) signedUrl = m[1].replace(/\\\//g, '/');
      }
    } catch (e) {
      console.warn(`[mvlink] AJAX error: ${e.message}`);
    }

    if (!signedUrl) {
      signedUrl = `https://${hshareHost}/dl/${encodedId}`;
      console.warn(`[mvlink] fallback signed URL: ${signedUrl}`);
    }

    console.log(`[mvlink] signedUrl: ${signedUrl}`);

    // ── Stage 3: GET hshare page ──────────────────────────────────────
    let html2 = '';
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
      if (dlPage.status < 400) html2 = dlPage.body || '';
      else console.warn(`[mvlink] dl page HTTP ${dlPage.status}`);
    } catch (e) {
      console.warn(`[mvlink] dl page: ${e.message}`);
    }

    // ── Stage 4: Extract links ────────────────────────────────────────
    let servers = _extractLinks(html2);

    // Try hshare f.php for GDShine + hcloud
    const fMatch = html2.match(
      /href=["'](https?:\/\/hshare\.[a-z]+\/f\.php[^"'<>]+)["']/i
    );

    // free html2
    html2 = null;

    if (fMatch) {
      try {
        await sleep(300);
        const fp = await rawGet(fMatch[1], {
          jar,
          referer : signedUrl,
          headers : { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'navigate' },
          timeout : 10000,
        });
        if (fp.status < 400) {
          const fLinks = _extractLinks(fp.body || '');
          fp.body = null; // free immediately
          const fSeen = new Set(servers.map(s => s.url));
          for (const l of fLinks) {
            if (!fSeen.has(l.url)) { fSeen.add(l.url); servers.push(l); }
          }
        }
      } catch (e) {
        console.warn(`[mvlink] f.php: ${e.message}`);
      }
    }

    // ── Stage 4.5: Resolve hcloud → workers.dev (extract only) ───────
    // No HTTP fetch on workers.dev — just decode hcloud base64 and extract URLs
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

    // ── NO workers.dev resolution — they ARE the download URLs ────────
    // workers.dev URLs are direct resumable download endpoints.
    // Fetching them causes OOM on Vercel (large file bodies).
    // Return them as-is with bypassed:true resumable:true.

    if (servers.length === 0) {
      throw new Error('MVLink: no download links found');
    }

    // Deduplicate
    const seen = new Set();
    const result = servers.filter(s => {
      if (!s.url || seen.has(s.url)) return false;
      seen.add(s.url);
      return true;
    });

    result.sort((a, b) => _priority(a.server) - _priority(b.server));

    return this._result(id, { filename: id }, result, {
      source_url : url,
      hshare_url : hshareUrl,
      signed_url : signedUrl,
      link_count : result.length,
    });
  }
}

// ── Resolve hcloud.ink → extract workers.dev URLs (NO fetch of workers) ──

async function _resolveHcloud(url, referer, jar) {
  // Step 1: decode ?url= param
  let decodedUrl;
  try {
    const p = new URL(url).searchParams.get('url');
    if (!p) throw new Error('no url param');
    decodedUrl = Buffer.from(p, 'base64').toString('utf-8');
    console.log(`[hcloud] decoded: ${decodedUrl.slice(0, 100)}`);
  } catch (e) {
    throw new Error(`hcloud decode: ${e.message}`);
  }

  // Step 2: check if inner URL is already workers.dev (skip HTTP fetch)
  let innerUrl = null;
  try {
    const inner = new URL(decodedUrl).searchParams.get('url');
    if (inner) {
      innerUrl = Buffer.from(inner, 'base64').toString('utf-8');
      console.log(`[hcloud] inner: ${innerUrl.slice(0, 100)}`);
    }
  } catch (_) {}

  // If inner URL is workers.dev → return directly, NO HTTP fetch needed
  if (innerUrl && innerUrl.includes('.workers.dev')) {
    console.log(`[hcloud] inner is workers.dev — skipping HTTP fetch`);
    return [{
      label    : 'Workers CDN',
      url      : innerUrl,
      server   : 'workers',
      bypassed : true,
      resumable: true,
      via      : 'mvlink→hcloud→direct',
    }];
  }

  // Step 3: GET hcloud/direct page (small HTML page — safe)
  await sleep(300);
  let html = '';
  try {
    const r = await rawGet(decodedUrl, {
      jar, referer,
      headers : {
        'Sec-Fetch-Site': 'cross-site',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Dest': 'document',
      },
      timeout: 10000,
    });
    if (r.status < 400) {
      html = r.body || '';
      r.body = null; // free immediately
    }
  } catch (e) {
    console.warn(`[hcloud] fetch: ${e.message}`);
  }

  const links = _extractLinks(html);
  html = null; // free

  // If nothing found but innerUrl exists, use it
  if (links.length === 0 && innerUrl) {
    return [{
      label    : 'Workers CDN',
      url      : innerUrl,
      server   : _guessServer(innerUrl),
      bypassed : true,
      resumable: true,
      via      : 'mvlink→hcloud→inner',
    }];
  }

  console.log(`[hcloud] ${links.length} links`);
  return links;
}

// ── Extract all download links from HTML ──────────────────────────────────

function _extractLinks(html) {
  if (!html) return [];
  const links = [], seen = new Set();
  let m;

  const push = (label, rawUrl, server, extra = {}) => {
    const u = (rawUrl || '').replace(/&amp;/g, '&').trim().replace(/["'\s>]+$/, '');
    if (!u || !u.startsWith('http') || seen.has(u)) return;
    // skip noise
    const noise = ['cloudflareinsights','googleapis.com','bootstrapcdn',
                   'jquery.com','google.com/recaptcha','gstatic.com'];
    if (noise.some(n => u.includes(n))) return;
    seen.add(u);
    links.push({ label, url: u, server, bypassed: server === 'workers', via: 'hshare', ...extra });
  };

  // workers.dev with download-btnN id — both attribute orders
  const r1 = /href=["'](https?:\/\/[^"'<>]*\.workers\.dev\/[^"'<>]+)["'][^>]*id=["']download-btn(\d+)["']/gi;
  while ((m = r1.exec(html)) !== null) {
    push(`Server ${m[2]}`, m[1], 'workers', { resumable: true });
  }

  const r2 = /id=["']download-btn(\d+)["'][^>]*href=["'](https?:\/\/[^"'<>]*\.workers\.dev\/[^"'<>]+)["']/gi;
  while ((m = r2.exec(html)) !== null) {
    push(`Server ${m[1]}`, m[2], 'workers', { resumable: true });
  }

  // class="button" workers
  const r3 = /href=["'](https?:\/\/[^"'<>]*\.workers\.dev\/[^"'<>]+)["'][^>]*class=["'][^"']*button[^"']*["']/gi;
  while ((m = r3.exec(html)) !== null) {
    push('Workers CDN', m[1], 'workers', { resumable: true });
  }

  // brute force workers.dev
  const r4 = /https?:\/\/[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev\/\?[^\s"'<>&]+(?:(?:&amp;|&)[^\s"'<>&]+)*/gi;
  while ((m = r4.exec(html)) !== null) {
    push(`Workers ${links.length + 1}`, m[0].replace(/&amp;/g, '&'), 'workers', { resumable: true });
  }

  // GDShine
  const r5 = /href=["'](https?:\/\/gdshine\.[a-z]+\/[^"'<>]+)["']/gi;
  while ((m = r5.exec(html)) !== null) push('GDShine', m[1], 'gdshine');

  // hcloud redirect
  const r6 = /href=["'](https?:\/\/hcloud\.ink\/redirect[^"'<>]+)["']/gi;
  while ((m = r6.exec(html)) !== null) push('HPage', m[1], 'hcloud');

  // R2
  const r7 = /href=["'](https?:\/\/[^"'<>]+\.r2\.(?:dev|cloudflarestorage\.com)\/[^"'<>]+)["']/gi;
  while ((m = r7.exec(html)) !== null) {
    push('R2 Direct', m[1], 'r2', { bypassed: true, resumable: true });
  }

  // Direct file extensions
  const r8 = /href=["'](https?:\/\/[^"'<>]+\.(?:mkv|mp4|avi|zip|rar|7z)[^"'<>]*)["']/gi;
  while ((m = r8.exec(html)) !== null) {
    push('Direct File', m[1], 'direct', { bypassed: true });
  }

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
  } catch (_) {
    return Buffer.from(str).toString('base64')
      .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
}

function _safeDecode(s) {
  try { return decodeURIComponent(s); } catch (_) { return s; }
}

function _safeHost(url, fallback) {
  try { return new URL(url).hostname; } catch (_) { return fallback; }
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
    r2: 0, workers: 1,
    gdshine: 2, pixeldrain: 3,
    gofile: 4, gdrive: 5,
    mega: 6, mediafire: 7,
    buzzheavier: 8, fuckingfast: 9,
    direct: 20,
  };
  return p[server] ?? 50;
}

module.exports = new MVLink();
