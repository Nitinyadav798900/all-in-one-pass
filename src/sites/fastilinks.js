'use strict';

const BaseSite              = require('../site-base');
const { rawGet, rawPost, sleep, CookieJar } = require('../http');

class Fastilinks extends BaseSite {
  constructor() {
    super();
    this.name    = 'Fastilinks';
    this.id      = 'fastilinks';
    this.version = '3.0.0';
    this.domains = [
      'fastilinks.beauty',
      'fastilinks.fun',
      'fastilinks.com',
      'fastilinks.to',
      'fastilinks.cc',
      'fastilinks.info',
    ];
  }

  extract(url) {
    const u     = new URL(url);
    const match = u.pathname.match(/\/view\/([a-zA-Z0-9_-]+)/);
    if (!match) throw new Error('Fastilinks: cannot extract view ID');
    return { id: match[1], host: u.hostname };
  }

  validate(html) {
    return {
      valid : html.includes('view-links') || html.includes('Unlock') || html.includes('_csrf_token'),
      reason: 'Missing Fastilinks structure',
    };
  }

  async bypass(url) {
    const { id, host } = this.extract(url);
    const jar     = new CookieJar();
    const baseUrl = `https://${host}`;
    const viewUrl = `${baseUrl}/view/${id}`;

    // ── Stage 1: GET page ─────────────────────────────────────────────
    const page = await rawGet(viewUrl, {
      jar,
      referer: 'https://www.google.com/',
      headers: {
        'Accept'                   : 'text/html,application/xhtml+xml,*/*;q=0.8',
        'Accept-Language'          : 'en-US,en;q=0.9',
        'Upgrade-Insecure-Requests': '1',
        'Sec-Fetch-Dest'           : 'document',
        'Sec-Fetch-Mode'           : 'navigate',
        'Sec-Fetch-Site'           : 'none',
        'Sec-Fetch-User'           : '?1',
      },
      timeout: 15000,
    });

    if (page.status === 404) throw new Error(`Fastilinks: not found (${id})`);
    if (page.status >= 400) throw new Error(`Fastilinks: HTTP ${page.status}`);

    let html = page.body || '';

    // ── Stage 2: POST unlock if needed ───────────────────────────────
    if (!html.includes('view-well')) {
      const csrf = _extractCsrf(html);
      if (!csrf) throw new Error('Fastilinks: CSRF token not found');

      const r2 = await rawPost(viewUrl, { [csrf.name]: csrf.value }, {
        jar,
        referer: viewUrl,
        headers: {
          'Accept'                   : 'text/html,application/xhtml+xml,*/*;q=0.8',
          'Accept-Language'          : 'en-US,en;q=0.9',
          'Upgrade-Insecure-Requests': '1',
          'Sec-Fetch-Dest'           : 'document',
          'Sec-Fetch-Mode'           : 'navigate',
          'Sec-Fetch-Site'           : 'same-origin',
          'Sec-Fetch-User'           : '?1',
          'Origin'                   : baseUrl,
        },
        timeout: 15000,
      });
      html = r2.body || '';
    }

    if (!html.includes('view-well')) throw new Error('Fastilinks: unlock failed');

    // ── Stage 3: Extract intermediate links ──────────────────────────
    const intermediate = _parseLinks(html);
    if (intermediate.length === 0) throw new Error('Fastilinks: no links found');

    console.log(`[fastilinks] intermediate: ${intermediate.length} links`);
    intermediate.forEach(l => console.log(`  → [${l.server}] ${l.url}`));

    // ── Stage 4: Chain bypass via orchestrator ────────────────────────
    // lazy require to avoid circular dependency
    const orchestrator = require('../orchestrator');
    const registry     = require('../registry');

    const finalServers = [];
    const seen         = new Set();

    const addServer = (s) => {
      if (!s.url || seen.has(s.url)) return;
      seen.add(s.url);
      finalServers.push(s);
    };

    for (const link of intermediate) {
      // check if our registry supports this site
      const plugin = registry.match(link.url);

      if (plugin) {
        // ── Registered plugin — full bypass ──────────────────────────
        console.log(`[fastilinks] → orchestrator bypass [${plugin.id}]: ${link.url.slice(0, 70)}`);
        try {
          const result = await orchestrator.bypass(link.url, { skipCache: true });
          if (result && result.servers && result.servers.length > 0) {
            result.servers.forEach(s => addServer({
              ...s,
              bypassed    : true,
              via         : `fastilinks→${plugin.id}`,
              source_label: link.label,
              source_url  : link.url,
            }));
            await sleep(400);
            continue;
          }
        } catch (e) {
          console.warn(`[fastilinks] orchestrator failed [${plugin.id}]: ${e.message}`);
        }
      }

      // ── No plugin or bypass failed — try direct chain ─────────────
      console.log(`[fastilinks] → direct chain [${link.server}]: ${link.url.slice(0, 70)}`);
      try {
        const chained = await _directChain(link);
        chained.forEach(s => addServer(s));
      } catch (e) {
        console.warn(`[fastilinks] direct chain failed [${link.server}]: ${e.message}`);
        // last resort — add original
        addServer({
          label       : link.label,
          url         : link.url,
          server      : link.server,
          bypassed    : false,
          via         : 'direct-fallback',
          source_label: link.label,
        });
      }

      await sleep(300);
    }

    if (finalServers.length === 0) throw new Error('Fastilinks: all chains failed');

    // ── Sort by quality ───────────────────────────────────────────────
    finalServers.sort((a, b) => _priority(a.server) - _priority(b.server));

    return this._result(id, _parseMeta(html, id), finalServers, {
      intermediate_count: intermediate.length,
      final_count       : finalServers.length,
    });
  }
}

