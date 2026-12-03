
'use strict';

const BaseSite = require('../site-base');
const { rawGet, sleep, globalJar } = require('../http');

class HubCloud extends BaseSite {
  constructor() {
    super();

    this.name = 'HubCloud';
    this.id = 'hubcloud';
    this.version = '2.1.0';

    this.domains = [
      'hubcloud.pw',
      'hubcloud.cx',
      'hubcloud.mov',
      'hubcloud.ist',
      'hubcloud.ink',
      'hubcloud.in',
      'hubcloud.fans',
      'hubcloud.club'
    ];
  }

  
extract(url) {
  const u = new URL(url);

  const match = u.pathname.match(
    /^\/(?:drive|d|video)\/([a-zA-Z0-9_-]+)\/?$/i
  );

  if (!match) {
    throw new Error(
      'HubCloud: unsupported URL format. Expected /drive/ID, /d/ID or /video/ID'
    );
  }

  return {
    id: match[1],
    host: u.hostname,
    pathType: u.pathname.split('/')[1].toLowerCase()
  };
}

  async bypass(url) {
    const { id, host } = this.extract(url);

    let html1 = null;
    let url1 = null;

    // Try original host first, then other supported hosts.
    const hosts = [
      host,
      ...this.domains.filter(h => h !== host)
    ];

    for (const domain of hosts) {
      const driveUrl = `https://${domain}/drive/${id}`;

      try {
        const response = await rawGet(driveUrl, {
          referer: 'https://www.google.com/'
        });

        if (
          response.status === 200 &&
          typeof response.body === 'string' &&
          response.body.length > 500 &&
          this.validate(response.body).valid
        ) {
          html1 = response.body;
          url1 = response.finalUrl || driveUrl;
          break;
        }
      } catch (err) {
        // Continue to the next supported host.
      }
    }

    if (!html1) {
      throw new Error(`HubCloud: file not found (${id})`);
    }

    const meta = parseMeta(html1);
    const tokenUrl = extractToken(html1, url1);

    if (!tokenUrl) {
      throw new Error('HubCloud: token URL not found');
    }

    globalJar.set('xla', 's4t');
    globalJar.set('xyt', '1');

    await sleep(2600);

    const response = await rawGet(tokenUrl, {
      referer: url1
    });

    const servers = parseServers(response.body);

    if (!servers.length) {
      throw new Error(
        'HubCloud: no supported server links found'
      );
    }

    return this._result(id, meta, servers, {
      final_page: response.finalUrl || tokenUrl
    });
  }
}

function decodeHTML(value) {
  return String(value || '')
    .replace(/&amp;/gi, '&')
    .replace(/&#38;/g, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'");
}

function parseMeta(html) {
  const meta = {};

  const filename = html.match(
    /<div[^>]*class=["'][^"']*card-header[^"']*["'][^>]*>\s*([^<\n]{3,200})/i
  );

  if (filename) {
    meta.filename = filename[1].trim();
  }

  const size = html.match(
    /File Size[\s\S]{1,100}?<i[^>]*>([^<]+)<\/i>/i
  );

  if (size) meta.size = size[1].trim();

  const type = html.match(
    /File Type[\s\S]{1,100}?<i[^>]*>([^<]+)<\/i>/i
  );

  if (type) meta.type = type[1].trim();

  const date = html.match(
    /Share Date[\s\S]{1,100}?<i[^>]*>([^<]+)<\/i>/i
  );

  if (date) meta.date = date[1].trim();

  return meta;
}

function extractToken(html, baseUrl) {
  const patterns = [
    /href=["'](https?:\/\/gamerxyt\.com[^"']+)["']/i,
    /var\s+url\s*=\s*["'](https?:\/\/[^"']*gamerxyt[^"']*)["']/i,
    /(https?:\/\/gamerxyt\.com\/[^\s"'<>]+)/i
  ];

  for (const pattern of patterns) {
    const match = html.match(pattern);

    if (match) {
      try {
        return new URL(
          decodeHTML(match[1]),
          baseUrl
        ).href;
      } catch (_) {}
    }
  }

  return null;
}

function parseServers(html) {
  const links = [];
  const seen = new Set();

  const push = (label, value, server) => {
    if (!value) return;

    let url;

    try {
      url = decodeHTML(value).trim();
      const parsed = new URL(url);

      if (!['http:', 'https:'].includes(parsed.protocol)) {
        return;
      }
    } catch (_) {
      return;
    }

    if (seen.has(url)) return;

    seen.add(url);
    links.push({ label, url, server });
  };

  const patterns = [
    {
      regex: /href=["'](https:\/\/[a-z0-9.-]+\.r2\.cloudflarestorage\.com\/[^"']+)["']/gi,
      label: 'Direct Server',
      server: 'r2'
    },
    {
      regex: /href=["'](https:\/\/gpdl\.hubcloud[^"']+)["']/gi,
      label: '10Gbps Server',
      server: '10gbps'
    },
    {
      regex: /href=["'](https?:\/\/pixeldrain[^"']+)["']/gi,
      label: 'PixelDrain Server',
      server: 'pixeldrain'
    },
    {
      regex: /href=["'](https:\/\/fuckingfast\.net\/[^"']+)["']/gi,
      label: 'Buzz Server',
      server: 'buzz'
    },
    {
      regex: /href=["'](https:\/\/hubcloud\.[a-z]+\/tg\/go[^"']+)["']/gi,
      label: 'Telegram',
      server: 'telegram'
    },
    {
      regex: /href=["'](https:\/\/hbplay[^"']+)["']/gi,
      label: 'Watch Online',
      server: 'stream'
    }
  ];

  for (const item of patterns) {
    let match;

    while ((match = item.regex.exec(html)) !== null) {
      push(item.label, match[1], item.server);
    }
  }

  return links;
}

module.exports = new HubCloud();
