'use strict';

const BaseSite              = require('../site-base');
const { rawGet, rawPost, sleep, CookieJar } = require('../http');

class Fastilinks extends BaseSite {
  constructor() {
    super();
    this.name    = 'Fastilinks';
    this.id      = 'fastilinks';
    this.version = '3.1.0';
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
      valid : html.includes('view-links') || html.includes('Unlock') ||
              html.includes('_csrf_token') || html.includes('view-well'),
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
    if (!html.includes('view-well') && !html.includes('Links Unlocked')) {
      const csrf = _extractCsrf(html);
      if (!csrf) throw new Error('Fastilinks: CSRF token not found');

      await sleep(500);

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

    if (!html.includes('view-well') && !html.includes('Links Unlocked') &&
        !/mediafire\.com|hubcloud\.|gofile\.io/i.test(html)) {
      throw new Error('Fastilinks: unlock failed');
    }

    // ── Stage 3: Extract intermediate links ──────────────────────────
    const intermediate = _parseLinks(html);
    if (intermediate.length === 0) throw new Error('Fastilinks: no links found');

    console.log(`[fastilinks] intermediate: ${intermediate.length} links`);
    intermediate.forEach(l => console.log(`  → [${l.server}] ${l.url}`));

    // ── Stage 4: Chain bypass via orchestrator ────────────────────────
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
      // Prefer registered plugin (mediafire, hubcloud, gofile, …)
      const plugin = registry.match(link.url);

      if (plugin) {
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

      // Fallback: built-in direct chains (incl. mediafire if plugin missing)
      console.log(`[fastilinks] → direct chain [${link.server}]: ${link.url.slice(0, 70)}`);
      try {
        const chained = await _directChain(link);
        chained.forEach(s => addServer(s));
      } catch (e) {
        console.warn(`[fastilinks] direct chain failed [${link.server}]: ${e.message}`);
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

    finalServers.sort((a, b) => _priority(a.server) - _priority(b.server));

    return this._result(id, _parseMeta(html, id), finalServers, {
      intermediate_count: intermediate.length,
      final_count       : finalServers.length,
    });
  }
}

// ── Direct chain for unregistered / fallback sites ───────────────────────

async function _directChain(link) {
  switch (link.server) {
    case 'mediafire':  return _chainMediafire(link.url);   // ★ fastilinks→mediafire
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

// ── MediaFire (fallback if mediafire.js not in registry) ─────────────────

async function _chainMediafire(url) {
  try {
    const jar  = new CookieJar();
    const u    = new URL(url);
    const key  =
      u.pathname.match(/\/file\/([a-z0-9]+)/i)?.[1] ||
      u.searchParams.get('qkey');

    if (!key) {
      return [{ label: 'MediaFire', url, server: 'mediafire', bypassed: false, via: 'mediafire-nokey' }];
    }

    const pageUrl = `https://www.mediafire.com/file/${key}/file`;
    const page = await rawGet(pageUrl, {
      jar,
      referer: 'https://www.google.com/',
      headers: {
        'Accept'                   : 'text/html,application/xhtml+xml,*/*;q=0.8',
        'Upgrade-Insecure-Requests': '1',
      },
      timeout: 20000,
    });

    if (page.status >= 400) throw new Error(`HTTP ${page.status}`);
    const html = page.body || '';

    // #downloadButton / a.popsok / aria-label
    let direct =
      html.match(/id=["']downloadButton["'][^>]*href=["']([^"']+)["']/i)?.[1] ||
      html.match(/href=["']([^"']+)["'][^>]*id=["']downloadButton["']/i)?.[1] ||
      html.match(/class=["'][^"']*popsok[^"']*["'][^>]*href=["']([^"']+)["']/i)?.[1] ||
      html.match(/href=["']([^"']+)["'][^>]*class=["'][^"']*popsok[^"']*["']/i)?.[1] ||
      html.match(/aria-label=["']Download file["'][^>]*href=["']([^"']+)["']/i)?.[1] ||
      html.match(/(https?:\/\/download\d+\.mediafire\.com\/[^\s"'<>]+)/i)?.[1];

    if (direct) {
      direct = direct.replace(/&amp;/g, '&').trim();
      return [{
        label    : 'MediaFire Direct',
        url      : direct,
        server   : 'mediafire',
        bypassed : true,
        resumable: true,
        via      : 'fastilinks→mediafire',
        headers  : {
          'Referer'   : pageUrl,
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        },
      }];
    }

    console.warn('[fastilinks→mediafire] direct URL not found in page');
  } catch (e) {
    console.warn(`[fastilinks→mediafire] ${e.message}`);
  }

  return [{
    label   : 'MediaFire',
    url,
    server  : 'mediafire',
    bypassed: false,
    via     : 'mediafire-fallback',
  }];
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
    const id   = html.match(/name=["']id["'][^>]*value=["']([^"']+)["']/i)?.[1];
    const rand = html.match(/name=["']rand["'][^>]*value=["']([^"']+)["']/i)?.[1];

    if (id) {
      await sleep(3000);
      const r = await rawPost(url, { op: 'download2', id, rand: rand || '', referer: '', method_free: '' }, {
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
    url = (url || '').replace(/&amp;/g, '&').replace(/["'\s]+$/, '').trim();
    if (!url || !url.startsWith('http') || seen.has(url)) return;
    // skip noise
    if (/fastilinks|t\.me\/|googleapis|cloudflareinsights|recaptcha/i.test(url)) return;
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

  // bare mediafire etc. if not in <a>
  const bareRe = /(https?:\/\/(?:www\.)?mediafire\.com\/file\/[a-z0-9]+\/[^\s"'<>]+)/gi;
  while ((m = bareRe.exec(html)) !== null) {
    push('MediaFire', m[1], 'mediafire');
  }

  return links;
}

function _guessServer(url) {
  const u = (url || '').toLowerCase();
  if (u.includes('mediafire'))       return 'mediafire';
  if (u.includes('gdflix'))          return 'gdflix';
  if (u.includes('drivehub'))        return 'drivehub';
  if (u.includes('hubdrive'))        return 'hubdrive';
  if (u.includes('hubcloud'))        return 'hubcloud';
  if (u.includes('gofile.io'))       return 'gofile';
  if (u.includes('vikingfile'))      return 'vikingfile';
  if (u.includes('megaup'))          return 'megaup';
  if (u.includes('uploadhub'))       return 'uploadhub';
  if (u.includes('send.now') || u.includes('send.cm')) return 'sendnow';
  if (u.includes('pixeldrain'))      return 'pixeldrain';
  if (u.includes('multicloud'))      return 'multicloud';
  if (u.includes('mcloud'))          return 'mcloud';
  if (u.includes('mega.nz'))         return 'mega';
  if (u.includes('drive.google'))    return 'gdrive';
  if (u.includes('buzzheavier'))     return 'buzzheavier';
  if (u.includes('fuckingfast'))     return 'fuckingfast';
  if (u.includes('1fichier'))        return '1fichier';
  if (u.includes('r2.cloudflare') || u.includes('r2.dev')) return 'r2';
  if (u.includes('filebee'))         return 'filebee';
  if (u.includes('t.me'))            return 'telegram';
  if (u.includes('busycdn') || u.includes('foxcloud')) return 'busycdn';
  if (u.includes('streamtape'))      return 'streamtape';
  if (u.includes('voe.sx') || u.includes('caseyseemavoid')) return 'voe';
  if (u.includes('photolinx'))       return 'photolinx';
  return 'direct';
}

function _guessLabel(url) {
  const map = {
    mediafire: 'MediaFire', gdflix: 'GDFlix', drivehub: 'DriveHub',
    hubdrive: 'HubDrive', hubcloud: 'HubCloud', gofile: 'GoFile',
    vikingfile: 'VikingFile', megaup: 'MegaUp', uploadhub: 'UploadHub',
    sendnow: 'Send.Now', pixeldrain: 'PixelDrain', multicloud: 'MultiCloud',
    mcloud: 'MCloud', mega: 'Mega', gdrive: 'Google Drive',
    buzzheavier: 'BuzzHeavier', fuckingfast: 'FuckingFast',
    '1fichier': '1Fichier', r2: 'Direct Server [R2]', filebee: 'FileBee',
    telegram: 'Telegram', streamtape: 'Streamtape', voe: 'VOE',
    photolinx: 'Photolinx',
  };
  return map[_guessServer(url)] || 'Download Link';
}

function _priority(server) {
  const p = {
    mediafire: 0,          // ★ direct CDN first
    r2: 1, busycdn: 1,
    pixeldrain: 2, gofile: 3,
    gdflix: 4, drivehub: 5, hubdrive: 5, hubcloud: 6,
    multicloud: 7, vikingfile: 8,
    megaup: 9, mega: 10, gdrive: 11,
    sendnow: 12, uploadhub: 13,
    photolinx: 20,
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

module.exports = new Fastilinks();
