'use strict';

const https = require('https');
const BaseSite = require('../site-base');
const { rawGet, rawPost, sleep, CookieJar, globalJar } = require('../http');

class HubDrive extends BaseSite {
  constructor() {
    super();
    this.name    = 'HubDrive';
    this.id      = 'hubdrive';
    this.version = '2.0.1';
    this.domains = [
      'hubdrive.blog',
      'hubdrive.de',
      'hubdrive.mom',
      'hubdrive.pro',
    ];
  }

  extract(url) {
    const u = new URL(url);
    const match = u.pathname.match(/\/file\/([a-zA-Z0-9_-]+)/);
    if (!match) throw new Error('HubDrive: file ID nahi mila');
    return { id: match[1], host: u.hostname };
  }

  validate(html) {
    return {
      valid: typeof html === 'string' && html.length > 300,
      reason: 'HubDrive: empty page',
    };
  }

  async bypass(url) {
    const { id, host } = this.extract(url);
    const jar = new CookieJar();

    // Stage 1: Page load
    const page = await rawGet(url, {
      referer: `https://${host}/`,
      jar,
    });

    if (page.status === 404) {
      throw new Error(`HubDrive: file not found (${id})`);
    }

    const meta = _parseMeta(page.body, id);

    // Stage 2 & 3: Intermediate links and chain bypass
    const intermediateLinks = _extractIntermediateLinks(page.body);
    console.log(`[hubdrive] intermediate links found: ${intermediateLinks.length}`);
    intermediateLinks.forEach((l) => console.log(`  -> ${l.type}: ${l.url}`));

    if (intermediateLinks.length > 0) {
      const allServers = [];

      for (const link of intermediateLinks) {
        try {
          if (link.type === 'hubcloud') {
            const hubcloudResult = await _bypassHubCloud(link.url);
            if (hubcloudResult.length > 0) {
              allServers.push(
                ...hubcloudResult.map((s) => ({
                  ...s,
                  label: `[HubCloud] ${s.label}`,
                  via: 'hubcloud',
                }))
              );
            }
          } else if (link.type === 'gofile') {
            const gofileResult = await _bypassGoFile(link.url);
            if (gofileResult.length > 0) {
              allServers.push(
                ...gofileResult.map((s) => ({
                  ...s,
                  label: `[GoFile] ${s.label}`,
                  via: 'gofile',
                }))
              );
            }
          } else if (link.type === 'multicloud') {
            const mcResult = await _bypassMultiCloud(link.url, jar);
            if (mcResult.length > 0) {
              allServers.push(
                ...mcResult.map((s) => ({
                  ...s,
                  label: `[MultiCloud] ${s.label}`,
                  via: 'multicloud',
                }))
              );
            }
          } else {
            allServers.push({
              label: link.label,
              url: link.url,
              server: link.type,
              via: 'direct',
            });
          }
        } catch (e) {
          console.warn(`[hubdrive] chain failed for ${link.type}: ${e.message}`);
          allServers.push({
            label: link.label,
            url: link.url,
            server: link.type,
            via: 'direct-fallback',
          });
        }
      }

      if (allServers.length > 0) {
        return this._result(id, meta, allServers);
      }
    }

    // Stage 4: Direct links on page
    const directServers = _parseDirectLinks(page.body);
    if (directServers.length > 0) {
      return this._result(id, meta, directServers);
    }

    // Stage 5: POST endpoints fallback
    await sleep(1500);
    const csrf = _extractCsrf(page.body);
    const postBody = { _token: csrf || '', action: 'download', id };
    const baseUrl = `https://${host}`;

    const endpoints = [
      `${baseUrl}/file/${id}/download`,
      `${baseUrl}/dl/${id}`,
      `${baseUrl}/download/${id}`,
    ];

    for (const ep of endpoints) {
      try {
        const r = await rawPost(ep, postBody, { referer: url, jar });
        const servers = _parseDirectLinks(r.body);
        if (servers.length > 0) {
          return this._result(id, meta, servers);
        }
      } catch (_) {}
    }

    throw new Error('HubDrive: koi bhi download link nahi mila');
  }
}

function _cleanUrl(rawUrl) {
  return typeof rawUrl === 'string' ? rawUrl.replace(/&amp;/g, '&').trim() : '';
}

