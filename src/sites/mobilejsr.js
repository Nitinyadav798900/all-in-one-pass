
'use strict';

const BaseSite = require('../site-base');
const { rawGet, CookieJar } = require('../http');

class MobileJSR extends BaseSite {
  constructor() {
    super();

    this.name = 'MobileJSR';
    this.id = 'mobilejsr';
    this.version = '2.1.0';

    this.domains = [
      'mobilejsr.best',
      'mobilejsr.me',
      'mobilejsr.com',
      'mobilejsr.in',
      'mobilejsr.click'
    ];

    this.timeout = 20000;
  }

  extract(url) {
    let parsed;

    try {
      parsed = new URL(url);
    } catch {
      throw new Error('MobileJSR: invalid URL');
    }

    if (!this.domains.includes(parsed.hostname)) {
      throw new Error('MobileJSR: unsupported domain');
    }

    const match = parsed.pathname.match(
      /\/(?:view\/)?([a-zA-Z0-9_-]+)\/?$/
    );

    if (!match) {
      throw new Error('MobileJSR: cannot extract post slug');
    }

    return {
      slug: match[1],
      host: parsed.hostname,
      origin: parsed.origin
    };
  }

  validate(html) {
    const source = String(html || '').toLowerCase();

    return {
      valid:
        source.includes('entry-content') ||
        source.includes('entry-title') ||
        source.includes('download') ||
        source.includes('mobilejsr'),

      reason: 'MobileJSR page structure not recognized'
    };
  }

  async bypass(url) {
    const { slug, host, origin } = this.extract(url);
    const jar = new CookieJar();

    const headers = {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',

      'Accept':
        'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',

      'Accept-Language': 'en-US,en;q=0.9',
      'Cache-Control': 'no-cache',
      'Referer': origin + '/'
    };

    // Fetch the requested public page.
    let response;

    try {
      response = await rawGet(url, {
        jar,
        headers,
        timeout: this.timeout
      });
    } catch (error) {
      throw new Error(
        `MobileJSR: page request failed: ${error.message}`
      );
    }

    if (!response) {
      throw new Error('MobileJSR: empty HTTP response');
    }

    if (response.status !== 200) {
      throw new Error(
        `MobileJSR: HTTP ${response.status}`
      );
    }

    const html = String(response.body || '');

    if (!html || html.length < 100) {
      throw new Error('MobileJSR: empty or incomplete page');
    }

    // Do not treat access challenges as actual page content.
    if (
      /cf-browser-verification|challenge-platform|just a moment/i
        .test(html)
    ) {
      throw new Error(
        'MobileJSR: access challenge returned; normal page unavailable'
      );
    }

    const validation = this.validate(html);

    if (!validation.valid) {
      console.warn(
        '[mobilejsr] Unexpected HTML:',
        html.slice(0, 1000)
      );
    }

    // Parse publicly exposed links.
    const servers = extractLinks(html, origin);

    const meta = parseMeta(html, slug);

    if (!servers.length) {
      console.error('[mobilejsr] Diagnostic:', {
        host,
        slug,
        status: response.status,
        htmlLength: html.length,
        title: meta.title || null,
        hasDownloadText: /download/i.test(html),
        hasEntryContent: /entry-content/i.test(html),
        hasIframe: /<iframe/i.test(html),
        hasScript: /<script/i.test(html),
        snippet: html.slice(0, 1500)
      });

      throw new Error(
        'MobileJSR: no publicly exposed download links found; inspect HTML diagnostic'
      );
    }

    servers.sort(
      (a, b) => priority(a.server) - priority(b.server)
    );

    console.log(
      `[mobilejsr] ${servers.length} public links parsed for ${slug}`
    );

    return this._result(slug, meta, servers);
  }
}

// --------------------------------------------------
// HTML ENTITY DECODING
// --------------------------------------------------

function decodeHTML(value) {
  return String(value || '')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#(\d+);/g, (_, n) =>
      String.fromCodePoint(Number(n))
    )
    .replace(/&#x([a-f0-9]+);/gi, (_, n) =>
      String.fromCodePoint(parseInt(n, 16))
    );
}

// --------------------------------------------------
// SERVER DETECTION
// --------------------------------------------------

function identifyServer(url) {
  let hostname;

  try {
    hostname = new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }

  const rules = [
    ['fastdl', /fastdl\./],
    ['mcloud', /mcloud\./],
    ['mdrive', /m-drive\./],
    ['filebee', /filebee\./],
    ['gofile', /gofile\.io/],
    ['pixeldrain', /pixeldrain\./],
    ['hubcloud', /hubcloud\./],
    ['gdflix', /gdflix/],
    ['hubdrive', /hubdrive/],
    ['multicloud', /multicloudlinks/],
    ['drivehub', /drivehub/],
    ['streamtape', /streamtape\./],
    ['voe', /voe\.sx/],
    ['vikingfile', /vikingfile\./],
    ['buzzheavier', /buzzheavier/],
    ['fuckingfast', /fuckingfast\.net/],
    ['mediafire', /mediafire\.com/],
    ['mega', /mega\.nz/],
    ['gdrive', /drive\.google\.com/],
    ['1fichier', /1fichier\.com/]
  ];

  for (const [server, regex] of rules) {
    if (regex.test(hostname)) return server;
  }

  return null;
}

// --------------------------------------------------
// LINK EXTRACTION
// --------------------------------------------------

