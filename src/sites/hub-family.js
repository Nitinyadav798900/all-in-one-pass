// lang: Node (CommonJS)
// file: sites/hub-family.js
// target: filesdl.live / mkvcloud.net / mkvcdn.com / hubcdn.io / new1.filesdl.co
// deps: ../site-base, ../http (rawGet, rawPost)

const BaseSite = require('../site-base');
const { rawGet, rawPost } = require('../http');

// ── regex ──────────────────────────────────────────────────────────
const RE_LPHP   = /(?:https?:\/\/[^/\s"']+)?\/l\.php\?[^"'\s>]+/gi;
const RE_MPHP   = /(?:https?:\/\/[^/\s"']+)?\/(?:m|m2|m3|pl)\.php\?id=[A-Za-z0-9_-]+/gi;
const RE_CLOUD  = /https?:\/\/(?:mkvcdn\.com|hubcdn\.io|new1\.filesdl\.co|filesdl\.[a-z]+)\/cloud\/[A-Za-z0-9+/=_-]+/gi;
const RE_MKV_ID = /https?:\/\/mkvcloud\.net\/\?id=([A-Za-z0-9_-]+)/gi;
const RE_ID     = /[?&]id=([A-Za-z0-9_-]+)/i;
const RE_BOX    = /<div\s+class="download-box\s+(q[\w]+)"[^>]*>[\s\S]*?<h2[^>]*>([\s\S]*?)<\/h2>[\s\S]*?<div\s+class="filesize"[^>]*>([\s\S]*?)<\/div>([\s\S]*?)<\/div>\s*<\/div>/gi;
const RE_BTN    = /<a\s+[^>]*href=["']([^"']+)["'][^>]*class=["'][^"']*btn-([\w-]+)[^"']*["'][^>]*>([\s\S]*?)<\/a>/gi;
const RE_HREF   = /href=["']([^"']+)["']/gi;
const RE_TITLE  = /<title[^>]*>([\s\S]*?)<\/title>/i;
const RE_H1     = /<h1[^>]*class=["'][^"']*(?:entry-title|file-title|generated-title|mobile-file-title)[^"']*["'][^>]*>([\s\S]*?)<\/h1>/i;
const RE_SIZE   = /(?:Size|filesize)[:\s]*([0-9.]+\s*(?:GB|MB|TB))/i;

const INTERMEDIATE_HOSTS = /mkvcloud\.net|mkvcdn\.com|hubcdn\.io|filesdl\.|new1\.filesdl|gdflix|vcloud/i;
const SOURCE_HOSTS       = /filesdl\.live/i;

// ── helpers ────────────────────────────────────────────────────────
function stripTags(s) {
  return String(s || '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
}

function abs(base, href) {
  if (!href) return '';
  href = String(href).replace(/&amp;/g, '&').trim();
  if (/^https?:\/\//i.test(href)) return href;
  try {
    return new URL(href, base || 'https://filesdl.live').href;
  } catch {
    return href;
  }
}

function uniq(arr) {
  return [...new Set((arr || []).filter(Boolean))];
}

function hostOf(url) {
  try { return new URL(url).hostname.toLowerCase(); } catch { return ''; }
}

function looksIntermediate(url) {
  return INTERMEDIATE_HOSTS.test(hostOf(url));
}

function looksSource(url) {
  return SOURCE_HOSTS.test(hostOf(url));
}

function isSignedEndpoint(url) {
  return /\/(?:l|m|m2|m3|pl)\.php\?/i.test(url) || /\/cloud\/[A-Za-z0-9+/=_-]+/i.test(url);
}

function bodyOf(res) {
  if (typeof res === 'string') return res;
  if (!res) return '';
  return res.body || res.data || res.text || '';
}

function urlOf(res, fallback) {
  if (res && res.url) return res.url;
  return fallback || '';
}

function tryB64Json(blob) {
  const raw = decodeURIComponent(String(blob || ''));
  const core = raw.split(/\.[A-Za-z0-9_-]{8,}$/)[0];
  const pad = '='.repeat((4 - (core.length % 4)) % 4);
  for (const enc of ['base64url', 'base64']) {
    try {
      return JSON.parse(Buffer.from(core + pad, enc).toString('utf8'));
    } catch {}
  }
  return null;
}

function parseSigned(endpoint) {
  const out = { endpoint };
  try {
    const u = new URL(endpoint, 'https://dummy.local');
    for (const k of ['id', 'hub', 'gofile', 'dl_token', 'token', 'sig', 'file']) {
      if (u.searchParams.has(k)) out[k] = u.searchParams.get(k);
    }
    for (const [k, v] of u.searchParams.entries()) {
      if (k.endsWith('_route')) out[k] = v;
    }
    if (out.file) out.fileDecoded = tryB64Json(out.file);
  } catch {}
  return out;
}

function extractEndpoints(html, base) {
  const found = [];
  const text = String(html || '');

  for (const re of [RE_LPHP, RE_MPHP]) {
    const m = text.match(re) || [];
    for (const x of m) found.push(abs(base, x));
  }

  // relative instant links (mkvcloud cards)
  for (const r of text.matchAll(/href=["'](\/(?:l|m|m2|m3|pl)\.php\?[^"']+)["']/gi)) {
    found.push(abs(base || 'https://mkvcloud.net', r[1]));
  }

  // cloud blobs
  for (const c of text.match(RE_CLOUD) || []) found.push(c);

  return uniq(found).map((u) => u.replace(/&amp;/g, '&'));
}

function extractAnyDownloadHrefs(html, base) {
  const found = [];
  for (const r of String(html || '').matchAll(RE_HREF)) {
    const href = abs(base, r[1]);
    if (!href) continue;
    if (
      /mkvcloud\.net\/\?id=/i.test(href) ||
      /\/cloud\//i.test(href) ||
      /\/(?:l|m|m2|m3|pl)\.php\?/i.test(href) ||
      /hubcdn\.io|mkvcdn\.com|new1\.filesdl/i.test(href)
    ) {
      found.push(href.replace(/&amp;/g, '&'));
    }
  }
  return uniq(found);
}

// ── site class ─────────────────────────────────────────────────────
class HubFamilySite extends BaseSite {
  constructor(opts = {}) {
    super(opts);
    this.name = opts.name || 'hub-family';
    this.timeout = opts.timeout || 25000;
    this.ua =
      opts.ua ||
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';
  }

  headers(extra = {}) {
    const base =
      (typeof super.headers === 'function' && super.headers()) ||
      {};
    return {
      'User-Agent': this.ua,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9',
      ...base,
      ...extra,
    };
  }

  async get(url, extraHeaders = {}) {
    const res = await rawGet(url, {
      timeout: this.timeout,
      headers: this.headers(extraHeaders),
      redirect: 'follow',
    });
    return {
      url: urlOf(res, url),
      html: bodyOf(res),
      status: (res && (res.status || res.statusCode)) || 0,
      headers: (res && res.headers) || {},
      raw: res,
    };
  }

  // ── decode HTML only (no network) ────────────────────────────────
  decodeHtml(html, base = '') {
    const title =
      stripTags((html.match(RE_H1) || [])[1]) ||
      stripTags((html.match(RE_TITLE) || [])[1]) ||
      '';

    const qualities = [];
    const rawIds = [];

    // path A — filesdl quality boxes
    const boxRe = new RegExp(RE_BOX.source, 'gi');
    let m;
    while ((m = boxRe.exec(html))) {
      const quality = stripTags(m[2]);
      const size = stripTags(m[3]);
      const body = m[4] || '';
      const btnRe = new RegExp(RE_BTN.source, 'gi');
      let bm;
      while ((bm = btnRe.exec(body))) {
        const href = abs(base, bm[1]);
        const provider = String(bm[2] || '').toLowerCase();
        const endpoints = isSignedEndpoint(href) ? [href] : extractEndpoints(href, base);
        const finalEndpoints = endpoints.length ? endpoints : href ? [href] : [];
        qualities.push({
          quality,
          size,
          provider,
          intermediate: href,
          endpoints: finalEndpoints,
          meta: finalEndpoints.map(parseSigned),
        });
        for (const e of finalEndpoints) {
          const idm = e.match(RE_ID);
          if (idm) rawIds.push(idm[1]);
        }
      }
    }

    // path B — fallback: any download-looking href on page
    if (!qualities.length) {
      const hrefs = extractAnyDownloadHrefs(html, base);
      const signed = extractEndpoints(html, base);
      const all = uniq([...signed, ...hrefs]);
      if (all.length) {
        const size = ((html.match(RE_SIZE) || [])[1] || '').trim();
        qualities.push({
          quality: 'page',
          size,
          provider: 'page',
          intermediate: base,
          endpoints: all,
          meta: all.map(parseSigned),
        });
        for (const e of all) {
          const idm = e.match(RE_ID);
          if (idm) rawIds.push(idm[1]);
        }
      }
    }

    return {
      title: title && !/^link generated/i.test(title) ? title : title,
      qualities,
      ids: uniq(rawIds),
    };
  }

  // ── hop one intermediate → signed endpoints ──────────────────────
  async hopIntermediate(url) {
    const page = await this.get(url, { Referer: 'https://filesdl.live/' });
    const decoded = this.decodeHtml(page.html, page.url);
    let endpoints = [];

    for (const q of decoded.qualities) {
      endpoints.push(...(q.endpoints || []));
    }
    // always also scrape raw signed links from hop HTML
    endpoints.push(...extractEndpoints(page.html, page.url));
    endpoints.push(...extractAnyDownloadHrefs(page.html, page.url).filter(isSignedEndpoint));

    endpoints = uniq(endpoints).filter((u) => isSignedEndpoint(u) || /mkvcloud\.net\/\?id=/i.test(u));

    return {
      url: page.url,
      title: decoded.title,
      endpoints,
      signed: endpoints.map(parseSigned),
      html: page.html,
    };
  }

  // ── full resolve: source → intermediates → signed endpoints ──────
  async resolve(input, opts = {}) {
    const follow = opts.follow !== false;
    const maxHops = opts.maxHops != null ? opts.maxHops : 2;

    // HTML pasted directly
    if (typeof input === 'string' && !/^https?:\/\//i.test(input) && /<html|download-box|l\.php/i.test(input)) {
      const decoded = this.decodeHtml(input);
      return this._pack(decoded, input);
    }

    const startUrl = String(input).trim();
    const first = await this.get(startUrl);
    let decoded = this.decodeHtml(first.html, first.url);

    // collect intermediate candidates from source page
    let intermediates = [];
    for (const q of decoded.qualities) {
      if (q.intermediate) intermediates.push(q.intermediate);
      for (const e of q.endpoints || []) {
        if (looksIntermediate(e) && !isSignedEndpoint(e)) intermediates.push(e);
        if (/mkvcloud\.net\/\?id=/i.test(e)) intermediates.push(e);
      }
    }
    intermediates.push(...extractAnyDownloadHrefs(first.html, first.url));
    intermediates = uniq(intermediates).filter(
      (u) => looksIntermediate(u) || /mkvcloud\.net\/\?id=/i.test(u) || /\/cloud\//i.test(u)
    );

    const allEndpoints = [];
    const qualityRows = decoded.qualities.map((q) => ({ ...q, endpoints: [...(q.endpoints || [])] }));

    // if source already had signed links, keep them
    for (const q of qualityRows) {
      for (const e of q.endpoints) {
        if (isSignedEndpoint(e)) allEndpoints.push(e);
      }
    }

    if (follow && maxHops > 0) {
      for (const inter of intermediates) {
        // already final?
        if (isSignedEndpoint(inter) && !/\/cloud\//i.test(inter)) {
          allEndpoints.push(inter);
          continue;
        }
        try {
          const hop = await this.hopIntermediate(inter);
          for (const e of hop.endpoints) {
            allEndpoints.push(e);
            // attach back onto matching quality row if possible
            for (const q of qualityRows) {
              if (q.intermediate === inter || (q.endpoints || []).includes(inter)) {
                q.endpoints = uniq([...(q.endpoints || []), e]);
                q.meta = q.endpoints.map(parseSigned);
              }
            }
          }

          // second hop: if still on mkvcloud/?id= style, hop again
          if (maxHops > 1) {
            for (const e of hop.endpoints) {
              if (/mkvcloud\.net\/\?id=/i.test(e) || (/\/cloud\//i.test(e) && !/\/l\.php\?/i.test(e))) {
                try {
                  const hop2 = await this.hopIntermediate(e);
                  for (const e2 of hop2.endpoints) allEndpoints.push(e2);
                } catch {}
              }
            }
          }
        } catch (err) {
          // keep going on other intermediates
          for (const q of qualityRows) {
            if (q.intermediate === inter) {
              q.meta = q.meta || [];
              q.meta.push({ hopError: String(err && err.message || err) });
            }
          }
        }
      }
    }

    // final pack
    const endpoints = uniq(allEndpoints).filter((u) => isSignedEndpoint(u) || /\/cloud\//i.test(u));
    // if still empty, fall back to intermediates (at least something usable)
    const fallback = endpoints.length ? endpoints : uniq(intermediates);

    const ids = [];
    for (const e of fallback) {
      const idm = e.match(RE_ID);
      if (idm) ids.push(idm[1]);
    }

    return {
      title: decoded.title || '',
      source: startUrl,
      intermediates: uniq(intermediates),
      endpoints: fallback,
      signed: fallback.map(parseSigned),
      qualities: qualityRows,
      ids: uniq(ids),
    };
  }

  _pack(decoded, source) {
    const endpoints = [];
    for (const q of decoded.qualities) endpoints.push(...(q.endpoints || []));
    return {
      title: decoded.title || '',
      source: source || '',
      intermediates: [],
      endpoints: uniq(endpoints),
      signed: uniq(endpoints).map(parseSigned),
      qualities: decoded.qualities,
      ids: decoded.ids || [],
    };
  }

  /**
   * probe signed endpoint the same way page JS does:
   * add dl_token, hit with manual redirect, return Location / set-cookie
   * does not download file body
   */
  async probeEndpoint(endpoint, { dlToken, referer } = {}) {
    const token =
      dlToken ||
      Date.now().toString(36) + Math.random().toString(36).slice(2, 12);

    let url = endpoint;
    try {
      const u = new URL(endpoint);
      u.searchParams.set('dl_token', token);
      url = u.href;
    } catch {
      url = endpoint + (endpoint.includes('?') ? '&' : '?') + 'dl_token=' + encodeURIComponent(token);
    }

    const res = await rawGet(url, {
      timeout: this.timeout,
      redirect: 'manual',
      headers: this.headers({
        Accept: '*/*',
        Referer: referer || endpoint,
      }),
    });

    const headers = (res && res.headers) || {};
    const location = headers.location || headers.Location || null;
    let setCookie = headers['set-cookie'] || headers['Set-Cookie'] || [];
    if (!Array.isArray(setCookie)) setCookie = [setCookie].filter(Boolean);

    return {
      status: (res && (res.status || res.statusCode)) || 0,
      location,
      setCookie,
      dlToken: token,
      signed: parseSigned(endpoint),
      url,
    };
  }
}

module.exports = HubFamilySite;
module.exports.parseSigned = parseSigned;
module.exports.extractEndpoints = extractEndpoints;
module.exports.isSignedEndpoint = isSignedEndpoint;