async function _bypassHubCloud(url) {
  const idMatch = url.match(/\/(?:file|drive|d)\/([a-zA-Z0-9_-]+)/);
  if (!idMatch) throw new Error('HubCloud chain: ID not found');
  const id = idMatch[1];

  const DRIVE_HOSTS = ['hubcloud.mov', 'hubcloud.cx', 'hubcloud.in', 'hubcloud.pw'];
  let html1;
  let url1;

  for (const host of DRIVE_HOSTS) {
    const tryUrl = `https://${host}/drive/${id}`;
    try {
      const r = await rawGet(tryUrl, { referer: 'https://www.google.com/' });
      if (r.status === 200 && r.body && r.body.length > 500) {
        html1 = r.body;
        url1 = r.finalUrl || tryUrl;
        break;
      }
    } catch (_) {}
  }

  if (!html1) throw new Error('HubCloud chain: page not found');

  const tokenPatterns = [
    /href=["'](https?:\/\/gamerxyt\.com[^"']+)["']/i,
    /var\s+url\s*=\s*["'](https?:\/\/[^"']*gamerxyt[^"']+)["']/i,
    /(https?:\/\/gamerxyt\.com\/[^\s"'<>]+)/i,
  ];

  let tokenUrl = null;
  for (const p of tokenPatterns) {
    const m = html1.match(p);
    if (m) {
      tokenUrl = _cleanUrl(m[1]);
      break;
    }
  }
  if (!tokenUrl) throw new Error('HubCloud chain: token not found');

  globalJar.set('xla', 's4t');
  globalJar.set('xyt', '1');
  await sleep(2600);

  const r2 = await rawGet(tokenUrl, { referer: url1 });
  return _parseHubCloudServers(r2.body || '');
}

function _parseHubCloudServers(html) {
  const links = [];
  const seen = new Set();

  const push = (label, raw, server) => {
    const url = _cleanUrl(raw);
    if (!url || !url.startsWith('http') || seen.has(url)) return;
    seen.add(url);
    links.push({ label, url, server });
  };

  let m;
  const r2Re = /href=["'](https:\/\/[a-z0-9]+\.r2\.cloudflarestorage\.com\/[^"']+)["']/gi;
  while ((m = r2Re.exec(html)) !== null) push('Direct Server', m[1], 'r2');

  const gpdlRe = /href=["'](https:\/\/gpdl\.hubcloud[^"']+)["']/gi;
  while ((m = gpdlRe.exec(html)) !== null) push('10Gbps Server', m[1], '10gbps');

  const pxlJs = html.match(/var\s+pxl\s*=\s*["'](https?:\/\/pixeldrain[^"']+)["']/i);
  if (pxlJs) push('PixelDrain', pxlJs[1], 'pixeldrain');

  const pxlRe = /href=["'](https?:\/\/pixeldrain[^"']+)["']/gi;
  while ((m = pxlRe.exec(html)) !== null) push('PixelDrain', m[1], 'pixeldrain');

  const ffRe = /href=["'](https:\/\/fuckingfast\.net\/[^"']+)["']/gi;
  while ((m = ffRe.exec(html)) !== null) push('Buzz Server', m[1], 'buzz');

  return links;
}

async function _bypassGoFile(url) {
  const id = url.match(/\/d\/([a-zA-Z0-9_-]+)/)?.[1];
  if (!id) throw new Error('GoFile chain: ID not found');

  const payload = '{}';
  const tokenRaw = await new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: 'api.gofile.io',
        path: '/accounts',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
          Origin: 'https://gofile.io',
        },
        timeout: 10000,
      },
      (res) => {
        let raw = '';
        res.on('data', (c) => {
          raw += c;
        });
        res.on('end', () => resolve(raw));
      }
    );
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('GoFile token request timed out'));
    });
    req.write(payload);
    req.end();
  });

  const tokenJson = JSON.parse(tokenRaw);
  if (tokenJson.status !== 'ok' || !tokenJson.data?.token) {
    throw new Error('GoFile chain: token failed');
  }
  const token = tokenJson.data.token;

  const apiUrl = `https://api.gofile.io/contents/${id}?wt=4fd6sg89d7s6&cache=true&token=${encodeURIComponent(token)}`;
  const r = await rawGet(apiUrl, {
    referer: 'https://gofile.io/',
    headers: { Accept: 'application/json' },
  });
  const json = JSON.parse(r.body);

  if (json.status !== 'ok') {
    throw new Error(`GoFile chain: ${json.status}`);
  }

  const servers = [];
  const children = json.data?.children ? Object.values(json.data.children) : [json.data];
  for (const child of children) {
    if (!child || child.type !== 'file') continue;
    const dlUrl = _cleanUrl(child.link || child.directLink);
    if (dlUrl) {
      servers.push({
        label: child.name || 'GoFile CDN',
        url: dlUrl,
        server: 'gofile',
      });
    }
  }
  return servers;
}

async function _bypassMultiCloud(url, jar) {
  const r = await rawGet(url, { referer: url, jar });
  return _parseDirectLinks(r.body || '');
}