function extractLinks(html, baseURL) {
  const links = [];
  const seen = new Set();

  function add(rawURL, customLabel) {
    if (!rawURL) return;

    let url;

    try {
      url = new URL(
        decodeHTML(rawURL.trim()),
        baseURL
      ).href;
    } catch {
      return;
    }

    if (!/^https?:$/.test(new URL(url).protocol)) return;

    if (seen.has(url)) return;

    const server = identifyServer(url);

    // Only recognize known public file-host links.
    if (!server) return;

    seen.add(url);

    links.push({
      label: customLabel || labelFor(server),
      url,
      server,
      bypassed: false,
      via: 'mobilejsr-public-html'
    });
  }

  // Standard anchor elements.
  const anchorRegex = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;

  let match;

  while ((match = anchorRegex.exec(html)) !== null) {
    const attributes = match[1];
    const content = match[2];

    const href = attributes.match(
      /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i
    );

    if (!href) continue;

    const rawURL = href[1] || href[2] || href[3];

    const serverName = attributes.match(
      /data-server-name\s*=\s*["']([^"']+)["']/i
    );

    const customLabel = serverName
      ? labelFor(serverName[1].toLowerCase())
      : null;

    add(rawURL, customLabel);
  }

  // Public iframe source URLs.
  const iframeRegex = /<iframe\b([^>]*)>/gi;

  while ((match = iframeRegex.exec(html)) !== null) {
    const src = match[1].match(
      /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)')/i
    );

    if (src) add(src[1] || src[2]);
  }

  // Public data-href and data-url attributes.
  const dataRegex =
    /\bdata-(?:href|url)\s*=\s*(?:"([^"]+)"|'([^']+)')/gi;

  while ((match = dataRegex.exec(html)) !== null) {
    add(match[1] || match[2]);
  }

  return links;
}

// --------------------------------------------------
// LABELS
// --------------------------------------------------

function labelFor(server) {
  const labels = {
    fastdl: 'G-Direct',
    mcloud: 'M-Cloud',
    mdrive: 'M-Drive',
    filebee: 'FileBee',
    gofile: 'GoFile',
    pixeldrain: 'PixelDrain',
    hubcloud: 'HubCloud',
    gdflix: 'GDFlix',
    hubdrive: 'HubDrive',
    multicloud: 'MultiCloud',
    drivehub: 'DriveHub',
    streamtape: 'StreamTape',
    voe: 'VOE',
    vikingfile: 'VikingFile',
    buzzheavier: 'BuzzHeavier',
    fuckingfast: 'FuckingFast',
    mediafire: 'MediaFire',
    mega: 'Mega',
    gdrive: 'Google Drive',
    '1fichier': '1Fichier'
  };

  return labels[server] || server;
}

// --------------------------------------------------
// METADATA
// --------------------------------------------------

function parseMeta(html, fallbackId) {
  const meta = {
    filename: fallbackId
  };

  const patterns = [
    /<h1\b[^>]*class=["'][^"']*entry-title[^"']*["'][^>]*>([\s\S]*?)<\/h1>/i,
    /<title[^>]*>([\s\S]*?)<\/title>/i,
    /<meta\b[^>]*property=["']og:title["'][^>]*content=["']([^"']+)["']/i
  ];

  for (const regex of patterns) {
    const match = html.match(regex);

    if (match) {
      const title = decodeHTML(
        match[1].replace(/<[^>]+>/g, ' ')
      ).replace(/\s+/g, ' ').trim();

      if (title.length > 2) {
        meta.title = title;
        break;
      }
    }
  }

  const description = html.match(
    /<meta\b[^>]*name=["']description["'][^>]*content=["']([^"']+)/i
  );

  if (description) {
    meta.description = decodeHTML(description[1]);
  }

  return meta;
}

// --------------------------------------------------
// PRIORITY
// --------------------------------------------------

function priority(server) {
  const order = {
    fastdl: 1,
    pixeldrain: 2,
    gofile: 3,
    gdflix: 4,
    hubcloud: 5,
    hubdrive: 6,
    multicloud: 7,
    drivehub: 8,
    mcloud: 9,
    gdrive: 10,
    mega: 11,
    mediafire: 12,
    streamtape: 13,
    voe: 14,
    '1fichier': 15,
    vikingfile: 16,
    buzzheavier: 17,
    fuckingfast: 18
  };

  return order[server] ?? 50;
}

module.exports = new MobileJSR();



app.get('/debug/mobilejsr', async (req, res) => {
  try {
    const target = req.query.url;

    if (!target) {
      return res.status(400).json({
        success: false,
        error: 'Missing url'
      });
    }

    const parsed = new URL(target);

    if (
      !['mobilejsr.me', 'mobilejsr.best',
         'mobilejsr.com', 'mobilejsr.in',
         'mobilejsr.click'].includes(parsed.hostname)
    ) {
      return res.status(400).json({
        success: false,
        error: 'Unsupported domain'
      });
    }

    const { rawGet } = require('./src/http');

    const response = await rawGet(target, {
      timeout: 15000,
      headers: {
        'User-Agent': 'Mozilla/5.0 Chrome/131.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml'
      }
    });

    const html = String(response.body || '');

    return res.json({
      success: true,
      status: response.status,
      htmlLength: html.length,
      title: (html.match(/<title[^>]*>(.*?)<\/title>/is) || [])[1] || null,
      indicators: {
        scripts: (html.match(/<script/gi) || []).length,
        anchors: (html.match(/<a\b/gi) || []).length,
        iframes: (html.match(/<iframe/gi) || []).length,
        forms: (html.match(/<form/gi) || []).length,
        downloadText: /download/i.test(html),
        challenge: /challenge-platform|just a moment/i.test(html)
      },
      htmlPreview: html.slice(0, 5000)
    });

  } catch (error) {
    return res.status(500).json({
      success: false,
      error: error.message
    });
  }
});
