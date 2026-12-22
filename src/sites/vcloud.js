'use strict';

const BaseSite = require('../site-base');
const path = require('path');
const os = require('os');
const fs = require('fs');

const ALLOWED_DOMAINS = ['vcloud.my'];

// Do NOT pass this to the browser path — patchright docs say custom UA leaks.
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) ' +
  'AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/124.0.0.0 Safari/537.36';

// --------------------------------------------------
// CLOUDFLARE TRANSPORT
// --------------------------------------------------

function isChallenge(status, headers, body) {
  if (status !== 403 && status !== 503) return false;

  const h = headers || {};

  if (h['cf-mitigated'] === 'challenge') return true;
  if (h['cf-chl-out'] || h['cf-chl-bypass']) return true;

  return /Just a moment|challenge-platform|cf-chl-|Enable JavaScript and cookies|Attention Required/i.test(
    String(body || '')
  );
}

function normalizeHeaders(raw) {
  const out = {};
  if (!raw) return out;

  for (const [k, v] of Object.entries(raw)) {
    out[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v);
  }

  return out;
}

// Fast path: curl-impersonate via impers. No JS execution.
// Solves TLS/JA3 fingerprint blocks; if CF still serves the challenge, returns null.
async function impersFetch(url, opts = {}) {
  let impers;

  try {
    impers = require('impers');
  } catch {
    return null; // not installed, skip fast path
  }

  try {
    const resp = await impers.get(url, {
      impersonate: 'chrome',
      headers: {
        Accept:
          'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
        'Upgrade-Insecure-Requests': '1',
        ...(opts.headers || {})
      },
      timeout: opts.timeout || 30000,
      followRedirect: true,
      maxRedirects: opts.maxRedirects || 8
    });

    const body = await resp.text();
    const headers = normalizeHeaders(resp.headers);

    return {
      status: resp.status,
      headers,
      body,
      finalUrl: resp.url || url,
      source: 'impers'
    };
  } catch {
    return null;
  }
}

// Slow path: real Chrome via patchright. Executes the JS challenge.
async function patchrightFetch(url, opts = {}) {
  let chromium;

  try {
    ({ chromium } = require('patchright'));
  } catch (err) {
    throw new Error(
      'V-Cloud: Cloudflare challenge requires patchright. ' +
      'Install it with: npm i patchright && npx patchright install chrome'
    );
  }

  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcloud-'));

  let context;

  try {
    context = await chromium.launchPersistentContext(userDataDir, {
      channel: 'chrome',
      headless: process.env.VCLOUD_HEADLESS !== '0',
      viewport: null,
      // Patchright docs: do NOT add custom headers or userAgent here.
      timeout: opts.timeout || 45000
    });

    const page = await context.newPage();

    const response = await page.goto(url, {
      waitUntil: 'domcontentloaded',
      timeout: opts.timeout || 45000
    });

    // Give the challenge JS time to clear. Title/body markers disappear on success.
    await page
      .waitForFunction(
        () => {
          const title = document.title || '';
          const text = document.body ? document.body.innerText : '';

          return (
            !/Just a moment/i.test(title) &&
            !/Enable JavaScript and cookies/i.test(text) &&
            !/challenge-platform/i.test(document.documentElement.innerHTML)
          );
        },
        { timeout: 45000 }
      )
      .catch(() => {});

    const body = await page.content();
    const finalUrl = page.url();

    const headers = response
      ? normalizeHeaders(response.headers())
      : {};

    const cookies = await context.cookies();

    return {
      status: response ? response.status() : 200,
      headers,
      body,
      finalUrl,
      cookies,
      source: 'patchright'
    };
  } finally {
    if (context) {
      await context.close().catch(() => {});
    }

    // Clean temp profile.
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true });
    } catch {}
  }
}

// Main transport: try impers, fall back to patchright on challenge.
async function cloudflareFetch(url, opts = {}) {
  const fast = await impersFetch(url, opts);

  if (fast && !isChallenge(fast.status, fast.headers, fast.body)) {
    return fast;
  }

  return patchrightFetch(url, opts);
}

// --------------------------------------------------
// SITE MODULE
// --------------------------------------------------

class VCloud extends BaseSite {
  constructor() {
    super();

    this.name = 'V-Cloud';
    this.id = 'vcloud';
    this.version = '3.0.0';
    this.domains = ALLOWED_DOMAINS;
  }

  // --------------------------------------------------
  // URL VALIDATION
  // --------------------------------------------------

