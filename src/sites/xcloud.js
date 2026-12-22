'use strict';

const BaseSite = require('../site-base');
const { rawGet, sleep, CookieJar } = require('../http');

class XCloud extends BaseSite {
  constructor() {
    super();
    this.name    = 'XCloud';
    this.id      = 'xcloud';
    this.version = '1.0.0';
    this.domains = [
      'xcloud1.space', 'xcloud1.sbs', 'xcloud1.asia',
      'xcloud.space', 'xcloud.sbs', 'xcloud.asia',
      'new13.xcloud.asia', 'xcloud.ink', 'xcloud.vip',
      'xcloud.my', 'xcloud.lol', 'xcloud.club',
    ];
  }

  extract(url) {
    const u = new URL(url);
    // /25b13a1f5611c62  or  /25b13a1f5611c62?token=...
    const parts = u.pathname.replace(/^\/|\/$/g, '').split('/');
    let id = parts[0];
    // stream_ID style
    if (/^stream_/i.test(id)) id = id.replace(/^stream_/i, '');
    if (!id || id.length < 6) throw new Error('XCloud: cannot extract file ID');
    return {
      id,
      host: u.hostname,
      token: u.searchParams.get('token') || null,
    };
  }

  validate(html) {
    return {
      valid: /Generate Direct Download|Download Link Generated|xCloud|\/redirect\//i.test(html || ''),
      reason: 'Missing XCloud structure',
    };
  }

  async bypass(url) {
    const { id, host, token: existingToken } = this.extract(url);
    const jar = new CookieJar();

    // ── Stage 1: share page ───────────────────────────────────────────
    let html1;
    let url1;
    const startUrl = existingToken
      ? `https://${host}/${id}?token=${existingToken}`
      : `https://${host}/${id}`;

    const r1 = await rawGet(startUrl, {
      jar,
      referer: 'https://www.google.com/',
      headers: { Accept: 'text/html,application/xhtml+xml,*/*;q=0.8' },
      timeout: 20000,
    });
    if (r1.status >= 400) throw new Error(`XCloud: HTTP ${r1.status}`);
    html1 = r1.body || '';
    url1  = r1.finalUrl || startUrl;

    // warm cgi (session cookie)
    try {
      await rawGet(`https://${new URL(url1).hostname}/cgi/${id}`, {
        jar,
        referer: url1,
        timeout: 10000,
      });
    } catch (_) {}

    const meta = _parseMeta(html1, id);

    // ── Stage 2: token page ───────────────────────────────────────────
    let finalHtml = html1;
    let finalPage = url1;

    if (/Download Link Generated/i.test(html1) && /\/redirect\//i.test(html1)) {
      // already on result page
    } else {
      const tokenUrl = existingToken
        ? startUrl
        : _extractTokenUrl(html1, url1, id);

      if (!tokenUrl) throw new Error('XCloud: generate token URL not found');

      await sleep(800);

      const r2 = await rawGet(tokenUrl, {
        jar,
        referer: url1,
        headers: { Accept: 'text/html,*/*' },
        timeout: 25000,
      });
      if (r2.status >= 400) {
        throw new Error(`XCloud: HTTP ${r2.status} on token page`);
      }
      finalHtml = r2.body || '';
      finalPage = r2.finalUrl || tokenUrl;
    }

    // ── Stage 3: parse + resolve /redirect/ ────────────────────────────
    const pending = _parseRedirectButtons(finalHtml, finalPage);
    if (pending.length === 0) {
      console.error('[xcloud] snippet:', finalHtml.slice(0, 800));
      throw new Error('XCloud: no download buttons found');
    }

    console.log(`[xcloud] resolving ${pending.length} redirects…`);
    const servers = [];
    const seen = new Set();

    for (const p of pending) {
      try {
        const direct = await _resolveRedirect(p.url, finalPage, jar);
        if (!direct || seen.has(direct)) continue;
        seen.add(direct);

        const server = _guessServer(direct, p.label);
        servers.push({
          label: p.label,
          url: direct,
          server,
          bypassed: true,
        });

        // GoFile page → keep as-is (or chain if gofile plugin exists)
        if (/gofile\.io\/d\//i.test(direct)) {
          // optional chain
          try {
            const registry = require('../registry');
            const orchestrator = require('../orchestrator');
            const plugin = registry.match(direct);
            if (plugin && plugin.id !== 'xcloud') {
              const res = await orchestrator.bypass(direct, { skipCache: true });
              if (res?.servers?.length) {
                for (const s of res.servers) {
                  if (s.url && !seen.has(s.url)) {
                    seen.add(s.url);
                    servers.push({ ...s, via: 'xcloud→' + plugin.id, source_label: p.label });
                  }
                }
              }
            }
          } catch (e) {
            console.warn('[xcloud] gofile chain:', e.message);
          }
        }
      } catch (e) {
        console.warn(`[xcloud] resolve failed [${p.label}]:`, e.message);
        // still emit intermediate redirect URL as fallback
        if (!seen.has(p.url)) {
          seen.add(p.url);
          servers.push({
            label: p.label + ' (redirect)',
            url: p.url,
            server: 'redirect',
            bypassed: false,
          });
        }
      }
      await sleep(250);
    }

    if (servers.length === 0) {
      throw new Error('XCloud: no download endpoints resolved');
    }

    servers.sort((a, b) => _priority(a.server) - _priority(b.server));
    return this._result(id, meta, servers, { final_page: finalPage });
  }
}

