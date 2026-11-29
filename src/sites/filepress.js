'use strict';

/**
 * FileBee / FilePress plugin
 * Domains: filebee.live, filebee.top, *.filepress.lat, *.filepress.live, *.filepress.cloud, *.filepress.today
 *
 * Method:
 *   1. Follow redirects → canonical host
 *   2. POST /api/file/telegram/downlaod/  (note the intentional typo in upstream)
 *   3. Extract Telegram bot start payload
 *   4. (optional) scrape frontend JS for bot username → clean t.me link
 *   5. Return servers[] with telegram deep-link + any direct CDN fallbacks
 *
 * Detection surface: Cloudflare challenge on some nodes, rate-limit on telegram endpoint.
 * Counter: rotate UA, respect 429 with backoff, cache successful base hosts.
 */

const BaseSite = require('../site-base');
const { rawGet, rawPost, sleep, CookieJar } = require('../http');

class FileBee extends BaseSite {
  constructor() {
    super();
    this.name    = 'FileBee';
    this.id      = 'filebee';
    this.version = '1.2.0';
    this.domains = [
      'filebee.live',
      'filebee.top',
      'filebee.live',
      'filebee.xyz',
      'filepress.lat',
      'filepress.live',
      'filepress.cloud',
      'filepress.today',
      'filepress.cc',
      'new4.filepress.lat',
      'new3.filepress.live',
      'new3.filepress.cloud',
      'rt.filepress.cloud',
      'rt.filepress.today',
    ];

    this.UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
    this._botCache = new Map(); // base → bot username
  }

  // ── URL parser ──────────────────────────────────────────────────────────
  extract(url) {
    const u = new URL(url);
    // /file/{24hex} or /f/{id} or trailing segment
    const match =
      u.pathname.match(/\/(?:file|f|d|download)\/([a-f0-9]{20,32})/i) ||
      u.pathname.match(/\/([a-f0-9]{20,32})\/?$/i);

    if (!match) throw new Error(`${this.name}: cannot extract file ID from ${url}`);
    return {
      id  : match[1].toLowerCase(),
      host: u.hostname,
      base: `${u.protocol}//${u.hostname}`,
    };
  }

  validate() {
    return { valid: true };
  }

  // ── core bypass ─────────────────────────────────────────────────────────
  async bypass(url, opts = {}) {
    const jar = new CookieJar();
    let { id, host, base } = this.extract(url);

    // 1. resolve final host (CF / 301 chain)
    const resolved = await this._resolveHost(url, jar);
    base = resolved.base;
    host = resolved.host;

    // 2. primary: telegram download API
    const tg = await this._telegramDownload(base, id, jar);

    const servers = [];
    const meta    = { filename: null, size: null, source: 'telegram' };

    if (tg.data) {
      const deepLink = await this._normalizeTelegramLink(base, tg.data, jar);
      servers.push({
        label : 'Telegram Bot (direct)',
        url   : deepLink,
        server: 'telegram',
        type  : 'deep_link',
      });
    }

    // 3. secondary probes (some nodes still expose legacy endpoints)
    const extras = await this._tryLegacyEndpoints(base, id, jar);
    for (const e of extras) servers.push(e);

    if (servers.length === 0) {
      throw new Error(`${this.name}: no download servers returned for ${id}`);
    }

    // try to enrich metadata from any HTML we already have
    if (tg.meta) Object.assign(meta, tg.meta);

    return this._result(id, meta, servers, {
      resolved_host: host,
      method       : 'telegram+legacy',
    });
  }

  // ── helpers ─────────────────────────────────────────────────────────────

  async _resolveHost(url, jar) {
    const page = await rawGet(url, {
      jar,
      headers: this._headers(),
      maxRedirects: 8,
    });

    const finalUrl = page.url || url;
    const u = new URL(finalUrl);
    return {
      base: `${u.protocol}//${u.hostname}`,
      host: u.hostname,
      body: page.body || '',
    };
  }

