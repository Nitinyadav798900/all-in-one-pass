
'use strict';

const BaseSite = require('../site-base');
const { rawGet, CookieJar } = require('../http');

const ALLOWED_DOMAINS = [
  'vcloud.my',
];

class VCloud extends BaseSite {
  constructor() {
    super();

    this.name = 'V-Cloud';
    this.id = 'vcloud';
    this.version = '1.0.0';

    this.domains = ALLOWED_DOMAINS;
  }

  extract(url) {
    let parsed;

    try {
      parsed = new URL(url);
    } catch {
      throw new Error('V-Cloud: Invalid URL');
    }

    if (!this.domains.some(domain =>
      parsed.hostname === domain ||
      parsed.hostname.endsWith('.' + domain)
    )) {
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
      host: parsed.hostname
    };
  }

  validate(html) {
    const valid =
      /vcloud/i.test(html) ||
      /Download Link Generated/i.test(html) ||
      /pixeldrain/i.test(html) ||
      /Generate Download Link/i.test(html);

    return {
      valid,
      reason: valid ? null : 'V-Cloud page structure not recognized'
    };
  }

  async bypass(url) {
    const { fileId, host } = this.extract(url);
    const jar = new CookieJar();

    const page = await rawGet(url, {
      jar,
      referer: `https://${host}/`,
      timeout: 20000,
      headers: {
        Accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
        'Upgrade-Insecure-Requests': '1'
      }
    });

    if (page.status === 404) {
      throw new Error('V-Cloud: File not found');
    }

    if (page.status >= 400) {
      throw new Error(`V-Cloud: HTTP ${page.status}`);
    }

    const html = page.body || '';

    if (!this.validate(html).valid) {
      throw new Error('V-Cloud: Invalid or expired share page');
    }

    const metadata = this.parseMetadata(html, fileId);
    const servers = this.parseServers(html, page.finalUrl || url);

    if (!servers.length) {
      throw new Error(
        'V-Cloud: No publicly available download links found'
      );
    }

    return this._result(fileId, metadata, servers, {
      share_url: url,
      final_url: page.finalUrl || url,
      server_count: servers.length
    });
  }

  parseMetadata(html, fileId) {
    const title =
      html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ||
      html.match(/class=["'][^"']*card-header[^"']*["'][^>]*>([\s\S]*?)<\/div>/i)?.[1] ||
      fileId;

    const cleanTitle = decodeEntities(
      title.replace(/<[^>]*>/g, '').trim()
    );

    const size =
      html.match(/<i[^>]*id=["']size["'][^>]*>([\s\S]*?)<\/i>/i)?.[1] ||
      html.match(/(?:Size|File Size)\s*[:<]+[^>]*?(\d+(?:\.\d+)?\s*(?:GB|MB|KB|TB))/i)?.[1] ||
      null;

    return {
      filename: cleanTitle,
      size: size ? size.trim() : null,
      mime_type: detectMime(cleanTitle)
    };
  }

  parseServers(html, baseUrl) {
    const results = new Map();

    const add = (label, rawUrl, server) => {
      if (!rawUrl) return;

      let parsed;

      try {
        parsed = new URL(
          decodeEntities(rawUrl.trim()),
          baseUrl
        );
      } catch {
        return;
      }

      if (!['https:', 'http:'].includes(parsed.protocol)) return;

      // Only collect known public file-host URLs.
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
        server
      });
    };

    // FSLv2 / direct storage anchors.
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
      } else if (/r2\.cloudflarestorage|r2\.dev/i.test(href)) {
        add('Cloudflare Storage', href, 'r2');
      }
    }

    // JavaScript-assigned PixelDrain URLs.
    const pxMatches = html.matchAll(
      /\b(?:var|let|const)\s+pxl\s*=\s*["']([^"']+)["']/gi
    );

    for (const match of pxMatches) {
      add('PixelServer', match[1], 'pixeldrain');
    }

    // Publicly exposed direct URLs inside scripts.
    const directMatches = html.matchAll(
      /https?:\\?\/\\?\/[^"'\\\s<>]+/gi
    );

    for (const match of directMatches) {
      const raw = match[0].replace(/\\\//g, '/');

      if (/pixeldrain/i.test(raw)) {
        add('PixelServer', raw, 'pixeldrain');
      } else if (/r2\.cloudflarestorage|r2\.dev/i.test(raw)) {
        add('Cloudflare Storage', raw, 'r2');
      }
    }

    // Double Base64 encoded public download URLs.
    const encodedMatches = html.matchAll(
      /\batob\s*\(\s*atob\s*\(\s*["']([A-Za-z0-9+/=]+)["']\s*\)\s*\)/gi
    );

    for (const match of encodedMatches) {
      const decoded = decodeBase64Twice(match[1]);

      if (!decoded) continue;

      if (/^https?:\/\//i.test(decoded)) {
        add('Direct Download', decoded, 'direct');
      }
    }

    return [...results.values()];
  }
}

function decodeBase64Twice(value) {
  try {
    const first = Buffer.from(value, 'base64').toString('utf8');
    const second = Buffer.from(first, 'base64').toString('utf8');

    if (/^https?:\/\//i.test(second)) return second;

    return null;
  } catch {
    return null;
  }
}

function decodeEntities(value) {
  return String(value)
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>');
}

function detectMime(filename) {
  const ext = filename.split('.').pop().toLowerCase();

  const types = {
    mkv: 'video/x-matroska',
    mp4: 'video/mp4',
    avi: 'video/x-msvideo',
    webm: 'video/webm',
    mp3: 'audio/mpeg',
    zip: 'application/zip',
    rar: 'application/vnd.rar',
    pdf: 'application/pdf'
  };

  return types[ext] || 'application/octet-stream';
}

module.exports = new VCloud();
