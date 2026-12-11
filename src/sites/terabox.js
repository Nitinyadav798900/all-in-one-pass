'use strict';

const BaseSite = require('../site-base');
const { rawGet, rawPost, CookieJar } = require('../http');

/**
 * TeraBox / 1024terabox bypass (fixed 2026-12)
 *
 * Working flow (live verified):
 *   1. GET share page (follow redirect → 1024tera.com)
 *   2. Extract: jsToken, sign, timestamp, randsk, uk, shareid, fs_id, filename, size
 *   3. POST /api/sharedownload → dlink
 *
 * CDN may 403 from datacenter IPs — return headers so CLIENT can download/play.
 */
class TeraBox extends BaseSite {
  constructor() {
    super();
    this.name    = 'TeraBox';
    this.id      = 'terabox';
    this.version = '1.1.0';
    this.domains = [
      '1024terabox.com', 'www.1024terabox.com',
      '1024tera.com',    'www.1024tera.com',
      'terabox.com',     'www.terabox.com',
      'terabox.app',     'www.terabox.app',
      'teraboxapp.com',  'teraboxshare.com',
      'teraboxlink.com', 'terasharelink.com',
      'terafileshare.com','terasharefile.com',
      '4funbox.com', 'mirrobox.com', 'nephobox.com', 'freeterabox.com',
    ];
  }

  extract(url) {
    const u = new URL(url);
    let surl =
      u.pathname.match(/\/s\/([A-Za-z0-9_-]+)/)?.[1] ||
      u.searchParams.get('surl');
    if (!surl) throw new Error('TeraBox: cannot extract surl');
    // page uses surl WITHOUT leading "1"
    const short = surl.startsWith('1') ? surl.slice(1) : surl;
    return {
      surl,          // as in original URL
      short,         // without leading 1
      host: u.hostname,
      pwd : u.searchParams.get('pwd') || null,
      original: url,
    };
  }

  validate() { return { valid: true }; }