  async _telegramDownload(base, id, jar) {
    // official typo is intentional — upstream route is /downlaod/
    const endpoints = [
      `${base}/api/file/telegram/downlaod/`,
      `${base}/api/file/telegram/download/`,   // fallback if they ever fix the typo
      `${base}/api/v1/file/telegram/download`,
    ];

    let lastErr;
    for (const ep of endpoints) {
      try {
        const res = await rawPost(ep, {
          jar,
          headers: {
            ...this._headers(base),
            'Content-Type': 'application/json',
            'Accept'      : 'application/json, text/plain, */*',
            'Origin'      : base,
            'Referer'     : `${base}/file/${id}`,
          },
          body: JSON.stringify({ id }),
          timeout: 25000,
        });

        if (res.status === 429) {
          await sleep(3500 + Math.random() * 2000);
          continue;
        }

        if (res.status >= 400) {
          lastErr = new Error(`HTTP ${res.status}`);
          continue;
        }

        let json;
        try {
          json = typeof res.body === 'string' ? JSON.parse(res.body) : res.body;
        } catch {
          lastErr = new Error('invalid JSON');
          continue;
        }

        // common shapes: { data: "https://t.me/..." } or { data: { link: "..." } }
        const data =
          (typeof json.data === 'string' && json.data) ||
          (json.data && json.data.link) ||
          json.link ||
          json.url ||
          null;

        if (!data) {
          lastErr = new Error(json.statusText || json.message || 'empty data');
          continue;
        }

        return {
          data,
          meta: {
            filename: json.name || json.filename || null,
            size    : json.size ? Number(json.size) : null,
          },
        };
      } catch (e) {
        lastErr = e;
      }
    }

    throw new Error(`${this.name}: telegram API failed — ${lastErr?.message || 'unknown'}`);
  }

  async _normalizeTelegramLink(base, raw, jar) {
    // already a full t.me link
    if (/^https?:\/\/t\.me\//i.test(raw)) return raw;

    // start= payload only → need bot username
    let token = raw;
    if (raw.includes('start=')) {
      token = raw.split('start=')[1].split(/[&\s]/)[0];
    } else if (raw.startsWith('http')) {
      return raw; // unknown full URL, keep as-is
    }

    const bot = await this._getBotUsername(base, jar);
    if (bot) return `https://t.me/${bot}?start=${token}`;

    // last resort — return the raw start payload so the caller can still open it
    return raw.includes('t.me') ? raw : `https://t.me/share?start=${token}`;
  }

  async _getBotUsername(base, jar) {
    if (this._botCache.has(base)) return this._botCache.get(base);

    try {
      const index = await rawGet(base + '/', {
        jar,
        headers: this._headers(base),
        timeout: 12000,
      });

      const jsMatch = (index.body || '').match(/src=["'](\/assets\/index-[^"']+\.js)["']/i);
      if (!jsMatch) return null;

      const js = await rawGet(base + jsMatch[1], {
        jar,
        headers: this._headers(base),
        timeout: 15000,
      });

      // look for t.me/BotName or bot username string patterns
      const botMatch =
        (js.body || '').match(/t\.me\/([A-Za-z0-9_]{5,32})/) ||
        (js.body || '').match(/["']bot["']\s*:\s*["']([A-Za-z0-9_]{5,32})["']/i) ||
        (js.body || '').match(/telegramBot["']?\s*[:=]\s*["']([A-Za-z0-9_]{5,32})["']/i);

      const name = botMatch ? botMatch[1] : null;
      if (name) this._botCache.set(base, name);
      return name;
    } catch {
      return null;
    }
  }

  async _tryLegacyEndpoints(base, id, jar) {
    const candidates = [
      `${base}/api/file/download/${id}`,
      `${base}/api/v1/file/${id}/download`,
      `${base}/download/${id}`,
      `${base}/dl/${id}`,
    ];

    const out = [];
    for (const ep of candidates) {
      try {
        const res = await rawGet(ep, {
          jar,
          headers: this._headers(base),
          timeout: 10000,
          maxRedirects: 0, // we want the Location header
        });

        // 302 / 301 with Location
        const loc = res.headers?.location || res.headers?.Location;
        if (loc && /^https?:\/\//i.test(loc) && !loc.includes('filepress') && !loc.includes('filebee')) {
          out.push({
            label : 'Direct CDN',
            url   : loc,
            server: 'cdn',
            type  : 'direct',
          });
          break;
        }

        // 200 with JSON body containing a link
        if (res.status === 200 && res.body) {
          try {
            const j = JSON.parse(res.body);
            const link = j.link || j.url || j.download || (j.data && j.data.link);
            if (link) {
              out.push({
                label : 'API Direct',
                url   : link,
                server: 'api',
                type  : 'direct',
              });
              break;
            }
          } catch { /* not json */ }
        }
      } catch { /* ignore */ }
    }
    return out;
  }

  _headers(refererBase) {
    return {
      'User-Agent'               : this.UA,
      'Accept'                   : 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language'          : 'en-US,en;q=0.9',
      'Accept-Encoding'          : 'gzip, deflate, br',
      'Sec-Ch-Ua'                : '"Chromium";v="131", "Not_A Brand";v="24"',
      'Sec-Ch-Ua-Mobile'         : '?0',
      'Sec-Ch-Ua-Platform'       : '"Windows"',
      'Sec-Fetch-Dest'           : 'document',
      'Sec-Fetch-Mode'           : 'navigate',
      'Sec-Fetch-Site'           : 'none',
      'Upgrade-Insecure-Requests': '1',
      ...(refererBase ? { Referer: refererBase + '/' } : {}),
    };
  }
}

module.exports = FileBee;
