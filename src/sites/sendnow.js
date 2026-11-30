'use strict';

const BaseSite = require('../site-base');
const { rawGet, CookieJar } = require('../http');
const https = require('https');
const http  = require('http');
const zlib  = require('zlib');

class SendNow extends BaseSite {
  constructor() {
    super();
    this.name    = 'Send.Now';
    this.id      = 'sendnow';
    this.version = '1.0.0';
    this.domains = [
      'send.now',
      'send.cm',
    ];
  }

  extract(url) {
    const u     = new URL(url);
    const match = u.pathname.match(/\/([a-zA-Z0-9_-]{5,})/);
    if (!match) throw new Error('SendNow: cannot extract file ID');
    return { id: match[1], host: u.hostname };
  }

  validate(html) {
    return {
      valid : html.includes('op') && html.includes('download') || html.includes('fv-name'),
      reason: 'Missing SendNow structure',
    };
  }

  async bypass(url) {
    const { id, host } = this.extract(url);
    const jar     = new CookieJar();
    const baseUrl = `https://${host}`;

    // ── Stage 1: GET page — extract form fields ───────────────────────
    const page = await rawGet(url, {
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

    if (page.status === 404) throw new Error(`SendNow: file not found (${id})`);
    if (page.status >= 400) throw new Error(`SendNow: HTTP ${page.status}`);

    const html1 = page.body || '';

    // extract form fields
    const fields = _extractFormFields(html1);
    console.log('[sendnow] form fields:', JSON.stringify(fields));

    if (!fields.id) {
      // try to get id from URL
      fields.id = id;
    }

    if (!fields.rand) {
      console.error('[sendnow] snippet:', html1.slice(0, 1000));
      throw new Error('SendNow: rand token not found — page structure changed');
    }

    // extract metadata
    const meta = _parseMeta(html1, id);
    console.log('[sendnow] meta:', JSON.stringify(meta));

    // ── Stage 2: POST — submit download form ──────────────────────────
    // send.now needs form-encoded POST with these exact fields
    const formData = new URLSearchParams({
      op            : fields.op || 'download2',
      id            : fields.id || id,
      rand          : fields.rand,
      referer       : fields.referer || '',
      method_free   : fields.method_free || '',
      method_premium: fields.method_premium || '',
    });

    console.log('[sendnow] posting to:', url);

    // ── Stage 3: Follow redirect to CDN ──────────────────────────────
    const cdnUrl = await _postAndFollow(url, formData.toString(), jar, baseUrl);

    if (!cdnUrl) throw new Error('SendNow: CDN URL not found after POST');

    console.log('[sendnow] CDN URL:', cdnUrl.slice(0, 80) + '...');

    const servers = [{
      label   : `SendNow Direct — ${meta.filename || id}`,
      url     : cdnUrl,
      server  : _guessServer(cdnUrl),
      bypassed: true,
      via     : 'sendnow-cdn',
      headers : {
        'Referer'   : url,
        'Origin'    : baseUrl,
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
      },
    }];

    return this._result(id, meta, servers);
  }
}

// ── POST + follow all redirects ───────────────────────────────────────────

function _postAndFollow(url, body, jar, baseUrl, hops = 0) {
  return new Promise((resolve, reject) => {
    if (hops > 10) return reject(new Error('SendNow: too many redirects'));

    let parsed;
    try { parsed = new URL(url); } catch (e) { return reject(e); }

    const isHttps = parsed.protocol === 'https:';
    const lib     = isHttps ? https : http;
    const isPost  = hops === 0; // only first request is POST, rest are GET

    const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

    const headers = {
      'User-Agent'               : UA,
      'Accept'                   : 'text/html,application/xhtml+xml,*/*;q=0.8',
      'Accept-Language'          : 'en-US,en;q=0.9',
      'Accept-Encoding'          : 'gzip, deflate, br',
      'Upgrade-Insecure-Requests': '1',
      'Sec-Fetch-Dest'           : 'document',
      'Sec-Fetch-Mode'           : 'navigate',
      'Sec-Fetch-User'           : '?1',
      'Cookie'                   : jar.header(),
    };

    if (isPost) {
      headers['Content-Type']    = 'application/x-www-form-urlencoded';
      headers['Content-Length']  = Buffer.byteLength(body);
      headers['Origin']          = baseUrl;
      headers['Referer']         = url;
      headers['Sec-Fetch-Site']  = 'same-origin';
    } else {
      headers['Referer']         = baseUrl + '/';
      headers['Sec-Fetch-Site']  = 'cross-site';
    }

    const req = lib.request({
      hostname: parsed.hostname,
      port    : parsed.port || (isHttps ? 443 : 80),
      path    : parsed.pathname + parsed.search,
      method  : isPost ? 'POST' : 'GET',
      headers,
      timeout : 20000,
    }, (res) => {
      // ingest cookies
      const sc = res.headers['set-cookie'];
      if (sc) jar.ingest(sc);

      const loc = res.headers['location'];

      // follow redirect
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && loc) {
        res.resume();
        const next = loc.startsWith('http') ? loc : new URL(loc, url).href;
        console.log(`[sendnow] redirect ${res.statusCode} → ${next.slice(0, 80)}`);

        // if redirected to CDN — that's our URL
        if (_isCdnUrl(next)) {
          return resolve(next);
        }

        return resolve(_postAndFollow(next, body, jar, baseUrl, hops + 1));
      }

      // 200 — read body
      const chunks = [];
      let stream   = res;
      const enc    = (res.headers['content-encoding'] || '').toLowerCase();
      if      (enc === 'gzip')    stream = res.pipe(zlib.createGunzip());
      else if (enc === 'br')      stream = res.pipe(zlib.createBrotliDecompress());
      else if (enc === 'deflate') stream = res.pipe(zlib.createInflate());

      stream.on('data', c => chunks.push(c));
      stream.on('error', reject);
      stream.on('end', () => {
        const html = Buffer.concat(chunks).toString('utf8');

        // look for direct download link in response
        const dl = _extractDownloadUrl(html, url);
        if (dl) return resolve(dl);

        // look for another form to submit
        const fields2 = _extractFormFields(html);
        if (fields2.rand && fields2.id) {
          const form2 = new URLSearchParams({
            op            : fields2.op || 'download2',
            id            : fields2.id,
            rand          : fields2.rand,
            referer       : fields2.referer || '',
            method_free   : fields2.method_free || '',
            method_premium: fields2.method_premium || '',
          });
          console.log('[sendnow] found second form, reposting');
          return resolve(_postAndFollow(url, form2.toString(), jar, baseUrl, hops + 1));
        }

        console.error('[sendnow] no CDN URL in response, snippet:', html.slice(0, 500));
        resolve(null);
      });
    });

    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('SendNow: timeout')); });