  async bypass(url) {
    const { surl, short, original } = this.extract(url);
    const jar = new CookieJar();

    const UA =
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

    // ── Stage 1: load share page (follows 302 → www.1024tera.com) ─────
    const pageUrl = `https://1024terabox.com/s/${surl.startsWith('1') ? surl : '1' + surl}`;
    const page = await rawGet(pageUrl, {
      jar,
      headers: {
        'User-Agent'     : UA,
        'Accept'         : 'text/html,application/xhtml+xml,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
        'Referer'        : 'https://www.google.com/',
      },
      timeout: 20000,
    });

    if (page.status >= 400) throw new Error(`TeraBox: share page HTTP ${page.status}`);

    const html     = page.body || '';
    const finalUrl = page.finalUrl || pageUrl;
    const origin   = new URL(finalUrl).origin; // https://www.1024tera.com

    // ── Stage 2: parse tokens + file meta from HTML ───────────────────
    const jsToken =
      html.match(/fn%28%22([A-Fa-f0-9]+)%22%29/)?.[1] ||
      html.match(/jsToken["']?\s*[:=]\s*["']([A-Fa-f0-9]{32,})["']/)?.[1];

    const sign =
      html.match(/"sign"\s*:\s*"([a-f0-9]{40})"/i)?.[1] ||
      html.match(/sign["']?\s*[:=]\s*["']([a-f0-9]{40})["']/i)?.[1];

    const timestamp =
      html.match(/"timestamp"\s*:\s*(\d{10})/)?.[1] ||
      html.match(/timestamp["']?\s*[:=]\s*["']?(\d{10})/)?.[1];

    const shareid =
      html.match(/"shareid"\s*:\s*(\d+)/)?.[1] ||
      html.match(/"share_id"\s*:\s*(\d+)/)?.[1];

    // uk appears as "uk":"4398..." and also inside thumbs fid=
    const uk =
      html.match(/fid=(\d+)-\d+-/)?.[1] ||
      html.match(/"uk"\s*:\s*"?(?!0)(\d{6,})"?/)?.[1];

    const fs_id =
      html.match(/"fs_id"\s*:\s*"?(\d+)"?/)?.[1];

    const filename =
      html.match(/"server_filename"\s*:\s*"([^"]+)"/)?.[1] ||
      html.match(/<title>([^<]+?)\s*-\s*Share/i)?.[1] ||
      surl;

    const sizeBytes = html.match(/"size"\s*:\s*"?(\d+)"?/)?.[1];
    const size = sizeBytes ? _fmtSize(Number(sizeBytes)) : null;

    // randsk cookie is critical — set it if present in page
    const randsk =
      html.match(/randsk["']?\s*[:=]\s*["']([^"']+)["']/)?.[1];
    if (randsk) {
      try {
        // value may already be URL-encoded
        jar.set('randsk', decodeURIComponent(randsk));
      } catch {
        jar.set('randsk', randsk);
      }
    }

    if (!jsToken) throw new Error('TeraBox: jsToken not found (page changed?)');
    if (!sign || !timestamp) throw new Error('TeraBox: sign/timestamp missing');
    if (!shareid || !uk || !fs_id) {
      throw new Error(`TeraBox: missing ids shareid=${shareid} uk=${uk} fs_id=${fs_id}`);
    }

    console.log(`[terabox] file=${filename} size=${size} fs_id=${fs_id} shareid=${shareid}`);

    // ── Stage 3: POST /api/sharedownload ──────────────────────────────
    const dlApi =
      `${origin}/api/sharedownload` +
      `?app_id=250528&web=1&channel=dubox&clienttype=0` +
      `&jsToken=${encodeURIComponent(jsToken)}` +
      `&sign=${encodeURIComponent(sign)}` +
      `&timestamp=${encodeURIComponent(timestamp)}`;

    const body = new URLSearchParams({
      encrypt  : '0',
      product  : 'share',
      uk       : String(uk),
      primaryid: String(shareid),
      fid_list : JSON.stringify([Number(fs_id)]),
      path_list: JSON.stringify([]),
      vip      : '0',
    }).toString();

    const dlRes = await rawPost(dlApi, body, {
      jar,
      headers: {
        'User-Agent'      : UA,
        'Accept'          : 'application/json, text/plain, */*',
        'Content-Type'    : 'application/x-www-form-urlencoded',
        'X-Requested-With': 'XMLHttpRequest',
        'Origin'          : origin,
        'Referer'         : finalUrl,
      },
      timeout: 20000,
    });

    let json;
    try { json = JSON.parse(dlRes.body || '{}'); }
    catch { throw new Error('TeraBox: invalid sharedownload response'); }

    if (json.errno && json.errno !== 0) {
      throw new Error(`TeraBox: sharedownload errno=${json.errno} ${json.errmsg || ''}`);
    }

    const list = json.list || [];
    if (!list.length || !list[0].dlink) {
      throw new Error('TeraBox: no dlink in sharedownload response');
    }

    const servers = [];
    const meta = {
      filename,
      size,
      files_count: list.length,
    };

    for (const f of list) {
      const name = f.server_filename || filename;
      const dlink = f.dlink;
      if (!dlink) continue;

      const fsize = f.size ? _fmtSize(Number(f.size)) : size;

      // Direct CDN — client must send Referer
      servers.push({
        label    : `TeraBox CDN — ${name}`,
        url      : dlink,
        server   : 'terabox-cdn',
        size     : fsize,
        resumable: true,
        playable : true,
        bypassed : true,
        headers  : {
          'User-Agent': UA,
          'Referer'   : origin + '/',
          'Origin'    : origin,
        },
      });
    }

    if (servers.length === 0) throw new Error('TeraBox: empty servers');

    return this._result(surl, meta, servers, {
      source_url: original,
      final_page: finalUrl,
      method    : 'sharedownload',
      note      : 'CDN may block datacenter IPs — use headers on client for play/download',
    });
  }
}

function _fmtSize(bytes) {
  if (!bytes || isNaN(bytes)) return null;
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0, n = Number(bytes);
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(1)} ${units[i]}`;
}

module.exports = new TeraBox();
