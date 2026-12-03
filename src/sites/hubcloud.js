'use strict';

const BaseSite = require('../site-base');
const { rawGet, sleep, globalJar } = require('../http');

class HubCloud extends BaseSite {
  constructor() {
    super();
    this.name    = 'HubCloud';
    this.id      = 'hubcloud';
    this.version = '2.0.2';
    this.domains = [
      'hubcloud.pw', 'hubcloud.cx', 'hubcloud.mov', 'hubcloud.ist', 'hubcloud.ink',
      'hubcloud.in', 'hubcloud.fans', 'hubcloud.club',
    ];
  }

  extract(url) {
    const u = new URL(url);
    const match = u.pathname.match(/\/(drive|d|file|video)\/([a-zA-Z0-9_-]+)/);
    if (!match) throw new Error('HubCloud: cannot extract file ID from URL');
    return {
      pathType: match[1],
      id: match[2],
      host: u.hostname,
    };
  }

  validate(html) {
    return {
      valid: typeof html === 'string' && (html.includes('card-header') || html.includes('gamerxyt')),
      reason: 'Missing expected HubCloud structure',
    };
  }

  async bypass(url) {
    const { id, pathType, host: initialHost } = this.extract(url);

    let html1;
    let url1;

    // Pehle original URL try karein (jaise /video/<id>, /file/<id>, /drive/<id>)
    try {
      const directRes = await rawGet(url, { referer: 'https://www.google.com/' });
      if (directRes.status === 200 && typeof directRes.body === 'string' && directRes.body.length > 500) {
        html1 = directRes.body;
        url1 = directRes.finalUrl || url;
      }
    } catch (_) {}

    // Zaroorat pade toh sabhi mirror hosts par same pathType aur /drive/ try karein
    if (!html1) {
      const candidateHosts = [initialHost, ...this.domains].filter(
        (h, idx, arr) => h && arr.indexOf(h) === idx
      );

      for (const host of candidateHosts) {
        const pathsToTry = pathType === 'drive'
          ? [`/drive/${id}`]
          : [`/${pathType}/${id}`, `/drive/${id}`];

        for (const p of pathsToTry) {
          const candidateUrl = `https://${host}${p}`;
          try {
            const r = await rawGet(candidateUrl, { referer: 'https://www.google.com/' });
            if (r.status === 200 && typeof r.body === 'string' && r.body.length > 500) {
              html1 = r.body;
              url1 = r.finalUrl || candidateUrl;
              break;
            }
          } catch (_) {}
        }
        if (html1) break;
      }
    }

    if (!html1) throw new Error(`HubCloud: file not found (${id})`);

    const meta = _parseMeta(html1);

    const tokenUrl = _extractToken(html1);
    if (!tokenUrl) throw new Error('HubCloud: token URL not found');

    globalJar.set('xla', 's4t');
    globalJar.set('xyt', '1');

    await sleep(2600);

    const r2 = await rawGet(tokenUrl, { referer: url1 });
    const body2 = typeof r2.body === 'string' ? r2.body : '';
    const servers = _parseServers(body2);

    if (servers.length === 0) {
      console.error('[hubcloud] final url:', r2.finalUrl || tokenUrl);
      console.error('[hubcloud] html snippet:', body2.slice(0, 1000));
      throw new Error('HubCloud: no download links found — token expired');
    }

    return this._result(id, meta, servers, { final_page: r2.finalUrl || tokenUrl });
  }
}

function _cleanUrl(rawUrl) {
  return typeof rawUrl === 'string' ? rawUrl.replace(/&amp;/g, '&').trim() : '';
}

function _parseMeta(html) {
  const meta = {};
  const fn = html.match(/<div[^>]*card-header[^>]*>\s*([^<\n]{3,200}?)\s*<\/div>/i);
  if (fn) meta.filename = fn[1].trim();

  const sz = html.match(/File Size[\s\S]{1,80}?<i[^>]*>([\d.\s]+[KMGT]?B)<\/i>/i);
  if (sz) meta.size = sz[1].trim();

  const tp = html.match(/File Type[\s\S]{1,80}?<i[^>]*>([^<]+)<\/i>/i);
  if (tp) meta.type = tp[1].trim();

  const dt = html.match(/Share Date[\s\S]{1,80}?<i[^>]*>([^<]+)<\/i>/i);
  if (dt) meta.date = dt[1].trim();

  return meta;
}

function _extractToken(html) {
  const patterns = [
    /href=["'](https?:\/\/gamerxyt\.com[^"']+)["']/i,
    /var\s+url\s*=\s*["'](https?:\/\/[^"']*gamerxyt[^"']+)["']/i,
    /(https?:\/\/gamerxyt\.com\/[^\s"'<>]+)/i,
  ];
  for (const p of patterns) {
    const m = html.match(p);
    if (m) return _cleanUrl(m[1]);
  }
  return null;
}

function _parseServers(html) {
  const links = [];
  const seen = new Set();

  const push = (label, rawUrl, server) => {
    const url = _cleanUrl(rawUrl);
    if (!url || !url.startsWith('http') || seen.has(url)) return;
    seen.add(url);
    links.push({ label, url, server });
  };

  const patterns = [
    { label: 'Direct Server', server: 'r2', re: /href=["'](https:\/\/[a-z0-9]+\.r2\.cloudflarestorage\.com\/[^"']+)["']/gi },
    { label: '10Gbps Server', server: '10gbps', re: /href=["'](https:\/\/gpdl\.hubcloud[^"']+)["']/gi },
    { label: 'PixelDrain Server', server: 'pixeldrain', re: /href=["'](https?:\/\/pixeldrain[^"']+)["']/gi },
    { label: 'Buzz Server', server: 'buzz', re: /href=["'](https:\/\/fuckingfast\.net\/[^"']+)["']/gi },
    { label: 'Telegram', server: 'telegram', re: /href=["'](https:\/\/hubcloud\.[a-z]+\/tg\/go[^"']+)["']/gi },
    { label: 'Watch Online', server: 'stream', re: /href=["'](https?:\/\/hbplay[^"']+)["']/gi },
  ];

  for (const { label, server, re } of patterns) {
    let m;
    while ((m = re.exec(html)) !== null) {
      push(label, m[1], server);
    }
  }

  const pxlJs = html.match(/var\s+pxl\s*=\s*["'](https?:\/\/pixeldrain[^"']+)["']/i);
  if (pxlJs) push('PixelDrain Server', pxlJs[1], 'pixeldrain');

  return links;
}

module.exports = new HubCloud();
