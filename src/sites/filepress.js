'use strict';

/**
 * FileBee / FilePress plugin  v2.1.0
 * Working method (Dec 2026):
 *   POST {host}/api/file/telegram/downlaod/   ← intentional typo "downlaod"
 *   Body: { "id": "<24hex>" }
 *   → { status:true, data: "https://tgfiles.space?start=TOKEN" }
 *
 * publicDownlaod is DEAD (Method Not Found).
 */

const BaseSite = require('../site-base');
const { rawGet, rawPost, sleep, CookieJar } = require('../http');

class FileBee extends BaseSite {
  constructor() {
    super();
    this.name    = 'FileBee';
    this.id      = 'filebee';
    this.version = '2.1.0';
    this.domains = [
      'filebee.live',
      'filebee.top',
      'filebee.xyz',
      'filepress.lat',
      'filepress.live',
      'filepress.cloud',
      'filepress.today',
      'filepress.cc',
      'new1.filepress.lat',
      'new2.filepress.lat',
      'new3.filepress.live',
      'new3.filepress.cloud',
      'new4.filepress.lat',
      'new6.filepress.lat',   // ← currently active
      'rt.filepress.cloud',
      'rt.filepress.today',
    ];
    this.UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
  }

  extract(url) {
    const u = new URL(url);
    const match =
      u.pathname.match(/\/(?:file|f|d|download)\/([a-f0-9]{20,32})/i) ||
      u.pathname.match(/\/([a-f0-9]{20,32})\/?$/i);

    if (!match) {
      throw new Error(`${this.name}: cannot extract file ID from ${url}`);
    }
    return {
      id  : match[1].toLowerCase(),
      host: u.hostname,
    };
  }

  validate() {
    return { valid: true };
  }

  async bypass(url) {
    const { id } = this.extract(url);
    const jar = new CookieJar();

    // 1) resolve redirect host (filebee.live → new6.filepress.lat)
    let host = 'new6.filepress.lat';
    try {
      const res = await rawGet(url, {
        jar,
        referer: 'https://www.google.com/',
        followRedirects: false,
        headers: this._headers(),
      });
      if ([301, 302, 303, 307, 308].includes(res.status) && res.headers?.location) {
        const loc = res.headers.location.startsWith('http')
          ? res.headers.location
          : new URL(res.headers.location, url).href;
        host = new URL(loc).hostname;
      }
    } catch (_) {}

    // 2) try hosts in priority order
    const hosts = [
      host,
      'new6.filepress.lat',
      'new4.filepress.lat',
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

      // ── PRIMARY: telegram/downlaod (the only working method right now)
      try {
        const res = await rawPost(`${base}/api/file/telegram/downlaod/`, {
          jar,
          body: JSON.stringify({ id }),
          headers: {
            ...this._headers(base),
            'Content-Type': 'application/json',
            'Accept'      : 'application/json, text/plain, */*',
            'Origin'      : base,
            'Referer'     : `${base}/file/${id}`,
          },
          timeout: 25000,
        });

        if (res.status === 429) {
          await sleep(3000 + Math.random() * 2000);
          continue;
        }

        if (res.status >= 400) {
          lastError = `HTTP ${res.status}`;
          continue;
        }

        let json;
        try {
          json = typeof res.body === 'string' ? JSON.parse(res.body) : res.body;
        } catch {
          lastError = 'invalid JSON';
          continue;
        }

        // success shapes
        const data =
          (typeof json?.data === 'string' && json.data) ||
          (json?.data && json.data.link) ||
          json?.link ||
          json?.url ||
          null;

        if (json?.status === true && data) {
          const servers = [];

          // keep original tgfiles.space / t.me link as-is (do NOT break it)
          servers.push({
            label : 'Telegram Bot',
            url   : data,
            server: 'telegram',
            type  : 'deep_link',
          });

          // also expose clean start token if present
          const m = String(data).match(/[?&]start=([A-Za-z0-9_-]+)/);
          if (m) {
            servers.push({
              label : 'Telegram Start Token',
              url   : `https://t.me/share/url?url=${encodeURIComponent(data)}`,
              server: 'telegram-token',
              type  : 'token',
            });
          }

          return this._result({
            site     : this.id,
            file_id  : id,
            metadata : {
              filename: json.name || json.filename || id,
              size    : json.size ? Number(json.size) : null,
              source  : 'telegram',
            },
            servers,
            final_page: base,
          });
        }

        lastError = json?.statusText || json?.error || json?.message || 'empty data';
      } catch (e) {
        lastError = e.message;
      }

      // ── FALLBACK: legacy publicDownlaod (mostly dead)
      try {
        const res = await rawPost(`${base}/api/file/downlaod/`, {
          jar,
          body: JSON.stringify({ id, method: 'publicDownlaod' }),
          headers: {
            ...this._headers(base),
            'Content-Type': 'application/json',
            'Origin'      : base,
            'Referer'     : `${base}/file/${id}`,
          },
          timeout: 20000,
        });

        if (res.status === 200 && res.body) {
          let json;
          try {
            json = typeof res.body === 'string' ? JSON.parse(res.body) : res.body;
          } catch { continue; }

          if (typeof json?.data === 'string' && json.data.length > 10 && !json.data.includes('http')) {
            // GDrive file id
            const gdriveId = json.data;
            return this._result({
              site    : this.id,
              file_id : id,
              metadata: { gdrive_id: gdriveId, source: 'publicDownlaod' },
              servers : [{
                label : 'Google Drive Direct',
                url   : `https://drive.google.com/uc?export=download&id=${gdriveId}&confirm=t`,
                server: 'gdrive',
              }],
              final_page: base,
            });
          }
          if (json?.status === false) {
            lastError = json.statusText || json.error || lastError;
          }
        }
      } catch (_) {}
    }

    throw new Error(`${this.name}: ${lastError || 'koi bhi download link nahi mila'} (${id})`);
  }

  _headers(refererBase) {
    return {
      'User-Agent'               : this.UA,
      'Accept'                   : 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language'          : 'en-US,en;q=0.9',
      'Sec-Ch-Ua'                : '"Chromium";v="131", "Not_A Brand";v="24"',
      'Sec-Ch-Ua-Mobile'         : '?0',
      'Sec-Ch-Ua-Platform'       : '"Windows"',
      'Sec-Fetch-Dest'           : 'empty',
      'Sec-Fetch-Mode'           : 'cors',
      'Sec-Fetch-Site'           : 'same-origin',
      ...(refererBase ? { Referer: refererBase + '/' } : {}),
    };
  }
}

module.exports = new FileBee();
