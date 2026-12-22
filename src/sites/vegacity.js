'use strict';

const BaseSite = require('../site-base');
const { rawGet, sleep } = require('../http');

class VegaCity extends BaseSite {
  constructor() {
    super();
    this.name    = 'VegaCity';
    this.id      = 'vegacity';
    this.version = '1.0.0';
    this.domains = [
      'vega-city.vip',
      'vegacity.vip',
      'nexdrive.beer',
      'nexdrive.vip',
      'vglist.cv',
      'zeefliz.vip',
    ];
  }

  extract(url) {
    const u = new URL(url);
    // /genxfm784776526603/ or /?p=242816
    const slug =
      u.pathname.replace(/^\/|\/$/g, '') ||
      u.searchParams.get('p') ||
      'post';
    return { id: slug, host: u.hostname };
  }

  validate(html) {
    return {
      valid: /hubcloud|vegadrive|filebee|gdtot|hubdrive|download/i.test(html || ''),
      reason: 'Missing download links structure',
    };
  }

  async bypass(url) {
    const { id, host } = this.extract(url);

    const page = await rawGet(url, {
      referer: 'https://www.google.com/',
      headers: {
        Accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
        'Upgrade-Insecure-Requests': '1',
      },
      timeout: 20000,
    });

    if (page.status >= 400) {
      throw new Error(`VegaCity: HTTP ${page.status}`);
    }

    const html = page.body || '';
    const meta = _parseMeta(html, id);
    const intermediate = _parseLinks(html);

    if (intermediate.length === 0) {
      throw new Error('VegaCity: no download links found on page');
    }

    console.log(`[vegacity] intermediate: ${intermediate.length}`);
    intermediate.forEach((l) => console.log(`  → [${l.server}] ${l.url}`));

    // Chain via orchestrator when plugin exists
    const orchestrator = require('../orchestrator');
    const registry     = require('../registry');

    const finalServers = [];
    const seen = new Set();

    const add = (s) => {
      if (!s?.url || seen.has(s.url)) return;
      seen.add(s.url);
      finalServers.push(s);
    };

    for (const link of intermediate) {
      const plugin = registry.match(link.url);

      if (plugin) {
        console.log(`[vegacity] → chain [${plugin.id}]: ${link.url.slice(0, 70)}`);
        try {
          const result = await orchestrator.bypass(link.url, { skipCache: true });
          if (result?.servers?.length) {
            result.servers.forEach((s) =>
              add({
                ...s,
                via: `vegacity→${plugin.id}`,
                source_label: link.label,
                source_url: link.url,
              })
            );
            await sleep(400);
            continue;
          }
        } catch (e) {
          console.warn(`[vegacity] chain failed [${plugin.id}]: ${e.message}`);
        }
      }

      // No plugin / chain fail → return intermediate
      add({
        label: link.label,
        url: link.url,
        server: link.server,
        bypassed: false,
        via: 'vegacity-direct',
        source_label: link.label,
      });

      await sleep(200);
    }

    if (finalServers.length === 0) {
      throw new Error('VegaCity: all chains failed');
    }

    finalServers.sort((a, b) => _priority(a.server) - _priority(b.server));

    return this._result(id, meta, finalServers, {
      intermediate_count: intermediate.length,
      final_count: finalServers.length,
      source_page: page.finalUrl || url,
    });
  }
}

function _parseMeta(html, fallbackId) {
  const meta = { filename: fallbackId };
  const title = html.match(/<title[^>]*>([^<]{5,250})<\/title>/i);
  if (title) {
    meta.title = title[1]
      .replace(/&#8211;/g, '–')
      .replace(/&amp;/g, '&')
      .replace(/\s+/g, ' ')
      .trim();
    // try filename from title
    const clean = meta.title
      .replace(/\s*[–\-]\s*Nexdrive.*$/i, '')
      .replace(/\[18\+\]\s*/i, '')
      .trim();
    if (clean.length > 5) meta.filename = clean;
  }
  return meta;
}

function _parseLinks(html) {
  const links = [];
  const seen = new Set();

  const push = (label, url, server) => {
    url = (url || '').replace(/&amp;/g, '&').trim();
    if (!url.startsWith('http') || seen.has(url)) return;
    // skip site chrome / ads
    if (/vega-city|nexdrive|zeefliz|vglist|t\.me|tinyurl|googleapis|cloudflare|wp-content|wp-includes/i.test(url)
        && !/hubcloud|vegadrive|filebee|gdtot|hubdrive|gofile|1fichier|pixeldrain/i.test(url)) {
      return;
    }
    seen.add(url);
    links.push({ label, url, server });
  };

  // <a href="..."> with button text
  const aRe = /<a\s[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = aRe.exec(html)) !== null) {
    const href = m[1];
    const text = m[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    if (!_isHostLink(href)) continue;
    push(_guessLabel(href, text), href, _guessServer(href));
  }

  // bare URLs in page (fallback)
  const bare = html.match(/https?:\/\/(?:hubcloud\.[a-z]+\/(?:box|drive|d)\/[a-z0-9_-]+|one\.vegadrive\.app\/s\/[a-zA-Z0-9_-]+|filebee\.live\/file\/[a-z0-9]+|gdtot\.[a-z]+\/file\/[a-z0-9]+)/gi) || [];
  for (const u of bare) push(_guessLabel(u, ''), u, _guessServer(u));

  return links;
}

function _isHostLink(url) {
  return /hubcloud\.|vegadrive\.|filebee\.|gdtot\.|hubdrive\.|gofile\.|1fichier\.|pixeldrain\.|uploadhub\.|megaup\.|vikingfile\./i.test(url);
}

function _guessServer(url) {
  const u = (url || '').toLowerCase();
  if (u.includes('hubcloud')) return 'hubcloud';
  if (u.includes('vegadrive')) return 'vegadrive';
  if (u.includes('filebee')) return 'filebee';
  if (u.includes('gdtot')) return 'gdtot';
  if (u.includes('hubdrive')) return 'hubdrive';
  if (u.includes('gofile')) return 'gofile';
  if (u.includes('1fichier')) return '1fichier';
  if (u.includes('pixeldrain')) return 'pixeldrain';
  return 'direct';
}

function _guessLabel(url, text) {
  if (/Zee-Cloud|HubCloud|hubcloud/i.test(text + url)) return 'Zee-Cloud [HubCloud]';
  if (/V-Drive|vegadrive/i.test(text + url)) return 'V-Drive';
  if (/Filepress|filebee/i.test(text + url)) return 'Filepress [G-Drive]';
  if (/GDToT|gdtot/i.test(text + url)) return 'GDToT';
  return _guessServer(url);
}

function _priority(server) {
  const p = {
    hubcloud: 0,
    r2: 1,
    t3: 1,
    vegadrive: 2,
    filebee: 3,
    gdtot: 4,
    hubdrive: 5,
    gofile: 6,
    pixeldrain: 7,
    workers: 8,
    tbox: 9,
  };
  return p[server] ?? 50;
}

module.exports = new VegaCity();
