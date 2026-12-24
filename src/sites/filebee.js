'use strict';

const BaseSite = require('../site-base');
const { rawGet, rawPost, sleep, CookieJar } = require('../http');

class FilePress extends BaseSite {
  constructor() {
    super();
    this.name    = 'FilePress';
    this.id      = 'filepress';
    this.version = '2.0.0';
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
    const match = u.pathname.match(/\/file\/([a-f0-9]{20,32})/i)
               || u.pathname.match(/\/([a-f0-9]{20,32})\/?$/i);
    if (!match) throw new Error('FilePress: cannot extract file ID');
    return { id: match[1], host: u.hostname };
  }

  validate() {
    return { valid: true, reason: '' };
  }

  async bypass(url) {
    const { id } = this.extract(url);
    const jar = new CookieJar();

    // ── 1. Resolve real host (filebee.live → new6.filepress.lat) ──────
    let host = 'new6.filepress.lat';
    try {
      const res = await rawGet(url, {
        jar,
        referer: 'https://www.google.com/',
        followRedirects: false,
        headers: this._headers(),
      });
      if ([301, 302, 303, 307, 308].includes(res.status) && res.headers?.location) {
        const next = res.headers.location.startsWith('http')
          ? res.headers.location
          : new URL(res.headers.location, url).href;
        host = new URL(next).hostname;
      }
    } catch (_) {}

    // Prefer current working mirrors
    const hosts = [
      host,
      'new6.filepress.lat',
      'new2.filepress.lat',
      'new1.filepress.lat',
      'filepress.lat',
      ...this.domains,
    ];
    const seen = new Set();

    let lastError = null;

    for (const h of hosts) {
      if (seen.has(h)) continue;
      seen.add(h);

      const base = `https://${h}`;

      // ── Primary: Telegram endpoint (currently the only working one) ─
      try {
        const res = await rawPost(`${base}/api/file/telegram/downlaod/`, {
          jar,
          body: JSON.stringify({ id }),
          headers: {
            ...this._headers(),
            'Content-Type': 'application/json',
            'Referer'     : `${base}/`,
            'Origin'      : base,
          },
        });

        if (res?.status === 200 && res.body) {
          let data;
          try {
            data = typeof res.body === 'string' ? JSON.parse(res.body) : res.body;
          } catch {
            lastError = 'Invalid JSON';
            continue;
          }

          if (data?.status === true && data?.data) {
            const tg = String(data.data);
            const servers = [];

            // tgfiles.space or t.me link
            servers.push({
              label: 'Telegram Bot',
              url: tg,
              server: 'telegram',
            });

            // Also make clean t.me start link if possible
            const startMatch = tg.match(/[?&]start=([A-Za-z0-9_-]+)/);
            if (startMatch) {
              servers.push({
                label: 'Telegram Start Token',
                url: `https://t.me/share/url?url=${encodeURIComponent(tg)}`,
                server: 'telegram-token',
              });
            }

            return this._result({
              site: this.id,
              file_id: id,
              metadata: { filename: id },
              servers,
              final_page: base,
            });
          }

          lastError = data?.statusText || data?.error || 'No data';
        }
      } catch (e) {
        lastError = e.message;
      }

      // ── Fallback: old publicDownlaod (mostly dead, but try) ─────────
      try {
        const res = await rawPost(`${base}/api/file/downlaod/`, {
          jar,
          body: JSON.stringify({ id, method: 'publicDownlaod' }),
          headers: {
            ...this._headers(),
            'Content-Type': 'application/json',
            'Referer'     : `${base}/`,
            'Origin'      : base,
          },
        });

        if (res?.status === 200 && res.body) {
          let data;
          try {
            data = typeof res.body === 'string' ? JSON.parse(res.body) : res.body;
          } catch {
            continue;
          }

          if (data?.data && typeof data.data === 'string' && data.data.length > 10) {
            // GDrive ID returned
            const gdriveId = data.data;
            return this._result({
              site: this.id,
              file_id: id,
              metadata: { gdrive_id: gdriveId },
              servers: [
                {
                  label: 'Google Drive Direct',
                  url: `https://drive.google.com/uc?export=download&id=${gdriveId}&confirm=t`,
                  server: 'gdrive',
                },
              ],
            });
          }
          lastError = data?.statusText || data?.error || lastError;
        }
      } catch (_) {}
    }

    throw new Error(`FilePress: ${lastError || 'koi bhi download link nahi mila'}`);
  }

  _headers() {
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
