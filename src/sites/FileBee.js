'use strict';

const BaseSite = require('../site-base');
const { rawGet, rawPost, sleep, CookieJar } = require('../http');

class FilePress extends BaseSite {
  constructor() {
    super();
    this.name    = 'FilePress';
    this.id      = 'filepress';
    this.version = '1.0.0';
    this.domains = [
      'filebee.live',
      'filebee.xyz',
      'filebee.top',
      'filepress.lat',
      'filepress.store',
      'filepress.me',
      'filepress.cc',
      'new1.filepress.lat',
      'new2.filepress.lat',
      'new6.filepress.lat',
    ];
  }

  extract(url) {
    const u = new URL(url);
    // /file/6b225980a0bf5b5cf43e049f
    const match = u.pathname.match(/\/file\/([a-f0-9]{20,32})/i)
               || u.pathname.match(/\/([a-f0-9]{20,32})\/?$/i);
    if (!match) throw new Error('FilePress: cannot extract file ID');
    return {
      id: match[1],
      host: u.hostname,
    };
  }

  validate(html) {
    return {
      valid : typeof html === 'string' && (
                html.includes('filepress') ||
                html.includes('FilePress') ||
                html.includes('Just a moment') ||   // CF challenge page
                html.includes('download')
              ),
      reason: 'Missing FilePress structure',
    };
  }

  async bypass(url) {
    const { id } = this.extract(url);
    const jar = new CookieJar();

    // ── Stage 1: resolve real host (follow redirects) ────────────────
    let host = new URL(url).hostname;
    try {
      const res = await rawGet(url, {
        jar,
        referer: 'https://www.google.com/',
        followRedirects: false,
        headers: this._browserHeaders(),
      });
      if ([301, 302, 303, 307, 308].includes(res.status) && res.headers?.location) {
        const next = res.headers.location.startsWith('http')
          ? res.headers.location
          : new URL(res.headers.location, url).href;
        host = new URL(next).hostname;
      }
    } catch (_) {}

    // ── Stage 2: try multiple API endpoints ──────────────────────────
    const apis = [
      `https://${host}/api/file/downlaod/`,          // intentional typo
      `https://${host}/api/file/download/`,
      `https://${host}/api/file/telegram/downlaod/`,
      // fallback mirrors
      ...this.domains.map(d => `https://${d}/api/file/downlaod/`),
    ];

    const payload = {
      id,
      method: 'publicDownlaod',   // site uses this exact spelling
    };

    let lastError = null;
    const seen = new Set();

    for (const api of apis) {
      if (seen.has(api)) continue;
      seen.add(api);

      try {
        const res = await rawPost(api, {
          jar,
          body: JSON.stringify(payload),
          headers: {
            ...this._browserHeaders(),
            'Content-Type': 'application/json',
            'Referer'     : `https://${new URL(api).hostname}/`,
            'Origin'      : `https://${new URL(api).hostname}`,
          },
        });

        if (!res || res.status >= 400) {
          lastError = `HTTP ${res?.status || 'error'}`;
          continue;
        }

        let data;
        try {
          data = typeof res.body === 'string' ? JSON.parse(res.body) : res.body;
        } catch {
          lastError = 'Invalid JSON';
          continue;
        }

        // Possible response shapes
        let gdriveId = null;
        if (typeof data?.data === 'string' && data.data.length > 10) {
          gdriveId = data.data;
        } else if (data?.data?.file_id) {
          gdriveId = data.data.file_id;
        } else if (data?.data?.id) {
          gdriveId = data.data.id;
        } else if (data?.file_id) {
          gdriveId = data.file_id;
        }

        if (gdriveId) {
          const direct = `https://drive.google.com/uc?export=download&id=${gdriveId}&confirm=t`;
          const view   = `https://drive.google.com/file/d/${gdriveId}/view`;

          return this._result({
            site: this.id,
            file_id: id,
            metadata: {
              filename: data?.data?.name || data?.name || id,
              size: data?.data?.size || data?.size || null,
              gdrive_id: gdriveId,
            },
            servers: [
              {
                label: 'Google Drive Direct',
                url: direct,
                server: 'gdrive',
              },
              {
                label: 'Google Drive View',
                url: view,
                server: 'gdrive-view',
              },
            ],
          });
        }

        // Telegram fallback
        const tg = data?.data || data?.url || data?.link;
        if (typeof tg === 'string' && tg.includes('t.me')) {
          return this._result({
            site: this.id,
            file_id: id,
            servers: [{
              label: 'Telegram',
              url: tg,
              server: 'telegram',
            }],
          });
        }

        lastError = data?.statusText || data?.message || 'No download data';
      } catch (e) {
        lastError = e.message;
      }
    }

    throw new Error(`FilePress: ${lastError || 'koi bhi download link nahi mila'}`);
  }

  _browserHeaders() {
    return {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      'Accept': 'application/json, text/plain, */*',
      'Accept-Language': 'en-US,en;q=0.9',
      'Sec-Fetch-Dest': 'empty',
      'Sec-Fetch-Mode': 'cors',
      'Sec-Fetch-Site': 'same-origin',
    };
  }
}

module.exports = new FilePress();