  extract(url) {
    let parsed;

    try {
      parsed = new URL(url);
    } catch {
      throw new Error('V-Cloud: Invalid URL');
    }

    if (!['http:', 'https:'].includes(parsed.protocol)) {
      throw new Error('V-Cloud: Unsupported protocol');
    }

    const hostname = parsed.hostname.toLowerCase();

    const allowed = this.domains.some(
      domain =>
        hostname === domain || hostname.endsWith('.' + domain)
    );

    if (!allowed) {
      throw new Error('V-Cloud: Unsupported domain');
    }

    const fileId = parsed.pathname
      .split('/')
      .filter(Boolean)
      .pop();

    if (!fileId) {
      throw new Error('V-Cloud: File ID not found');
    }

    return {
      fileId,
      host: hostname,
      origin: `${parsed.protocol}//${parsed.host}`
    };
  }

  // --------------------------------------------------
  // PAGE VALIDATION
  // --------------------------------------------------

  validate(html) {
    const body = String(html || '');

    const valid =
      /vcloud/i.test(body) ||
      /Download Link Generated/i.test(body) ||
      /pixeldrain/i.test(body) ||
      /Generate Download Link/i.test(body) ||
      /id=["'](?:s3|pxl-1)["']/i.test(body);

    return {
      valid,
      reason: valid
        ? null
        : 'V-Cloud page structure not recognized'
    };
  }

  // --------------------------------------------------
  // MAIN EXTRACTION
  // --------------------------------------------------

  async bypass(url) {
    const { fileId, host, origin } = this.extract(url);

    const headers = {
      Accept:
        'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9',
      'Upgrade-Insecure-Requests': '1',
      'Cache-Control': 'no-cache'
    };

    // Warm-up: homepage request. Not fatal if it fails.
    try {
      await cloudflareFetch(`${origin}/`, {
        headers,
        timeout: 20000,
        maxRedirects: 5
      });
    } catch (error) {
      console.warn('[vcloud] Homepage request:', error.message);
    }

    // Main page via Cloudflare transport.
    const page = await cloudflareFetch(url, {
      headers: {
        ...headers,
        Referer: `${origin}/`
      },
      timeout: 45000,
      maxRedirects: 8
    });

    const html = String(page.body || '');
    const finalUrl = page.finalUrl || url;

    if (page.status === 404) {
      throw new Error('V-Cloud: File not found');
    }

    if (page.status === 403) {
      const responseHeaders = page.headers || {};

      const snippet = html
        .replace(/<script[\s\S]*?<\/script>/gi, '')
        .replace(/<style[\s\S]*?<\/style>/gi, '')
        .replace(/<[^>]*>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 300);

      const reason = isChallenge(page.status, responseHeaders, html)
        ? 'Cloudflare challenge did not clear'
        : 'Server denied the request';

      throw new Error(
        `V-Cloud: HTTP 403 — ${reason}. ` +
        `CF-Ray: ${responseHeaders['cf-ray'] || 'N/A'}. ` +
        `Response: ${snippet || 'No response body'}`
      );
    }

    if (page.status >= 400) {
      throw new Error(`V-Cloud: HTTP ${page.status}`);
    }

    if (!html || !this.validate(html).valid) {
      throw new Error(
        'V-Cloud: Invalid, expired or changed share page'
      );
    }

    const metadata = this.parseMetadata(html, fileId);
    const servers = this.parseServers(html, finalUrl);

    if (!servers.length) {
      throw new Error(
        'V-Cloud: No publicly exposed download links found'
      );
    }

    return this._result(fileId, metadata, servers, {
      share_url: url,
      final_url: finalUrl,
      server_count: servers.length,
      method:
        page.source === 'patchright'
          ? 'browser-challenge-bypass'
          : 'impers-tls-impersonation'
    });
  }

  // --------------------------------------------------
  // METADATA
  // --------------------------------------------------

  parseMetadata(html, fileId) {
    const title =
      html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ||
      html.match(
        /class=["'][^"']*card-header[^"']*["'][^>]*>([\s\S]*?)<\/div>/i
      )?.[1] ||
      fileId;

    const filename = decodeEntities(
      title.replace(/<[^>]*>/g, '').trim()
    );

    const size =
      html.match(
        /id=["']size["'][^>]*>([\s\S]*?)<\/(?:i|span|div)>/i
      )?.[1] ||
      html.match(
        /(?:File\s*)?Size\s*[:> ]+\s*([\d.]+\s*(?:GB|MB|KB|TB|B))/i
      )?.[1] ||
      null;

    return {
      filename: filename || fileId,
      size: size ? decodeEntities(size).trim() : null,
      mime_type: detectMime(filename)
    };
  }

  // --------------------------------------------------
  // PUBLIC LINK EXTRACTION
  // --------------------------------------------------

  parseServers(html, baseUrl) {
    const results = new Map();

    const add = (label, rawUrl, server) => {
      if (!rawUrl) return;

      const cleaned = decodeEntities(
        String(rawUrl)
          .trim()
          .replace(/\\\//g, '/')
          .replace(/&amp;/g, '&')
      );

      let parsed;

      try {
        parsed = new URL(cleaned, baseUrl);
      } catch {
        return;
      }

      if (!['http:', 'https:'].includes(parsed.protocol)) {
        return;
      }

      const host = parsed.hostname.toLowerCase();

      const allowed =
        host === 'pixeldrain.dev' ||
        host === 'pixeldrain.com' ||
        host.endsWith('.r2.cloudflarestorage.com') ||
        host.endsWith('.r2.dev') ||
        host === 'storage.googleapis.com' ||
        host === 'drive.google.com';

      if (!allowed) return;

      if (results.has(parsed.href)) return;

      results.set(parsed.href, {
        label,
        url: parsed.href,
        server,
        playable: /\.(?:mp4|m3u8|mpd)(?:$|\?)/i.test(parsed.href),
        bypassed: true
      });
    };

    // Anchor URLs.
    const anchors = html.matchAll(
      /<a\b([^>]*?)href\s*=\s*["']([^"']+)["']([^>]*)>/gi
    );

    for (const match of anchors) {
      const attrs = match[1] + ' ' + match[3];
      const href = match[2];

      if (/\bid=["']s3["']/i.test(attrs)) {
        add('FSLv2 Server', href, 's3');
      } else if (/\bid=["']pxl-1["']/i.test(attrs)) {
        add('PixelServer', href, 'pixeldrain');
      } else if (/pixeldrain/i.test(href)) {
        add('PixelServer', href, 'pixeldrain');
      } else if (
        /r2\.cloudflarestorage|r2\.dev/i.test(href)
      ) {
        add('Cloudflare Storage', href, 'r2');
      } else if (
        /storage\.googleapis\.com|drive\.google\.com/i.test(href)
      ) {
        add('Google Storage', href, 'google');
      }
    }

    // JavaScript PixelDrain variables.
    const pixelMatches = html.matchAll(
      /\b(?:var|let|const)\s+pxl\s*=\s*["']([^"']+)["']/gi
    );

    for (const match of pixelMatches) {
      add('PixelServer', match[1], 'pixeldrain');
    }

    // Public URLs embedded in scripts.
    const directMatches = html.matchAll(
      /https?:\\?\/\\?\/[^"'\\\s<>]+/gi
    );

    for (const match of directMatches) {
      const raw = match[0].replace(/\\\//g, '/');

      if (/pixeldrain/i.test(raw)) {
        add('PixelServer', raw, 'pixeldrain');
      } else if (/r2\.cloudflarestorage|r2\.dev/i.test(raw)) {
        add('Cloudflare Storage', raw, 'r2');
      } else if (
        /storage\.googleapis\.com|drive\.google\.com/i.test(raw)
      ) {
        add('Google Storage', raw, 'google');
      }
    }

    // Double Base64 encoded public URLs.
    const encodedMatches = html.matchAll(
      /\batob\s*\(\s*atob\s*\(\s*["']([A-Za-z0-9+/=]+)["']\s*\)\s*\)/gi
    );

    for (const match of encodedMatches) {
      const decoded = decodeBase64Twice(match[1]);

      if (decoded && /^https?:\/\//i.test(decoded)) {
        add('Public Direct Link', decoded, 'direct');
      }
    }

    return [...results.values()];
  }
}

// --------------------------------------------------
// HELPERS
// --------------------------------------------------

function decodeBase64Twice(value) {
  try {
    const first = Buffer.from(value, 'base64').toString('utf8');
    const second = Buffer.from(first, 'base64').toString('utf8');

    if (/^https?:\/\//i.test(second.trim())) {
      return second.trim();
    }

    return null;
  } catch {
    return null;
  }
}

function decodeEntities(value) {
  return String(value || '')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&#x27;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#(\d+);/g, (_, n) =>
      String.fromCharCode(Number(n))
    )
    .replace(/&#x([0-9a-f]+);/gi, (_, n) =>
      String.fromCharCode(parseInt(n, 16))
    );
}

function detectMime(filename) {
  const ext = String(filename || '')
    .split('.')
    .pop()
    .toLowerCase();

  const types = {
    mkv: 'video/x-matroska',
    mp4: 'video/mp4',
    avi: 'video/x-msvideo',
    webm: 'video/webm',
    mov: 'video/quicktime',
    m3u8: 'application/vnd.apple.mpegurl',
    mpd: 'application/dash+xml',
    mp3: 'audio/mpeg',
    zip: 'application/zip',
    rar: 'application/vnd.rar',
    pdf: 'application/pdf'
  };

  return types[ext] || 'application/octet-stream';
}

module.exports = new VCloud();