    if (isPost) req.write(body);
    req.end();
  });
}

// ── Detect CDN URL ────────────────────────────────────────────────────────

function _isCdnUrl(url) {
  const cdnPatterns = [
    /\.cloudfront\.net/,
    /\.akamaized\.net/,
    /storage\.googleapis\.com/,
    /\.r2\.dev/,
    /\.r2\.cloudflarestorage\.com/,
    /u\d+\.send\.now/,
    /u\d+\.send\.cm/,
    /cdn\d*\./,
    /dl\d*\./,
    /download\d*\./,
    /\.mkv(\?|$)/,
    /\.mp4(\?|$)/,
    /\.zip(\?|$)/,
    /\.rar(\?|$)/,
  ];
  return cdnPatterns.some(re => re.test(url));
}

// ── Extract download URL from page ───────────────────────────────────────

function _extractDownloadUrl(html, referer) {
  // meta refresh redirect
  const metaRefresh = html.match(/<meta[^>]+http-equiv=["']refresh["'][^>]+content=["']\d+;\s*url=([^"']+)["']/i);
  if (metaRefresh) {
    const u = metaRefresh[1].trim();
    if (_isCdnUrl(u)) return u;
  }

  // window.location redirect
  const winLoc = html.match(/(?:window\.location|location\.href)\s*=\s*["']([^"']+)["']/);
  if (winLoc && winLoc[1].startsWith('http')) {
    if (_isCdnUrl(winLoc[1])) return winLoc[1];
  }

  // direct link in page
  const dlPatterns = [
    /href=["'](https?:\/\/[^"']*\.(?:mkv|mp4|avi|zip|rar|7z)[^"']*)["']/i,
    /href=["'](https?:\/\/u\d+\.send\.(?:now|cm)\/[^"']+)["']/i,
    /"url"\s*:\s*"(https?:\/\/[^"]+\.(?:mkv|mp4|zip)[^"]*)"/, 
    /src=["'](https?:\/\/[^"']*(?:cdn|storage|download)[^"']*\.(?:mkv|mp4)[^"']*)["']/i,
  ];

  for (const re of dlPatterns) {
    const m = html.match(re);
    if (m && m[1].startsWith('http')) return m[1];
  }

  return null;
}

// ── Extract form fields ───────────────────────────────────────────────────

function _extractFormFields(html) {
  const fields = {};
  const inputRe = /<input[^>]+name=["']([^"']+)["'][^>]+value=["']([^"']*)["'][^>]*>/gi;
  let m;
  while ((m = inputRe.exec(html)) !== null) {
    fields[m[1]] = m[2];
  }
  // also reversed attr order
  const inputRe2 = /<input[^>]+value=["']([^"']*)["'][^>]+name=["']([^"']+)["'][^>]*>/gi;
  while ((m = inputRe2.exec(html)) !== null) {
    if (!fields[m[2]]) fields[m[2]] = m[1];
  }
  return fields;
}

// ── Metadata ──────────────────────────────────────────────────────────────

function _parseMeta(html, fallbackId) {
  const meta = { filename: fallbackId };

  // og:title
  const og = html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i);
  if (og) meta.title = og[1].trim();

  // filename from data-name attr
  const dn = html.match(/data-name=["']([^"']+)["']/i);
  if (dn) meta.filename = dn[1].trim();

  // size from data-about or chips
  const sz = html.match(/(\d+(?:\.\d+)?\s*(?:GB|MB|KB|TB))/i);
  if (sz) meta.size = sz[1];

  // duration
  const dur = html.match(/data-secs=["'](\d+)["']/i);
  if (dur) {
    const s   = parseInt(dur[1]);
    const h   = Math.floor(s / 3600);
    const min = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    meta.duration = `${String(h).padStart(2,'0')}:${String(min).padStart(2,'0')}:${String(sec).padStart(2,'0')}`;
  }

  // sha256
  const sha = html.match(/SHA-256[\s\S]{0,200}?<span>([a-f0-9]{64})<\/span>/i);
  if (sha) meta.sha256 = sha[1];

  // md5
  const md5 = html.match(/MD5[\s\S]{0,200}?<span>([^<]{20,})<\/span>/i);
  if (md5) meta.md5 = md5[1].trim();

  return meta;
}

function _guessServer(url) {
  if (url.includes('r2.cloudflare') || url.includes('r2.dev')) return 'r2';
  if (url.includes('cloudfront'))   return 'cloudfront';
  if (url.includes('akamai'))       return 'akamai';
  if (url.includes('googleapis'))   return 'gcs';
  if (url.includes('send.now') || url.includes('send.cm')) return 'sendnow-cdn';
  return 'direct';
}

module.exports = new SendNow();