function _extractIntermediateLinks(html) {
  const links = [];
  const seen = new Set();

  const push = (type, raw, label) => {
    const url = _cleanUrl(raw);
    if (!url || seen.has(url)) return;
    seen.add(url);
    links.push({ type, url, label });
  };

  const patterns = [
    { type: 'hubcloud', label: 'HubCloud Server', re: /href=["'](https?:\/\/hubcloud\.[a-z]+\/(?:drive|d)\/[a-zA-Z0-9_-]+)["']/gi },
    { type: 'hubcloud', label: 'HubCloud Server', re: /href=["'](https?:\/\/hubcloud[^"'/]*\/file\/[a-zA-Z0-9_-]+)["']/gi },
    { type: 'gofile', label: 'GoFile Server', re: /href=["'](https?:\/\/gofile\.io\/d\/[a-zA-Z0-9_-]+)["']/gi },
    { type: 'multicloud', label: 'MultiCloud Server', re: /href=["'](https?:\/\/[^"']*multicloudlinks[^"']+)["']/gi },
    { type: 'gdrive', label: 'Google Drive', re: /href=["'](https?:\/\/drive\.google\.com\/[^"']+)["']/gi },
    { type: 'pixeldrain', label: 'PixelDrain', re: /href=["'](https?:\/\/pixeldrain[^"']+)["']/gi },
    { type: 'mega', label: 'Mega', re: /href=["'](https?:\/\/mega\.nz\/[^"']+)["']/gi },
    { type: 'mediafire', label: 'MediaFire', re: /href=["'](https?:\/\/[^"']*mediafire[^"']+)["']/gi },
    { type: 'r2', label: 'Direct Server', re: /href=["'](https?:\/\/[^"']*\.r2\.cloudflarestorage[^"']+)["']/gi },
    { type: 'buzz', label: 'Buzz Server', re: /href=["'](https?:\/\/fuckingfast\.net\/[^"']+)["']/gi },
    { type: 'terabox', label: 'TeraBox', re: /href=["'](https?:\/\/[^"']*terabox[^"']+)["']/gi },
    { type: '1fichier', label: '1Fichier', re: /href=["'](https?:\/\/1fichier\.com\/[^"']+)["']/gi },
  ];

  for (const { type, label, re } of patterns) {
    let m;
    while ((m = re.exec(html)) !== null) {
      push(type, m[1], label);
    }
  }

  return links;
}

function _parseDirectLinks(html) {
  const links = [];
  const seen = new Set();

  const push = (label, raw, server) => {
    const url = _cleanUrl(raw);
    if (!url || !url.startsWith('http') || seen.has(url) || url.length < 25) return;
    seen.add(url);
    links.push({ label, url, server });
  };

  const patterns = [
    { label: 'Direct Server', server: 'r2', re: /href=["'](https?:\/\/[^"']*\.r2\.cloudflarestorage[^"']+)["']/gi },
    { label: 'Google Drive', server: 'gdrive', re: /href=["'](https?:\/\/drive\.google\.com\/[^"']+)["']/gi },
    { label: 'PixelDrain', server: 'pixeldrain', re: /href=["'](https?:\/\/pixeldrain[^"']+)["']/gi },
    { label: 'Mega', server: 'mega', re: /href=["'](https?:\/\/mega\.nz\/[^"']+)["']/gi },
    { label: 'Buzz Server', server: 'buzz', re: /href=["'](https?:\/\/fuckingfast\.net\/[^"']+)["']/gi },
    { label: 'MediaFire', server: 'mediafire', re: /href=["'](https?:\/\/[^"']*mediafire[^"']+)["']/gi },
    { label: 'TeraBox', server: 'terabox', re: /href=["'](https?:\/\/[^"']*terabox[^"']+)["']/gi },
    { label: '1Fichier', server: '1fichier', re: /href=["'](https?:\/\/1fichier\.com\/[^"']+)["']/gi },
  ];

  for (const { label, server, re } of patterns) {
    let m;
    while ((m = re.exec(html)) !== null) {
      push(label, m[1], server);
    }
  }

  return links;
}

function _parseMeta(html, fallbackId) {
  const meta = {};
  const h = html.match(/<h[1-4][^>]*>([^<]{5,200}?)<\/h[1-4]>/i);
  meta.filename = h ? h[1].trim() : fallbackId;
  const sz = html.match(/(\d+(?:\.\d+)?\s*(?:GB|MB|KB))/i);
  if (sz) meta.size = sz[1];
  return meta;
}

function _extractCsrf(html) {
  const m =
    html.match(/<meta[^>]*name=["']csrf-token["'][^>]*content=["']([^"']+)["']/i) ||
    html.match(/name=["']_token["'][^>]*value=["']([^"']+)["']/i);
  return m ? m[1] : null;
}

module.exports = new HubDrive();
