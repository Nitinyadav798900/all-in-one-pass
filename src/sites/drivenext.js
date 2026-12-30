'use strict';

/**
 * DriveNext plugin v1.1.0
 *
 * Permanent:  GET  /dl/{shortToken}
 * Generate:   POST /dl/generate_link.php?token={short}
 *             → { success, url: /dl/{longToken}, expires_at }
 *
 * Providers on temp page:
 *   R2          → direct r2.dev URL (no further resolve)
 *   INSTANTDLV3 → POST /dl/instantdlv3_request.php  body t={long}
 *                 → { status:"success", dl:"https://..." }
 *   TRANSFER_IT → transfer.it link as-is
 *   ZIPDISK/TOBX→ POST /dl/tobx_request.php  body t={long}
 *                 poll until { status:"success", url:"https://..." }
 *                 (status processing / retry with wait)
 *   PLAYER      → POST /dl/player_go.php  body x={linkId}
 *                 → { success, url: play.drivenext.cfd/watch.php?t=JWT }
 *                 JWT payload.u = underlying stream/file URL
 *   TG_CLOUD    → GET /link/{id} followRedirects:false → Location: t.me/...?start=...
 */

const BaseSite = require('../site-base');
const { rawGet, rawPost, sleep, CookieJar } = require('../http');

class DriveNext extends BaseSite {
  constructor() {
    super();
    this.name    = 'DriveNext';
    this.id      = 'drivenext';
    this.version = '1.1.0';
    this.domains = [
      'dl1.drivenext.cfd',
      'dl.drivenext.cfd',
      'drivenext.cfd',
      'www.drivenext.cfd',
      'play.drivenext.cfd',
    ];
  }

  extract(url) {
    const u = new URL(url);
    // permanent / temp: /dl/{token}
    // player intermediate: /link/{id}
    // tobx page: /dl/tobx.php?t=...
    if (/\/dl\/tobx\.php/i.test(u.pathname)) {
      const t = u.searchParams.get('t');
      if (!t) throw new Error('DriveNext: tobx page missing t=');
      return { token: t, host: u.hostname, origin: `https://${u.hostname}`, kind: 'tobx' };
    }
    const linkM = u.pathname.match(/\/link\/([a-zA-Z0-9_-]+)/i);
    if (linkM) {
      return { token: linkM[1], host: u.hostname, origin: `https://${u.hostname}`, kind: 'link' };
    }
    const m = u.pathname.match(/\/dl\/([a-zA-Z0-9_-]+)/i);
    if (!m) throw new Error('DriveNext: cannot extract token from URL');
    return { token: m[1], host: u.hostname, origin: `https://${u.hostname}`, kind: 'dl' };
  }

  validate(html) {
    return {
      valid: /dl-file-name|generate_link|dl-provider|Generate Link|tobx_request|player_go/i.test(html || ''),
      reason: 'Missing DriveNext page structure',
    };
  }

