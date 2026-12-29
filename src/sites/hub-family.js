// lang: Node (CommonJS)
// file: sites/filesdl.js
// role: filesdl.live view page → extract intermediates → filter to API-supported hosts
//        optional hop into hubcdn/mkvcdn/mkvcloud cards to surface gdflix/vcloud/pixeldrain/gofile

const BaseSite = require('../site-base');
const { rawGet } = require('../http');

// ── hosts your API already accepts (from the error payload) ─────────
const SUPPORTED = [
  // hubcloud family
  'hubcloud.art', 'hubcloud.pw', 'hubcloud.cx', 'hubcloud.mov', 'hubcloud.ist',
  'hubcloud.ink', 'hubcloud.in', 'hubcloud.fans', 'hubcloud.club', 'hubcloud.one',
  'hubcloud.fit', 'hubcloud.bz',
  // hubdrive
  'hubdrive.blog', 'hubdrive.me', 'hubdrive.in', 'hubdrive.xyz', 'hubdrive.cc',
  // multicloud / drivehub
  'multicloudlinks.com', 'new1.multicloudlinks.com', 'new2.multicloudlinks.com',
  'new3.multicloudlinks.com', 'new4.multicloudlinks.com', 'new5.multicloudlinks.com',
  'multicloudlinks.net', 'multicloudlinks.org',
  'drivehub.dad', 'new1.drivehub.dad', 'new2.drivehub.dad', 'new3.drivehub.dad',
  'drivehub.ws', 'drivehub.in',
  // gofile / streamtape / voe
  'gofile.io',
  'streamtape.to', 'streamtape.com', 'streamtape.net', 'streamtape.xyz',
  'streamtape.site', 'streamtape.cc', 'streamtape.ca', 'streamtape.space',
  'voe.sx', 'caseyseemavoid.com', 'voe-unblock.com', 'voeunblock.com',
  'voeunblock1.com', 'voeunblock2.com', 'voeunblock3.com', 'voeun.com',
  // pixeldrain
  'pixeldrain.com', 'pixeldrain.dev', 'cdn.pixeldrain.eu.cc', 'pixeldrain.eu.cc',
  // gdflix
  'gdflix.io', 'new1.gdflix.io', 'new2.gdflix.io', 'new3.gdflix.io',
  'new4.gdflix.io', 'new5.gdflix.io', 'new6.gdflix.io', 'new7.gdflix.io',
  'new8.gdflix.io', 'new9.gdflix.io', 'new10.gdflix.io', 'new11.gdflix.io',
  'new12.gdflix.io', 'new13.gdflix.io', 'new14.gdflix.io', 'new15.gdflix.io',
  'gdflix.lol', 'gdflix.mom', 'gdflix.dad', 'gdflix.sbs', 'gdflix.vip',
  'gdflix.app', 'gdflix.dev', 'gdflix.cptn5dwrip.workers.dev',
  // vcloud / xcloud / zcloud
  'vcloud.my', 'vcloud.lol', 'vcloud.ink', 'vcloud.club', 'vcloud.vip',
  'xcloud1.space', 'xcloud1.sbs', 'xcloud1.asia',
  'xcloud.space', 'xcloud.sbs', 'xcloud.asia', 'new13.xcloud.asia',
  'xcloud.ink', 'xcloud.vip', 'xcloud.my', 'xcloud.lol', 'xcloud.club',
  'zcloud.lat',
  // fastdl / filepress / filebee / misc mirrors often linked from cards
  'fastdl.rest', 'fastdl.icu', 'fastdl.top', 'fastdl.lol', 'fastdlserver.site',
  'dl.fastdlserver.site', 'mcloud.best', 'only-apis.com',
  'filebee.live', 'filebee.top', 'filebee.xyz',
  'filepress.lat', 'filepress.live', 'filepress.cloud', 'filepress.today', 'filepress.cc',
  'new1.filepress.lat', 'new2.filepress.lat', 'new3.filepress.live',
  'new3.filepress.cloud', 'new4.filepress.lat', 'new6.filepress.lat',
  'rt.filepress.cloud', 'rt.filepress.today',
  'savefiles.com', 'mediafire.com', 'www.mediafire.com', 'm.mediafire.com',
];

