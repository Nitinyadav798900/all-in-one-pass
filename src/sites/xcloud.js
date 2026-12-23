'use strict';

const BaseSite = require('../site-base');
const { rawGet, sleep, CookieJar } = require('../http');

const MIRROR_HOSTS = [
  'xcloud1.space',
  'xcloud1.sbs',
  'xcloud1.asia',
  'new13.xcloud.asia',
  'xcloud.space',
  'xcloud.sbs',
  'xcloud.asia',
  'zcloud.lat',
];

class XCloud extends BaseSite {
  constructor() {
    super();
    this.name    = 'XCloud';
    this.id      = 'xcloud';
    this.version = '1.2.0';
    this.domains = [
      'xcloud1.space', 'xcloud1.sbs', 'xcloud1.asia', 'zcloud.lat',
      'xcloud.space', 'xcloud.sbs', 'xcloud.asia',
      'new13.xcloud.asia', 'xcloud.ink', 'xcloud.vip',
      'xcloud.my', 'xcloud.lol', 'xcloud.club',
    ];
  }

  extract(url) {
    const u = new URL(url);
    const parts = u.pathname.replace(/^\/|\/$/g, '').split('/');
    let id = parts[0];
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
      valid: /Generate Direct Download|Download Link Generated|xCloud|\/redirect\/|token=/i.test(html || ''),
      reason: 'Missing XCloud structure',
    };
  }

  async bypass(url) {
    const { id, host, token: existingToken } = this.extract(url);
    const jar = new CookieJar();

    // ── Stage 1: share page (multi-host, 403-safe) ────────────────────
    const { html: html1, url: url1, host: liveHost } = await _fetchSharePage(
      id, host, existingToken, jar
    );

    try {
      await rawGet(`https://${liveHost}/cgi/${id}`, {
        jar,
        referer: url1,
        headers: _browserHeaders(url1),
        timeout: 8000,
      });
    } catch (_) {}

    const meta = _parseMeta(html1, id);

    // ── Stage 2: token page ───────────────────────────────────────────
    let finalHtml = html1;
    let finalPage = url1;

    const alreadyFinal =
      /Download Link Generated/i.test(html1) && /\/redirect\//i.test(html1);

    if (!alreadyFinal) {
      let tokenUrl = existingToken
        ? `https://${liveHost}/${id}?token=${existingToken}`
        : _extractTokenUrl(html1, url1, id);

      if (!tokenUrl) {
        console.warn('[xcloud] token not in primary HTML — probing mirrors…');
        tokenUrl = await _probeTokenOnMirrors(id, jar, url1);
      }

      // bare token fallback
      if (!tokenUrl) {
        const tm = html1.match(/[?&]token=([A-Za-z0-9_-]{30,})/i);
        if (tm) tokenUrl = `https://xcloud1.sbs/${id}?token=${tm[1]}`;
      }

      if (!tokenUrl) {
        const early = _parseRedirectButtons(html1, url1);
        if (early.length) {
          finalHtml = html1;
          finalPage = url1;
        } else {
          console.error('[xcloud] html len', html1.length, 'snippet', html1.slice(0, 600));
          throw new Error('XCloud: generate token URL not found');
        }
      }

      if (tokenUrl) {
        console.log('[xcloud] token URL:', tokenUrl.slice(0, 100));
        await sleep(600);

        const r2 = await _getWithRetry(tokenUrl, {
          jar,
          referer: url1,
          headers: _browserHeaders(url1),
          timeout: 25000,
        }, id);

        if (!r2 || r2.status >= 400) {
          throw new Error(`XCloud: HTTP ${r2?.status || 'fail'} on token page`);
        }

        finalHtml = r2.body || '';
        finalPage = r2.finalUrl || tokenUrl;

        if (!/\/redirect\//i.test(finalHtml)) {
          const alt = await _tryTokenMirrors(id, tokenUrl, jar, url1);
          if (alt) {
            finalHtml = alt.html;
            finalPage = alt.url;
          }
        }
      }
    }

    // ── Stage 3: parse + resolve /redirect/ ────────────────────────────
    const pending = _parseRedirectButtons(finalHtml, finalPage);
    if (pending.length === 0) {
      console.error('[xcloud] final snippet:', finalHtml.slice(0, 600));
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

        servers.push({
          label: p.label,
          url: direct,
          server: _guessServer(direct, p.label),
          bypassed: true,
        });

        if (/gofile\.io\/d\//i.test(direct)) {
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
                    servers.push({
                      ...s,
                      via: 'xcloud→' + plugin.id,
                      source_label: p.label,
                    });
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
      await sleep(200);
    }

    if (servers.length === 0) {
      throw new Error('XCloud: no download endpoints resolved');
    }

    servers.sort((a, b) => _priority(a.server) - _priority(b.server));
    return this._result(id, meta, servers, {
      final_page: finalPage,
      host: liveHost,
    });
  }
}

