'use strict';

/**
 * DriveNext plugin
 * Permanent:  https://dl1.drivenext.cfd/dl/{shortToken}
 * Generate:   POST /dl/generate_link.php?token={shortToken}
 *             → { success, url: https://dl1.drivenext.cfd/dl/{longToken}, expires_at }
 * Temp page:  provider buttons (R2 direct, InstantDLv3 POST, transfer.it, tobx, player, tg)
 * Instant:    POST /dl/instantdlv3_request.php  body: t={longToken}
 *             → { status: "success", dl: "https://..." }
 */

const BaseSite = require('../site-base');
const { rawGet, rawPost, sleep, CookieJar } = require('../http');

class DriveNext extends BaseSite {
  constructor() {
    super();
    this.name    = 'DriveNext';
    this.id      = 'drivenext';
    this.version = '1.0.0';
    this.domains = [
      'dl1.drivenext.cfd',
      'dl.drivenext.cfd',
      'drivenext.cfd',
      'www.drivenext.cfd',
    ];
  }

  extract(url) {
    const u = new URL(url);
    // /dl/{token}  — short permanent or long temp
    const m = u.pathname.match(/\/dl\/([a-zA-Z0-9_-]+)/i);
    if (!m) throw new Error('DriveNext: cannot extract token from URL');
    return { token: m[1], host: u.hostname, origin: `https://${u.hostname}` };
  }

  validate(html) {
    return {
      valid: /dl-file-name|generate_link|dl-provider|Generate Link|dl-gen/i.test(html || ''),
      reason: 'Missing DriveNext page structure',
    };
  }

  async bypass(url) {
    const { token, host, origin } = this.extract(url);
    const jar = new CookieJar();

    // ── Stage 1: load permanent (or already-temp) page ────────────────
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
    const meta = _parseMeta(html, token);

    // Already on a temp page that still has providers?
    let providers = _parseProviders(html, origin);
    let longToken = null;
    let tempUrl   = page.finalUrl || url;

    // Detect permanent page (has generateLink / short token flow)
    const isPermanent = /generate_link\.php|generateLink\s*\(|id=["']genBtn["']/i.test(html)
      || /This download link has expired/i.test(html) === false && providers.length === 0;

    if (providers.length === 0 || /generate_link\.php/i.test(html)) {
      // ── Stage 2: POST generate_link.php ─────────────────────────────
      const gen = await this._generate(origin, token, jar, tempUrl);
      longToken = _tokenFromUrl(gen.url) || gen.url.split('/').pop();
      tempUrl   = gen.url;

      const tempPage = await rawGet(tempUrl, {
        jar,
        referer: url,
        headers: {
          Accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
        },
        timeout: 20000,
      });

      if (tempPage.status >= 400) {
        throw new Error(`DriveNext: temp page HTTP ${tempPage.status}`);
      }

      html = tempPage.body || '';
      if (/This download link has expired/i.test(html)) {
        throw new Error('DriveNext: generated link expired immediately — retry');
      }

      providers = _parseProviders(html, origin);
      // refresh meta if temp page has better title
      const meta2 = _parseMeta(html, token);
      if (meta2.filename && meta2.filename !== token) Object.assign(meta, meta2);
    } else {
      longToken = _tokenFromHtml(html) || token;
    }

    if (providers.length === 0) {
      console.error('[drivenext] html snippet:', html.slice(0, 2000));
      throw new Error('DriveNext: no provider buttons found on temp page');
    }

    console.log(`[drivenext] providers: ${providers.length}`);
    providers.forEach((p) => console.log(`  → [${p.server}] ${p.url.slice(0, 90)}`));

    // ── Stage 3: resolve InstantDLv3 + absolutize relative ────────────
    const servers = [];
    const seen = new Set();

    for (const p of providers) {
      let finalUrl = p.url;

      if (p.server === 'instantdl' || p.instant) {
        try {
          const inst = await this._instant(origin, longToken || token, jar, tempUrl);
          if (inst) finalUrl = inst;
        } catch (e) {
          console.warn('[drivenext] instantdl failed:', e.message);
          // keep # or skip
          if (!finalUrl || finalUrl === '#' || finalUrl.endsWith('#')) continue;
        }
      }

      // relative → absolute
      if (finalUrl.startsWith('/')) {
        finalUrl = origin + finalUrl;
      }

      if (!finalUrl.startsWith('http') || seen.has(finalUrl)) continue;
      seen.add(finalUrl);

      servers.push({
        label : p.label,
        url   : finalUrl,
        server: _guessServer(finalUrl, p.server),
        via   : p.instant ? 'drivenext-instantdl' : 'drivenext',
      });
    }

    if (servers.length === 0) {
      throw new Error('DriveNext: no usable download URLs after resolve');
    }

    servers.sort((a, b) => _priority(a.server) - _priority(b.server));

    return this._result(token, meta, servers, {
      temp_url   : tempUrl,
      long_token : longToken,
      expires_note: 'temp links ~30 min; R2 direct is stable while object exists',
    });
  }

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
      throw new Error(`DriveNext: generate_link failed — ${json?.error || r.body?.slice?.(0, 120) || 'unknown'}`);
    }

    return json;
  }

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