  async bypass(url) {
    const parsed = this.extract(url);
    const jar = new CookieJar();
    const origin = parsed.origin;

    // direct entry on tobx / link pages
    if (parsed.kind === 'tobx') {
      const final = await this._tobx(origin, parsed.token, jar, url);
      if (!final) throw new Error('DriveNext: TOBX resolve failed');
      return this._result(parsed.token, { filename: parsed.token }, [{
        label: 'TOBX CDN',
        url: final,
        server: 'tobx',
        via: 'drivenext-tobx',
      }]);
    }

    if (parsed.kind === 'link') {
      // try player_go first, else TG Location
      const player = await this._player(origin, parsed.token, jar, url);
      if (player) {
        const servers = [{
          label: 'Video Player',
          url: player.watchUrl,
          server: 'player',
          via: 'drivenext-player',
        }];
        if (player.streamUrl) {
          servers.push({
            label: 'Player Stream Direct',
            url: player.streamUrl,
            server: 'r2',
            via: 'drivenext-player-jwt',
          });
        }
        return this._result(parsed.token, { filename: parsed.token }, servers);
      }
      const tg = await this._tgLocation(origin, parsed.token, jar, url);
      if (tg) {
        return this._result(parsed.token, { filename: parsed.token }, [{
          label: 'TGDL Server',
          url: tg,
          server: 'tgcloud',
          via: 'drivenext-tg',
        }]);
      }
      throw new Error('DriveNext: /link/ resolve failed (not player, not tg)');
    }

    // ── Stage 1: permanent / temp page ────────────────────────────────
    const page = await rawGet(url, {
      jar,
      referer: `${origin}/`,
      headers: {
        Accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
        'Upgrade-Insecure-Requests': '1',
      },
      timeout: 20000,
    });

    if (page.status === 404) throw new Error('DriveNext: file not found');
    if (page.status >= 400) throw new Error(`DriveNext: HTTP ${page.status}`);

    let html = page.body || '';
    const meta = _parseMeta(html, parsed.token);

    let providers = _parseProviders(html, origin);
    let longToken = null;
    let tempUrl = page.finalUrl || url;

    const needsGenerate =
      providers.length === 0 ||
      /generate_link\.php|id=["']genBtn["']/i.test(html);

    if (needsGenerate) {
      const gen = await this._generate(origin, parsed.token, jar, tempUrl);
      longToken = _tokenFromUrl(gen.url) || gen.url.split('/').pop();
      tempUrl = gen.url;

      const tempPage = await rawGet(tempUrl, {
        jar,
        referer: url,
        headers: { Accept: 'text/html,application/xhtml+xml,*/*;q=0.8' },
        timeout: 20000,
      });

      if (tempPage.status >= 400) {
        throw new Error(`DriveNext: temp page HTTP ${tempPage.status}`);
      }

      html = tempPage.body || '';
      if (/This download link has expired/i.test(html)) {
        throw new Error('DriveNext: generated link expired — retry');
      }

      providers = _parseProviders(html, origin);
      const meta2 = _parseMeta(html, parsed.token);
      if (meta2.filename && meta2.filename !== parsed.token) Object.assign(meta, meta2);
    } else {
      longToken = _tokenFromHtml(html) || parsed.token;
    }

    if (!longToken) longToken = parsed.token;

    if (providers.length === 0) {
      console.error('[drivenext] html snippet:', html.slice(0, 2000));
      throw new Error('DriveNext: no provider buttons found');
    }

    console.log(`[drivenext] providers: ${providers.length} long=${longToken.slice(0, 16)}…`);

    // ── Stage 2: resolve each provider to final URL ───────────────────
    const servers = [];
    const seen = new Set();

    const push = (label, finalUrl, server, via) => {
      if (!finalUrl || !finalUrl.startsWith('http') || seen.has(finalUrl)) return;
      seen.add(finalUrl);
      servers.push({
        label,
        url: finalUrl,
        server: _guessServer(finalUrl, server),
        via: via || 'drivenext',
      });
    };

    for (const p of providers) {
      try {
        if (p.server === 'r2' || /r2\.dev|r2\.cloudflare/i.test(p.url)) {
          push(p.label || 'R2 Fast DL', p.url, 'r2', 'drivenext-r2');
          continue;
        }

        if (p.server === 'instantdl' || p.instant) {
          const inst = await this._instant(origin, longToken, jar, tempUrl);
          if (inst) push(p.label || 'Instant DL', inst, 'instantdl', 'drivenext-instantdl');
          continue;
        }

        if (p.server === 'tobx' || /tobx\.php/i.test(p.url)) {
          const tobxUrl = await this._tobx(origin, longToken, jar, tempUrl);
          if (tobxUrl) push(p.label || 'TOBX CDN', tobxUrl, 'tobx', 'drivenext-tobx');
          continue;
        }

        if (p.server === 'player' || (p.provider || '').includes('PLAYER')) {
          const linkId = _linkIdFromHref(p.url) || null;
          if (linkId) {
            const player = await this._player(origin, linkId, jar, tempUrl);
            if (player) {
              push(p.label || 'Video Player', player.watchUrl, 'player', 'drivenext-player');
              if (player.streamUrl) {
                push('Player Stream Direct', player.streamUrl, 'r2', 'drivenext-player-jwt');
              }
            }
          }
          continue;
        }

        if (p.server === 'tgcloud' || (p.provider || '').includes('TG')) {
          const linkId = _linkIdFromHref(p.url) || null;
          if (linkId) {
            const tg = await this._tgLocation(origin, linkId, jar, tempUrl);
            if (tg) push(p.label || 'TGDL Server', tg, 'tgcloud', 'drivenext-tg');
          } else if (p.url.startsWith('http')) {
            push(p.label || 'TGDL Server', p.url, 'tgcloud', 'drivenext-tg');
          }
          continue;
        }

        if (p.server === 'transferit' || /transfer\.it/i.test(p.url)) {
          push(p.label || 'TR Server', p.url, 'transferit', 'drivenext-transfer');
          continue;
        }

        // generic absolute
        let u = p.url;
        if (u.startsWith('/')) u = origin + u;
        if (u.startsWith('http') && u !== '#') push(p.label || 'Download', u, p.server, 'drivenext');
      } catch (e) {
        console.warn(`[drivenext] provider ${p.server} failed: ${e.message}`);
      }

      await sleep(200);
    }

    if (servers.length === 0) {
      throw new Error('DriveNext: all provider resolves failed');
    }

    servers.sort((a, b) => _priority(a.server) - _priority(b.server));

    return this._result(parsed.token, meta, servers, {
      temp_url: tempUrl,
      long_token: longToken,
      expires_note: 'temp page ~30 min; R2 object stable; TOBX/Instant/Player tokens shorter',
    });
  }

  // ── generate ────────────────────────────────────────────────────────
  async _generate(origin, token, jar, referer) {
    const endpoint = `${origin}/dl/generate_link.php?token=${encodeURIComponent(token)}`;
    const r = await rawPost(endpoint, {}, {
      jar,
      referer,
      headers: {
        Accept: 'application/json, text/plain, */*',
        'X-Requested-With': 'XMLHttpRequest',
        Origin: origin,
      },
      timeout: 20000,
    });

    let json;
    try {
      json = typeof r.body === 'string' ? JSON.parse(r.body) : r.body;
    } catch {
      throw new Error('DriveNext: generate_link invalid JSON');
    }

    if (!json?.success || !json?.url) {
      throw new Error(`DriveNext: generate_link failed — ${json?.error || 'unknown'}`);
    }
    return json;
  }

  // ── InstantDLv3 ─────────────────────────────────────────────────────
  async _instant(origin, longToken, jar, referer) {
    const r = await rawPost(`${origin}/dl/instantdlv3_request.php`, {
      t: String(longToken),
    }, {
      jar,
      referer,
      headers: {
        Accept: 'application/json, text/plain, */*',
        Origin: origin,
        'X-Requested-With': 'XMLHttpRequest',
      },
      timeout: 25000,
    });

    let json;
    try {
      json = typeof r.body === 'string' ? JSON.parse(r.body) : r.body;
    } catch {
      return null;
    }

    if (json?.status === 'success' && typeof json.dl === 'string' && json.dl.startsWith('http')) {
      return json.dl;
    }
    return null;
  }

  // ── TOBX CDN (poll) ─────────────────────────────────────────────────
  async _tobx(origin, longToken, jar, referer) {
    const maxPolls = 24; // ~2 min at 5s — big files can take longer; bump if needed
    let softFails = 0;

    for (let i = 0; i < maxPolls; i++) {
      const r = await rawPost(`${origin}/dl/tobx_request.php`, {
        t: String(longToken),
      }, {
        jar,
        referer: referer || `${origin}/dl/tobx.php?t=${longToken}`,
        headers: {
          Accept: 'application/json, text/plain, */*',
          Origin: origin,
          'X-Requested-With': 'XMLHttpRequest',
        },
        timeout: 30000,
      });

      let json;
      try {
        json = typeof r.body === 'string' ? JSON.parse(r.body) : r.body;
      } catch {
        softFails++;
        if (softFails > 5) return null;
        await sleep(5000);
        continue;
      }

      if (json?.status === 'success' && typeof json.url === 'string' && json.url.startsWith('http')) {
        return json.url;
      }

      if (json?.status === 'processing') {
        softFails = 0;
        const wait = 5000;
        console.log(`[drivenext] tobx processing ${json.progress || '?'}% — poll ${i + 1}`);
        await sleep(wait);
        continue;
      }

      if (json?.status === 'retry') {
        softFails++;
        if (softFails > 8) return null;
        const sec = Math.max(5, Math.min(60, Number(json.wait) || 10));
        await sleep(sec * 1000);
        continue;
      }

      // hard fail
      console.warn('[drivenext] tobx status:', json?.status, json?.msg);
      return null;
    }

    return null;
  }

  // ── Video Player ────────────────────────────────────────────────────
  async _player(origin, linkId, jar, referer) {
    const r = await rawPost(`${origin}/dl/player_go.php`, {
      x: String(linkId),
    }, {
      jar,
      referer: referer || `${origin}/link/${linkId}`,
      headers: {
        Accept: 'application/json, text/plain, */*',
        Origin: origin,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      timeout: 20000,
    });

    let json;
    try {
      json = typeof r.body === 'string' ? JSON.parse(r.body) : r.body;
    } catch {
      return null;
    }

    if (!json?.success || !json?.url || !/^https:\/\//i.test(json.url)) return null;

    const watchUrl = json.url;
    let streamUrl = null;

    // watch.php?t=JWT — payload { u: fileUrl, e: expiry }
    try {
      const t = new URL(watchUrl).searchParams.get('t');
      if (t) {
        const payload = t.split('.')[0];
        const b64 = payload.replace(/-/g, '+').replace(/_/g, '/');
        const pad = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
        const obj = JSON.parse(Buffer.from(pad, 'base64').toString('utf8'));
        if (obj?.u && String(obj.u).startsWith('http')) streamUrl = obj.u;
      }
    } catch (_) {}

    return { watchUrl, streamUrl };
  }

  // ── TGDL — Location header only ────────────────────────────────────
  async _tgLocation(origin, linkId, jar, referer) {
    const r = await rawGet(`${origin}/link/${linkId}`, {
      jar,
      referer: referer || `${origin}/`,
      followRedirects: false,
      headers: { Accept: 'text/html,*/*' },
      timeout: 15000,
    });

    const loc = r.location || r.headers?.location || r.headers?.Location || null;
    if (loc && (/t\.me\//i.test(loc) || loc.startsWith('tg://'))) {
      return loc.startsWith('http') ? loc : `https://t.me/${loc.replace(/^tg:\/\/resolve\?domain=/, '').replace('&start=', '?start=')}`;
    }

    // some builds return 200 with meta refresh / JS
    const body = r.body || '';
    const m =
      body.match(/https?:\/\/t\.me\/[^\s"'<>]+/i) ||
      body.match(/tg:\/\/resolve\?[^\s"'<>]+/i);
    if (m) {
      let u = m[0];
      if (u.startsWith('tg://')) {
        // tg://resolve?domain=bot&start=CODE → https://t.me/bot?start=CODE
        const domain = u.match(/domain=([^&]+)/)?.[1];
        const start = u.match(/start=([^&]+)/)?.[1];
        if (domain) u = `https://t.me/${domain}${start ? `?start=${start}` : ''}`;
      }
      return u;
    }

    return null;
  }
}

// ── helpers ───────────────────────────────────────────────────────────────

function _parseMeta(html, fallbackId) {
  const meta = { filename: fallbackId };

  const h2 = html.match(/<h2[^>]*class=["'][^"']*dl-file-name[^"']*["'][^>]*>([^<]{3,300})<\/h2>/i)
          || html.match(/<h2[^>]*>([^<]{5,300})<\/h2>/i);
  if (h2) meta.filename = h2[1].trim();

  const title = html.match(/<title[^>]*>\s*DriveNext\s*[-–]\s*([^<]{3,250})<\/title>/i);
  if (title && (!meta.filename || meta.filename === fallbackId)) {
    meta.filename = title[1].trim();
  }

  const size = html.match(/File Size<\/strong>\s*<span>([^<]+)<\/span>/i);
  if (size) meta.size = size[1].trim();

  const type = html.match(/File Type<\/strong>\s*<span>([^<]+)<\/span>/i);
  if (type) meta.mime = type[1].trim();

  return meta;
}

function _parseProviders(html, origin) {
  const list = [];
  const seen = new Set();

  const aRe = /<a\b([^>]*class=["'][^"']*\bdl-provider-btn\b[^"']*["'][^>]*)>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = aRe.exec(html)) !== null) {
    const attrs = m[1];
    const inner = m[2];

    const hrefM = attrs.match(/\bhref=["']([^"']*)["']/i);
    let href = hrefM ? hrefM[1].replace(/&amp;/g, '&').trim() : '';

    const provM = attrs.match(/\bdata-provider=["']([^"']+)["']/i);
    const provider = (provM ? provM[1] : '').toUpperCase();
    const instant = /\bdata-instant=["']1["']/i.test(attrs);

    const nameM = inner.match(/class=["'][^"']*dl-provider-name[^"']*["'][^>]*>([^<]+)/i);
    const label = (nameM ? nameM[1] : provider || 'Download').replace(/\s+/g, ' ').trim();

    if (!href && !instant) continue;
    if (href === '#' && !instant) continue;

    const key = `${provider}|${href}`;
    if (seen.has(key)) continue;
    seen.add(key);

    let server = 'direct';
    if (provider.includes('R2') || /r2\.dev|r2\.cloudflare/i.test(href)) server = 'r2';
    else if (provider.includes('INSTANT') || instant) server = 'instantdl';
    else if (provider.includes('TRANSFER')) server = 'transferit';
    else if (provider.includes('ZIP') || provider.includes('TOBX') || /tobx\.php/i.test(href)) server = 'tobx';
    else if (provider.includes('PLAYER')) server = 'player';
    else if (provider.includes('TG')) server = 'tgcloud';

    list.push({ label, url: href || '#', server, instant, provider });
  }

  return list;
}

function _tokenFromUrl(u) {
  try {
    return new URL(u).pathname.match(/\/dl\/([a-zA-Z0-9_-]+)/)?.[1] || null;
  } catch {
    return null;
  }
}

function _tokenFromHtml(html) {
  return html.match(/TOKEN\s*=\s*["']([a-zA-Z0-9_-]+)["']/)?.[1] || null;
}

function _linkIdFromHref(href) {
  if (!href) return null;
  const m = String(href).match(/\/link\/([a-zA-Z0-9_-]+)/i);
  return m ? m[1] : null;
}

function _guessServer(url, fallback) {
  const u = (url || '').toLowerCase();
  if (u.includes('r2.dev') || u.includes('r2.cloudflare')) return 'r2';
  if (u.includes('workers.dev')) return 'workers';
  if (u.includes('transfer.it')) return 'transferit';
  if (u.includes('tobx') || u.includes('admin3')) return 'tobx';
  if (u.includes('play.drivenext') || u.includes('watch.php')) return 'player';
  if (u.includes('t.me/') || u.includes('tg://')) return 'tgcloud';
  if (fallback) return fallback;
  return 'direct';
}

function _priority(server) {
  const p = {
    r2: 0,
    workers: 1,
    instantdl: 2,
    tobx: 3,
    transferit: 4,
    player: 5,
    tgcloud: 6,
    direct: 10,
  };
  return p[server] ?? 20;
}

module.exports = new DriveNext();