// ── HTTP helpers ──────────────────────────────────────────────────────────

function _browserHeaders(referer) {
  return {
    Accept:
      'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9',
    'Cache-Control': 'no-cache',
    Pragma: 'no-cache',
    'Upgrade-Insecure-Requests': '1',
    'Sec-Fetch-Dest': 'document',
    'Sec-Fetch-Mode': 'navigate',
    'Sec-Fetch-Site': referer ? 'cross-site' : 'none',
    'Sec-Fetch-User': '?1',
  };
}

function _isBlocked(status, body) {
  if (status === 403 || status === 503 || status === 429) return true;
  const b = (body || '').slice(0, 2000).toLowerCase();
  return (
    b.includes('just a moment') ||
    b.includes('cf-browser-verification') ||
    b.includes('attention required') ||
    (b.includes('cloudflare') && b.includes('challenge'))
  );
}

async function _fetchSharePage(id, preferredHost, existingToken, jar) {
  const hosts = [preferredHost, ...MIRROR_HOSTS]
    .filter(Boolean)
    .filter((h, i, a) => a.indexOf(h) === i);

  const errors = [];

  for (const h of hosts) {
    const url = existingToken
      ? `https://${h}/${id}?token=${existingToken}`
      : `https://${h}/${id}`;

    try {
      const r = await rawGet(url, {
        jar,
        referer: 'https://www.google.com/',
        headers: _browserHeaders(null),
        timeout: 18000,
      });

      const body = r.body || '';
      if (_isBlocked(r.status, body)) {
        errors.push(`${h}: HTTP ${r.status} blocked`);
        console.warn(`[xcloud] blocked on ${h} (${r.status})`);
        continue;
      }
      if (r.status >= 400) {
        errors.push(`${h}: HTTP ${r.status}`);
        continue;
      }
      if (body.length < 800) {
        errors.push(`${h}: short body`);
        continue;
      }
      if (!/card-header|Generate Direct|Download Link Generated|File Size|xCloud|token=/i.test(body)) {
        errors.push(`${h}: not xcloud page`);
        continue;
      }

      console.log(`[xcloud] share OK via ${h}`);
      return {
        html: body,
        url: r.finalUrl || url,
        host: new URL(r.finalUrl || url).hostname,
      };
    } catch (e) {
      errors.push(`${h}: ${e.message}`);
      console.warn(`[xcloud] ${h} error:`, e.message);
    }
  }

  throw new Error(
    `XCloud: HTTP 403 (all mirrors blocked): ${errors.slice(0, 4).join('; ')}`
  );
}

async function _getWithRetry(url, opts, id) {
  try {
    const r = await rawGet(url, opts);
    if (!_isBlocked(r.status, r.body) && r.status < 400) return r;
  } catch (e) {
    console.warn('[xcloud] get retry primary:', e.message);
  }

  let pathname = '';
  let search = '';
  try {
    const u = new URL(url);
    pathname = u.pathname;
    search = u.search;
  } catch (_) {
    return null;
  }

  for (const h of MIRROR_HOSTS) {
    const rebuilt = `https://${h}${pathname}${search}`;
    try {
      const r = await rawGet(rebuilt, {
        ...opts,
        referer: `https://${h}/`,
      });
      if (
        !_isBlocked(r.status, r.body) &&
        r.status < 400 &&
        (r.body || '').length > 500
      ) {
        console.log(`[xcloud] retry OK via ${h}`);
        return r;
      }
    } catch (_) {}
  }
  return null;
}

async function _probeTokenOnMirrors(id, jar, referer) {
  for (const h of MIRROR_HOSTS) {
    try {
      const r = await rawGet(`https://${h}/${id}`, {
        jar,
        referer,
        headers: _browserHeaders(referer),
        timeout: 15000,
      });
      if (_isBlocked(r.status, r.body)) continue;

      const t = _extractTokenUrl(
        r.body || '',
        r.finalUrl || `https://${h}/${id}`,
        id
      );
      if (t) return t;

      const tm = (r.body || '').match(/[?&]token=([A-Za-z0-9_-]{30,})/i);
      if (tm) return `https://xcloud1.sbs/${id}?token=${tm[1]}`;
    } catch (_) {}
  }
  return null;
}