// ── Direct chain for unregistered sites ──────────────────────────────────

async function _directChain(link) {
  switch (link.server) {
    case 'vikingfile': return _chainVikingfile(link.url);
    case 'megaup':     return _chainMegaup(link.url);
    case 'sendnow':    return _chainSendnow(link.url);
    case 'uploadhub':  return _chainUploadhub(link.url);
    case 'pixeldrain': return _chainPixeldrain(link.url);
    default:
      return [{
        label   : link.label,
        url     : link.url,
        server  : link.server,
        bypassed: false,
        via     : 'direct',
      }];
  }
}

// ── PixelDrain ────────────────────────────────────────────────────────────

async function _chainPixeldrain(url) {
  const id = url.match(/\/u\/([a-zA-Z0-9]+)/)?.[1];
  if (!id) return [{ label: 'PixelDrain', url, server: 'pixeldrain', bypassed: false, via: 'direct' }];
  return [{
    label   : 'PixelDrain Direct',
    url     : `https://pixeldrain.com/api/file/${id}?download`,
    server  : 'pixeldrain',
    bypassed: true,
    via     : 'pixeldrain-api',
  }];
}

// ── VikingFile ────────────────────────────────────────────────────────────

async function _chainVikingfile(url) {
  try {
    const jar  = new CookieJar();
    const page = await rawGet(url, {
      jar,
      referer: 'https://vikingfile.com/',
      headers: { 'Accept': 'text/html,*/*' },
      timeout: 15000,
    });

    const html     = page.body || '';
    const finalUrl = page.finalUrl || url;

    if (finalUrl !== url && !finalUrl.includes('vikingfile')) {
      return [{ label: 'VikingFile CDN', url: finalUrl, server: _guessServer(finalUrl), bypassed: true, via: 'vikingfile-redirect' }];
    }

    // direct link patterns
    const patterns = [
      /href=["'](https?:\/\/[^"']*(?:\.mp4|\.mkv|\.zip|\.rar|\.7z)[^"']*)["']/i,
      /(?:download_link|direct_url|dl_url)\s*[=:]\s*["']([^"']+)["']/i,
      /"url"\s*:\s*"([^"]+)"/i,
    ];
    for (const re of patterns) {
      const m = html.match(re);
      if (m && m[1].startsWith('http')) {
        return [{ label: 'VikingFile Direct', url: m[1], server: _guessServer(m[1]), bypassed: true, via: 'vikingfile-href' }];
      }
    }

    // POST form submit
    const csrf = html.match(/name=["']_token["'][^>]*value=["']([^"']+)["']/i)?.[1]
              || html.match(/<meta[^>]*name=["']csrf-token["'][^>]*content=["']([^"']+)["']/i)?.[1];
    const fid  = url.match(/\/f\/([a-zA-Z0-9_-]+)/)?.[1];

    if (csrf && fid) {
      const r = await rawPost(url, { _token: csrf, id: fid }, {
        jar, referer: url,
        headers: { 'Accept': 'application/json, */*', 'X-Requested-With': 'XMLHttpRequest' },
        timeout: 12000,
      });
      try {
        const json = JSON.parse(r.body || '');
        const dl   = json.url || json.download_url || json.link;
        if (dl && dl.startsWith('http')) {
          return [{ label: 'VikingFile Direct', url: dl, server: _guessServer(dl), bypassed: true, via: 'vikingfile-post' }];
        }
      } catch (_) {}
    }
  } catch (_) {}

  return [{ label: 'VikingFile', url, server: 'vikingfile', bypassed: false, via: 'direct-fallback' }];
}

// ── MegaUp ────────────────────────────────────────────────────────────────

async function _chainMegaup(url) {
  // megaup direct links are usually already direct CDN
  // just validate and return
  try {
    const jar  = new CookieJar();
    const page = await rawGet(url, {
      jar,
      referer: 'https://megaup.net/',
      headers: { 'Accept': 'text/html,*/*' },
      timeout: 15000,
    });

    const finalUrl = page.finalUrl || url;
    if (finalUrl !== url && !finalUrl.includes('megaup')) {
      return [{ label: 'MegaUp CDN', url: finalUrl, server: _guessServer(finalUrl), bypassed: true, via: 'megaup-redirect' }];
    }

    const html   = page.body || '';
    const dlLink = html.match(/href=["'](https?:\/\/[^"']*(?:\.mp4|\.mkv|\.zip|\.rar)[^"']*)["']/i)?.[1];
    if (dlLink) return [{ label: 'MegaUp Direct', url: dlLink, server: _guessServer(dlLink), bypassed: true, via: 'megaup-href' }];
  } catch (_) {}

  // megaup URLs with hash are direct
  if (url.match(/megaup\.net\/[a-f0-9]{32}\//)) {
    return [{ label: 'MegaUp Direct', url, server: 'megaup', bypassed: true, via: 'megaup-direct' }];
  }

  return [{ label: 'MegaUp', url, server: 'megaup', bypassed: false, via: 'direct' }];
}

// ── Send.Now ──────────────────────────────────────────────────────────────

async function _chainSendnow(url) {
  try {
    const jar  = new CookieJar();
    const page = await rawGet(url, {
      jar,
      referer: 'https://send.now/',
      headers: { 'Accept': 'text/html,*/*' },
      timeout: 15000,
    });

    const finalUrl = page.finalUrl || url;
    if (finalUrl !== url && !finalUrl.includes('send.now')) {
      return [{ label: 'Send.Now CDN', url: finalUrl, server: _guessServer(finalUrl), bypassed: true, via: 'sendnow-redirect' }];
    }

    const html   = page.body || '';
    const dlLink = html.match(/href=["'](https?:\/\/[^"']*(?:\.mp4|\.mkv|\.zip|download)[^"']*)["']/i)?.[1];
    if (dlLink) return [{ label: 'Send.Now Direct', url: dlLink, server: _guessServer(dlLink), bypassed: true, via: 'sendnow-href' }];

    // JSON API
    const json = html.match(/"(?:download_url|url|direct)"\s*:\s*"([^"]+)"/)?.[1];
    if (json && json.startsWith('http')) {
      return [{ label: 'Send.Now Direct', url: json, server: _guessServer(json), bypassed: true, via: 'sendnow-json' }];
    }
  } catch (_) {}

  return [{ label: 'Send.Now', url, server: 'sendnow', bypassed: false, via: 'direct' }];
}

// ── UploadHub ─────────────────────────────────────────────────────────────

async function _chainUploadhub(url) {
  try {
    const jar  = new CookieJar();
    const page = await rawGet(url, {
      jar,
      referer: 'https://uploadhub.pics/',
      headers: { 'Accept': 'text/html,*/*' },
      timeout: 15000,
    });

    const finalUrl = page.finalUrl || url;
    if (finalUrl !== url && !finalUrl.includes('uploadhub')) {
      return [{ label: 'UploadHub CDN', url: finalUrl, server: _guessServer(finalUrl), bypassed: true, via: 'uploadhub-redirect' }];
    }

    const html = page.body || '';

    // extract CSRF and POST
    const csrf = html.match(/name=["']op["'][^>]*value=["']([^"']+)["']/i)?.[1];
    const id   = html.match(/name=["']id["'][^>]*value=["']([^"']+)["']/i)?.[1];
    const rand = html.match(/name=["']rand["'][^>]*value=["']([^"']+)["']/i)?.[1];

    if (id) {
      await sleep(3000); // uploadhub timer

      const postData = { op: 'download2', id, rand: rand || '', referer: '', method_free: '' };
      const r = await rawPost(url, postData, {
        jar, referer: url,
        headers: { 'Accept': 'text/html,*/*' },
        timeout: 15000,
      });

      const dlLink = (r.body || '').match(/href=["'](https?:\/\/[^"']*(?:\.mp4|\.mkv|\.zip)[^"']*)["']/i)?.[1];
      if (dlLink) return [{ label: 'UploadHub Direct', url: dlLink, server: _guessServer(dlLink), bypassed: true, via: 'uploadhub-post' }];
    }
  } catch (_) {}

  return [{ label: 'UploadHub', url, server: 'uploadhub', bypassed: false, via: 'direct' }];
}

// ── Helpers ───────────────────────────────────────────────────────────────

function _extractCsrf(html) {
  const m = html.match(/<input[^>]+name=["'](_csrf_token_[^"']+)["'][^>]+value=["']([^"']+)["']/i)
         || html.match(/<input[^>]+value=["']([^"']+)["'][^>]+name=["'](_csrf_token_[^"']+)["']/i);
  if (!m) return null;
  const isNameFirst = m[1].startsWith('_csrf');
  return { name: isNameFirst ? m[1] : m[2], value: isNameFirst ? m[2] : m[1] };
}

function _parseLinks(html) {
  const links = [], seen = new Set();
  const push  = (label, url, server) => {
    url = url.replace(/["'\s]+$/, '').trim();
    if (!url || !url.startsWith('http') || seen.has(url)) return;
    seen.add(url);
    links.push({ label, url, server });
  };

  const wellMatch = html.match(/<div[^>]*class=["'][^"']*view-well[^"']*["'][^>]*>([\s\S]*?)<\/div>/i);
  const target    = wellMatch ? wellMatch[1] : html;

  let m;
  const hrefRe = /href=["']([^"']{10,})["']/gi;
  while ((m = hrefRe.exec(target)) !== null) {
    const url = m[1].replace(/["'\s]+$/, '').trim();
    if (!url.startsWith('http')) continue;
    push(_guessLabel(url), url, _guessServer(url));
  }
  return links;
}

function _guessServer(url) {
  if (url.includes('gdflix'))          return 'gdflix';
  if (url.includes('drivehub'))        return 'drivehub';
  if (url.includes('hubdrive'))        return 'hubdrive';
  if (url.includes('hubcloud'))        return 'hubcloud';
  if (url.includes('gofile.io'))       return 'gofile';
  if (url.includes('vikingfile'))      return 'vikingfile';
  if (url.includes('megaup'))          return 'megaup';
  if (url.includes('uploadhub'))       return 'uploadhub';
  if (url.includes('send.now'))        return 'sendnow';
  if (url.includes('pixeldrain'))      return 'pixeldrain';
  if (url.includes('multicloud'))      return 'multicloud';
  if (url.includes('mcloud'))          return 'mcloud';
  if (url.includes('mega.nz'))         return 'mega';
  if (url.includes('drive.google'))    return 'gdrive';
  if (url.includes('mediafire'))       return 'mediafire';
  if (url.includes('buzzheavier'))     return 'buzzheavier';
  if (url.includes('fuckingfast'))     return 'fuckingfast';
  if (url.includes('1fichier'))        return '1fichier';
  if (url.includes('r2.cloudflare') || url.includes('r2.dev')) return 'r2';
  if (url.includes('filebee'))         return 'filebee';
  if (url.includes('t.me'))            return 'telegram';
  if (url.includes('busycdn') || url.includes('foxcloud')) return 'busycdn';
  if (url.includes('streamtape'))      return 'streamtape';
  if (url.includes('voe.sx') || url.includes('caseyseemavoid')) return 'voe';
  return 'direct';
}

function _guessLabel(url) {
  if (url.includes('gdflix'))          return 'GDFlix';
  if (url.includes('drivehub'))        return 'DriveHub';
  if (url.includes('hubdrive'))        return 'HubDrive';
  if (url.includes('hubcloud'))        return 'HubCloud';
  if (url.includes('gofile.io'))       return 'GoFile';
  if (url.includes('vikingfile'))      return 'VikingFile';
  if (url.includes('megaup'))          return 'MegaUp';
  if (url.includes('uploadhub'))       return 'UploadHub';
  if (url.includes('send.now'))        return 'Send.Now';
  if (url.includes('pixeldrain'))      return 'PixelDrain';
  if (url.includes('multicloud'))      return 'MultiCloud';
  if (url.includes('mcloud'))          return 'MCloud';
  if (url.includes('mega.nz'))         return 'Mega';
  if (url.includes('drive.google'))    return 'Google Drive';
  if (url.includes('mediafire'))       return 'MediaFire';
  if (url.includes('buzzheavier'))     return 'BuzzHeavier';
  if (url.includes('fuckingfast'))     return 'FuckingFast';
  if (url.includes('1fichier'))        return '1Fichier';
  if (url.includes('r2.cloudflare') || url.includes('r2.dev')) return 'Direct Server [R2]';
  if (url.includes('filebee'))         return 'FileBee';
  if (url.includes('t.me'))            return 'Telegram';
  if (url.includes('streamtape'))      return 'Streamtape';
  if (url.includes('voe'))             return 'VOE';
  return 'Download Link';
}

function _priority(server) {
  const p = {
    r2: 0, busycdn: 1, instant: 1,
    pixeldrain: 2, gofile: 3,
    gdflix: 4, drivehub: 5, hubdrive: 5, hubcloud: 6,
    multicloud: 7, vikingfile: 8,
    megaup: 9, mega: 10, gdrive: 11,
    sendnow: 12, uploadhub: 13,
    mediafire: 14, buzzheavier: 15,
    telegram: 99,
  };
  return p[server] ?? 50;
}

function _parseMeta(html, fallbackId) {
  const meta  = { filename: fallbackId };
  const title = html.match(/<title[^>]*>([^<]{5,200})<\/title>/i);
  if (title) meta.title = title[1].trim();
  const date  = html.match(/Created On<\/i>\s*<em[^>]*>([^<]+)<\/em>/i);
  if (date)  meta.created = date[1].trim();
  return meta;
}

function _fmtSize(bytes) {
  if (!bytes) return undefined;
  const units = ['B','KB','MB','GB','TB'];
  let i = 0;
  while (bytes >= 1024 && i < 4) { bytes /= 1024; i++; }
  return `${bytes.toFixed(1)} ${units[i]}`;
}

module.exports = new Fastilinks();