// ── helpers ───────────────────────────────────────────────────────────────

function _cleanUrl(u) {
  if (typeof u !== 'string') return '';
  return u.replace(/&amp;/g, '&').replace(/\\u0026/gi, '&').trim();
}

function _parseMeta(html, fallbackId) {
  const meta = { filename: fallbackId };
  const title = html.match(/<title[^>]*>([^<]{5,250})<\/title>/i);
  if (title) meta.filename = title[1].replace(/\s+/g, ' ').trim();

  const hdr = html.match(/card-header[^>]*>\s*([^<\n]{5,250})/i);
  if (hdr) meta.filename = hdr[1].trim();

  const size = html.match(/id=["']size["'][^>]*>\s*([^<]+)/i)
            || html.match(/File Size\s*<i[^>]*>\s*([^<]+)/i);
  if (size) meta.size = size[1].trim();

  const type = html.match(/File Type\s*<i[^>]*>\s*([^<]+)/i);
  if (type) meta.type = type[1].trim();

  const date = html.match(/id=["']date["'][^>]*>\s*([^<]+)/i)
            || html.match(/Share Date\s*<i[^>]*>\s*([^<]+)/i);
  if (date) meta.date = date[1].trim();

  return meta;
}

/** Generate Direct Download Link → https://host/id?token=... */
function _extractTokenUrl(html, pageUrl, id) {
  // absolute
  let m = html.match(/href=["'](https?:\/\/[^"']+\?token=[^"']+)["']/i);
  if (m) return _cleanUrl(m[1]);

  // relative ?token=
  m = html.match(/href=["']([^"']*\?token=[^"']+)["']/i);
  if (m) {
    try { return new URL(m[1], pageUrl).href; } catch (_) {}
  }

  // Generate button near token
  m = html.match(/Generate Direct Download[^>]{0,200}href=["']([^"']+)["']/i)
   || html.match(/href=["']([^"']+)["'][^>]{0,200}Generate Direct Download/i);
  if (m) {
    try {
      const u = new URL(m[1], pageUrl).href;
      if (/token=/i.test(u)) return u;
    } catch (_) {}
  }

  return null;
}

function _parseRedirectButtons(html, pageUrl) {
  const out = [];
  const seen = new Set();
  const aRe = /<a\s[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = aRe.exec(html)) !== null) {
    let href = _cleanUrl(m[1]);
    const text = m[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

    if (!/\/redirect\//i.test(href)) continue;
    if (!/^https?:\/\//i.test(href)) {
      try { href = new URL(href, pageUrl).href; } catch (_) { continue; }
    }
    if (seen.has(href)) continue;
    seen.add(href);

    let label = 'Direct';
    const lm = text.match(/Download\s*\[([^\]]+)\]/i);
    if (lm) label = lm[1].trim();
    else if (/Telegram/i.test(text)) label = 'Telegram';
    else if (/GoFile/i.test(text)) label = 'GoFile';
    else if (/Odin/i.test(text)) label = 'Odin';
    else if (/10\s*GB|ZIP/i.test(text)) label = '10GBPS - ZIP';

    out.push({ label, url: href });
  }
  return out;
}

/** GET /redirect/... with followRedirects:false → Location header */
async function _resolveRedirect(url, referer, jar) {
  // Prefer GET — HEAD often returns CF 403 on this site
  const r = await rawGet(url, {
    jar,
    referer: referer || 'https://xcloud1.sbs/',
    headers: {
      Accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
      'Upgrade-Insecure-Requests': '1',
    },
    timeout: 15000,
    followRedirects: false,
  });

  let loc = r.location || r.headers?.location || r.headers?.Location || null;
  if (!loc && r.status >= 300 && r.status < 400) {
    // body sometimes empty; already checked headers
  }
  if (!loc) {
    // some responses embed meta refresh / js
    const body = r.body || '';
    const mm = body.match(/location\.href\s*=\s*["']([^"']+)["']/i)
            || body.match(/content=["']\d+;\s*url=([^"']+)["']/i);
    if (mm) loc = mm[1];
  }
  if (!loc) throw new Error(`no Location (HTTP ${r.status})`);

  if (!/^https?:\/\//i.test(loc)) {
    try { loc = new URL(loc, url).href; } catch (_) {}
  }
  return _cleanUrl(loc);
}

function _guessServer(url, label = '') {
  const u = (url || '').toLowerCase();
  const l = (label || '').toLowerCase();
  if (u.includes('gofile.io') || l.includes('gofile')) return 'gofile';
  if (u.includes('odin') || l.includes('odin')) return 'odin';
  if (u.includes('t.me') || l.includes('telegram')) return 'telegram';
  if (u.includes('saveforest') || l.includes('10gb') || l.includes('zip')) return '10gbps';
  if (u.includes('pixeldrain')) return 'pixeldrain';
  if (u.includes('r2.cloudflare')) return 'r2';
  if (u.includes('workers.dev')) return 'workers';
  return 'direct';
}

function _priority(server) {
  return {
    gofile: 0,
    odin: 1,
    r2: 2,
    '10gbps': 3,
    workers: 4,
    pixeldrain: 5,
    telegram: 8,
    redirect: 15,
    direct: 10,
  }[server] ?? 20;
}

module.exports = new XCloud();