async function _tryTokenMirrors(id, tokenUrl, jar, referer) {
  let search = '';
  try {
    search = new URL(tokenUrl).search;
  } catch (_) {
    return null;
  }

  for (const h of MIRROR_HOSTS) {
    const u = `https://${h}/${id}${search}`;
    try {
      const r = await rawGet(u, {
        jar,
        referer,
        headers: _browserHeaders(referer),
        timeout: 20000,
      });
      if (_isBlocked(r.status, r.body)) continue;
      if (/\/redirect\//i.test(r.body || '')) {
        return { html: r.body, url: r.finalUrl || u };
      }
    } catch (_) {}
  }
  return null;
}

async function _resolveRedirect(url, referer, jar) {
  const r = await rawGet(url, {
    jar,
    referer: referer || 'https://xcloud1.sbs/',
    headers: {
      ..._browserHeaders(referer),
      Accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
    },
    timeout: 15000,
    followRedirects: false,
  });

  let loc = r.location || r.headers?.location || r.headers?.Location || null;
  if (!loc) {
    const body = r.body || '';
    const mm =
      body.match(/location\.href\s*=\s*["']([^"']+)["']/i) ||
      body.match(/content=["']\d+;\s*url=([^"']+)["']/i);
    if (mm) loc = mm[1];
  }
  if (!loc) throw new Error(`no Location (HTTP ${r.status})`);
  if (!/^https?:\/\//i.test(loc)) {
    try {
      loc = new URL(loc, url).href;
    } catch (_) {}
  }
  return _cleanUrl(loc);
}

// ── parse helpers ─────────────────────────────────────────────────────────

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
  const size =
    html.match(/id=["']size["'][^>]*>\s*([^<]+)/i) ||
    html.match(/File Size\s*<i[^>]*>\s*([^<]+)/i);
  if (size) meta.size = size[1].trim();
  return meta;
}

function _extractTokenUrl(html, pageUrl, id) {
  if (!html) return null;

  // 1) absolute href
  let m = html.match(
    /href\s*=\s*["'](https?:\/\/[^"'\s>]+\?token=[A-Za-z0-9_-]+)["']/i
  );
  if (m) return m[1].trim();

  // 2) href may span / have long token
  m = html.match(
    /href\s*=\s*["'](https?:\/\/[^"']+\?token=[A-Za-z0-9_-]+)["']/i
  );
  if (m) return m[1].trim();

  // 3) relative
  m = html.match(/href\s*=\s*["']([^"']*\?token=[A-Za-z0-9_-]+)["']/i);
  if (m) {
    try {
      return new URL(m[1], pageUrl).href;
    } catch (_) {}
  }

  // 4) bare token → build URL (prefer .sbs)
  m = html.match(/[?&]token=([A-Za-z0-9_-]{30,})/i);
  if (m) {
    const token = m[1];
    try {
      const u = new URL(pageUrl);
      const host = /sbs/i.test(u.hostname) ? u.hostname : 'xcloud1.sbs';
      return `https://${host}/${id}?token=${token}`;
    } catch (_) {
      return `https://xcloud1.sbs/${id}?token=${token}`;
    }
  }

  // 5) near "Generate Direct"
  m =
    html.match(
      /Generate Direct[\s\S]{0,500}?href\s*=\s*["']([^"']+)["']/i
    ) ||
    html.match(
      /href\s*=\s*["']([^"']+)["'][\s\S]{0,500}?Generate Direct/i
    );
  if (m && /token=/i.test(m[1])) {
    try {
      return new URL(m[1], pageUrl).href;
    } catch (_) {
      return m[1];
    }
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
      try {
        href = new URL(href, pageUrl).href;
      } catch (_) {
        continue;
      }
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

function _guessServer(url, label = '') {
  const u = (url || '').toLowerCase();
  const l = (label || '').toLowerCase();
  if (u.includes('gofile.io') || l.includes('gofile')) return 'gofile';
  if (u.includes('odin') || l.includes('odin')) return 'odin';
  if (u.includes('t.me') || l.includes('telegram')) return 'telegram';
  if (u.includes('saveforest') || l.includes('10gb') || l.includes('zip'))
    return '10gbps';
  if (u.includes('pixeldrain')) return 'pixeldrain';
  if (u.includes('r2.cloudflare')) return 'r2';
  return 'direct';
}

function _priority(server) {
  return (
    {
      gofile: 0,
      odin: 1,
      r2: 2,
      '10gbps': 3,
      pixeldrain: 5,
      telegram: 8,
      redirect: 15,
      direct: 10,
    }[server] ?? 20
  );
}

module.exports = new XCloud();