// hop targets that are NOT final for the API but often wrap supported links
const HOP_HOSTS = [
  'mkvcloud.net', 'mkvcdn.com', 'hubcdn.io', 'hubcdn.com',
  'new1.filesdl.co', 'new2.filesdl.co', 'filesdl.co', 'filesdl.live',
];

const RE_BOX = /<div\s+class="download-box\s+(q[\w]+)"[^>]*>[\s\S]*?<h2[^>]*>([\s\S]*?)<\/h2>[\s\S]*?<div\s+class="filesize"[^>]*>([\s\S]*?)<\/div>([\s\S]*?)<\/div>\s*<\/div>/gi;
const RE_BTN = /<a\s+[^>]*href=["']([^"']+)["'][^>]*class=["'][^"']*btn-([\w-]+)[^"']*["'][^>]*>([\s\S]*?)<\/a>/gi;
const RE_HREF = /href=["']([^"']+)["']/gi;
const RE_TITLE = /<title[^>]*>([\s\S]*?)<\/title>/i;
const RE_H1 = /<h1[^>]*class=["'][^"']*(?:entry-title|file-title|generated-title|mobile-file-title)[^"']*["'][^>]*>([\s\S]*?)<\/h1>/i;
const RE_SIZE = /(?:Size|filesize)[:\s]*([0-9.]+\s*(?:GB|MB|TB))/i;
const RE_ID = /[?&]id=([A-Za-z0-9_-]+)/i;

function stripTags(s) {
  return String(s || '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
}

function abs(base, href) {
  if (!href) return '';
  href = String(href).replace(/&amp;/g, '&').trim();
  if (/^https?:\/\//i.test(href)) return href;
  try { return new URL(href, base || 'https://filesdl.live').href; } catch { return href; }
}

function uniq(arr) {
  return [...new Set((arr || []).filter(Boolean))];
}

function hostOf(url) {
  try { return new URL(url).hostname.toLowerCase(); } catch { return ''; }
}

function isSupportedHost(url) {
  const h = hostOf(url);
  if (!h) return false;
  return SUPPORTED.some((s) => h === s || h.endsWith('.' + s));
}

function isHopHost(url) {
  const h = hostOf(url);
  return HOP_HOSTS.some((s) => h === s || h.endsWith('.' + s));
}

function bodyOf(res) {
  if (typeof res === 'string') return res;
  if (!res) return '';
  return res.body || res.data || res.text || '';
}

function urlOf(res, fallback) {
  return (res && res.url) || fallback || '';
}

function matchHostList(url, list) {
  const h = hostOf(url);
  return list.some((s) => h === s || h.endsWith('.' + s));
}

class FilesdlSite extends BaseSite {
  constructor(opts = {}) {
    super(opts);
    this.name = 'filesdl';
    this.timeout = opts.timeout || 25000;
    this.ua =
      opts.ua ||
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';
    // allow caller to extend supported list
    this.supported = uniq([...(opts.supported || []), ...SUPPORTED]);
    this.hopHosts = uniq([...(opts.hopHosts || []), ...HOP_HOSTS]);
  }

  headers(extra = {}) {
    const base = (typeof super.headers === 'function' && super.headers()) || {};
    return {
      'User-Agent': this.ua,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9',
      ...base,
      ...extra,
    };
  }

  supports(url) {
    const h = hostOf(url);
    return (
      h === 'filesdl.live' ||
      h.endsWith('.filesdl.live') ||
      /^filesdl\./i.test(h) ||
      this.hopHosts.some((s) => h === s || h.endsWith('.' + s)) ||
      this.supported.some((s) => h === s || h.endsWith('.' + s))
    );
  }

  async get(url, extra = {}) {
    const res = await rawGet(url, {
      timeout: this.timeout,
      headers: this.headers(extra),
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

  isSupportedUrl(url) {
    const h = hostOf(url);
    return this.supported.some((s) => h === s || h.endsWith('.' + s));
  }

  isHopUrl(url) {
    const h = hostOf(url);
    return this.hopHosts.some((s) => h === s || h.endsWith('.' + s));
  }

  // scrape every useful href from a page
  scrapeHrefs(html, base) {
    const out = [];
    for (const r of String(html || '').matchAll(RE_HREF)) {
      const u = abs(base, r[1]);
      if (!u || !/^https?:\/\//i.test(u)) continue;
      out.push(u.replace(/&amp;/g, '&'));
    }
    return uniq(out);
  }

  // parse filesdl quality boxes
  parseBoxes(html, base) {
    const qualities = [];
    const boxRe = new RegExp(RE_BOX.source, 'gi');
    let m;
    while ((m = boxRe.exec(html))) {
      const quality = stripTags(m[2]);
      const size = stripTags(m[3]);
      const body = m[4] || '';
      const links = [];
      const btnRe = new RegExp(RE_BTN.source, 'gi');
      let bm;
      while ((bm = btnRe.exec(body))) {
        links.push({
          provider: String(bm[2] || '').toLowerCase(),
          label: stripTags(bm[3]),
          url: abs(base, bm[1]).replace(/&amp;/g, '&'),
        });
      }
      // fallback: any href inside box body
      if (!links.length) {
        for (const u of this.scrapeHrefs(body, base)) {
          links.push({ provider: 'href', label: '', url: u });
        }
      }
      qualities.push({ quality, size, links });
    }
    return qualities;
  }

  pullTitle(html) {
    const t =
      stripTags((html.match(RE_H1) || [])[1]) ||
      stripTags((html.match(RE_TITLE) || [])[1]) ||
      '';
    return t && !/^link generated/i.test(t) ? t : t;
  }

  // hop intermediate card → collect supported + further hop urls
  async hopPage(url, referer) {
    const page = await this.get(url, { Referer: referer || 'https://filesdl.live/' });
    const hrefs = this.scrapeHrefs(page.html, page.url);

    // also catch relative /l.php /m.php and join
    for (const r of String(page.html).matchAll(/href=["'](\/(?:l|m|m2|m3|pl)\.php\?[^"']+)["']/gi)) {
      hrefs.push(abs(page.url, r[1]));
    }
    for (const r of String(page.html).matchAll(/href=["'](https?:\/\/[^"']+)["']/gi)) {
      hrefs.push(r[1].replace(/&amp;/g, '&'));
    }

    const supported = [];
    const again = [];
    for (const u of uniq(hrefs)) {
      if (this.isSupportedUrl(u)) supported.push(u);
      else if (this.isHopUrl(u)) again.push(u);
    }

    // text patterns: pixeldrain / gofile / gdflix / vcloud plain URLs in JS or buttons
    const extraRe =
      /https?:\/\/(?:[a-z0-9-]+\.)?(?:pixeldrain\.(?:com|dev|eu\.cc)|gofile\.io|gdflix\.[a-z]+|vcloud\.[a-z]+|hubcloud\.[a-z]+|hubdrive\.[a-z]+|xcloud[0-9]*\.[a-z]+|fastdl(?:server)?\.[a-z]+|filepress\.[a-z]+|mediafire\.com)[^\s"'<>]*/gi;
    for (const u of page.html.match(extraRe) || []) {
      const clean = u.replace(/&amp;/g, '&').replace(/[),.;]+$/, '');
      if (this.isSupportedUrl(clean)) supported.push(clean);
    }

    return {
      url: page.url,
      title: this.pullTitle(page.html),
      supported: uniq(supported),
      hopAgain: uniq(again),
      all: uniq(hrefs),
    };
  }

  /**
   * main entry — THIS is what your API should call for filesdl.live
   * returns only URLs on hosts the parent API already supports
   */
  async resolve(input, opts = {}) {
    const maxHops = opts.maxHops != null ? opts.maxHops : 2;
    const url = String(input || '').trim();

    if (!url) {
      return { success: false, error: 'empty url', url };
    }

    // if caller already passed a supported host, pass-through
    if (this.isSupportedUrl(url)) {
      return {
        success: true,
        site: this.name,
        title: '',
        source: url,
        // parent API can process this URL directly
        links: [{ quality: 'direct', size: '', provider: hostOf(url), url }],
        endpoints: [url],
        unsupported: [],
        url,
      };
    }

    if (!this.supports(url) && !this.isHopUrl(url)) {
      return {
        success: false,
        error: `Unsupported site: ${hostOf(url) || url}`,
        url,
      };
    }

    // fetch source (filesdl view or hop card)
    const first = await this.get(url);
    const title = this.pullTitle(first.html);
    const boxes = this.parseBoxes(first.html, first.url);

    // seed candidates from boxes + whole page
    let candidates = [];
    for (const q of boxes) {
      for (const l of q.links) candidates.push(l.url);
    }
    candidates.push(...this.scrapeHrefs(first.html, first.url));
    candidates = uniq(candidates);

    const supported = [];
    const hopQueue = [];
    const seen = new Set();

    const enqueue = (u, quality, size, provider) => {
      if (!u || seen.has(u)) return;
      seen.add(u);
      if (this.isSupportedUrl(u)) {
        supported.push({ quality: quality || '', size: size || '', provider: provider || hostOf(u), url: u });
      } else if (this.isHopUrl(u)) {
        hopQueue.push({ url: u, quality, size, provider });
      }
    };

    if (boxes.length) {
      for (const q of boxes) {
        for (const l of q.links) enqueue(l.url, q.quality, q.size, l.provider);
      }
    } else {
      for (const u of candidates) enqueue(u, 'page', '', hostOf(u));
    }

    // hop intermediates to surface API-supported hosts
    let hopsLeft = maxHops;
    while (hopsLeft > 0 && hopQueue.length) {
      hopsLeft -= 1;
      const batch = hopQueue.splice(0, hopQueue.length);
      for (const item of batch) {
        try {
          const hop = await this.hopPage(item.url, first.url);
          for (const u of hop.supported) {
            enqueue(u, item.quality, item.size, hostOf(u));
          }
          if (hopsLeft > 0) {
            for (const u of hop.hopAgain) {
              if (!seen.has(u)) hopQueue.push({
                url: u,
                quality: item.quality,
                size: item.size,
                provider: hostOf(u),
              });
            }
          }
        } catch (err) {
          // continue other hops
        }
      }
    }

    // leftovers that never resolved to supported hosts
    const unsupported = uniq([
      ...candidates.filter((u) => !this.isSupportedUrl(u)),
      ...[...seen].filter((u) => !this.isSupportedUrl(u)),
    ]);

    const endpoints = uniq(supported.map((x) => x.url));

    if (!endpoints.length) {
      return {
        success: false,
        error:
          'filesdl page parsed, but no API-supported host links found after hop. ' +
          'Intermediates were: ' +
          unsupported.slice(0, 8).join(', '),
        site: this.name,
        title,
        source: url,
        intermediates: unsupported,
        links: [],
        endpoints: [],
        url,
      };
    }

    return {
      success: true,
      site: this.name,
      title,
      source: url,
      // ready for parent API — each url is on a supported host
      links: supported,
      endpoints,
      // still useful for debugging
      intermediates: unsupported.filter((u) => this.isHopUrl(u)),
      url,
    };
  }
}

module.exports = FilesdlSite;
module.exports.SUPPORTED = SUPPORTED;
module.exports.HOP_HOSTS = HOP_HOSTS;