  const size = html.match(/File Size<\/strong>\s*<span>([^<]+)<\/span>/i)
            || html.match(/(\d+(?:\.\d+)?\s*(?:KB|MB|GB|TB))/i);
  if (size) meta.size = size[1].trim();

  const type = html.match(/File Type<\/strong>\s*<span>([^<]+)<\/span>/i);
  if (type) meta.mime = type[1].trim();

  return meta;
}

function _parseProviders(html, origin) {
  const list = [];
  const seen = new Set();

  // <a class="... dl-provider-btn ..." href="..." data-provider="R2" data-instant="1">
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

    list.push({
      label: label || provider || server,
      url: href || '#',
      server,
      instant,
      provider,
    });
  }

  // fallback: bare r2 / transfer links if button parse missed
  if (list.length === 0) {
    const bare = [
      [/href=["'](https?:\/\/[^"']*r2\.dev[^"']+)["']/gi, 'r2', 'R2 Fast DL'],
      [/href=["'](https?:\/\/transfer\.it\/[^"']+)["']/gi, 'transferit', 'TR Server'],
      [/href=["'](\/dl\/tobx\.php\?[^"']+)["']/gi, 'tobx', 'TOBX CDN'],
      [/href=["'](\/link\/[a-zA-Z0-9]+)["']/gi, 'player', 'Link'],
    ];
    for (const [re, server, label] of bare) {
      re.lastIndex = 0;
      let bm;
      while ((bm = re.exec(html)) !== null) {
        let u = bm[1].replace(/&amp;/g, '&');
        if (u.startsWith('/')) u = origin + u;
        if (seen.has(u)) continue;
        seen.add(u);
        list.push({ label, url: u, server, instant: false, provider: server.toUpperCase() });
      }
    }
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
  const m = html.match(/TOKEN\s*=\s*["']([a-zA-Z0-9_-]+)["']/);
  return m ? m[1] : null;
}

function _guessServer(url, fallback) {
  const u = (url || '').toLowerCase();
  if (u.includes('r2.dev') || u.includes('r2.cloudflare') || u.includes('x-amz-signature')) return 'r2';
  if (u.includes('workers.dev')) return 'workers';
  if (u.includes('transfer.it')) return 'transferit';
  if (u.includes('tobx.php')) return 'tobx';
  if (u.includes('/link/')) return fallback === 'tgcloud' ? 'tgcloud' : 'player';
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
    tgcloud: 5,
    player: 6,
    direct: 10,
  };
  return p[server] ?? 20;
}

module.exports = new DriveNext();
