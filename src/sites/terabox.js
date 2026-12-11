'use strict';

const BaseSite = require('../site-base');
const { rawGet, rawPost, CookieJar } = require('../http');

/**
 * TeraBox / 1024terabox — force playable (HLS + dlink)
 *
 * 1) Page → jsToken, sign, timestamp, uk, shareid, fs_id
 * 2) POST /api/sharedownload → original dlink (download; may need client headers)
 * 3) GET  /share/streaming   → M3U8 (PLAYABLE even from datacenter IPs)
 */
class TeraBox extends BaseSite {
  constructor() {
    super();
    this.name    = 'TeraBox';
    this.id      = 'terabox';
    this.version = '1.2.0';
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
    const short = surl.startsWith('1') ? surl.slice(1) : surl;
    return { surl, short, host: u.hostname, pwd: u.searchParams.get('pwd') || null, original: url };
  }

  validate() { return { valid: true }; }

  async bypass(url) {
    const { surl, short, original } = this.extract(url);
    const jar = new CookieJar();
    const UA =
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

    // ── 1. Share page ───────────────────────────────────────────────
    const pageUrl = `https://1024terabox.com/s/${surl.startsWith('1') ? surl : '1' + surl}`;
    const page = await rawGet(pageUrl, {
      jar,
      headers: {
        'User-Agent'     : UA,
        'Accept'         : 'text/html,application/xhtml+xml,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
      },
      timeout: 20000,
    });
    if (page.status >= 400) throw new Error(`TeraBox: share page HTTP ${page.status}`);

    const html     = page.body || '';
    const finalUrl = page.finalUrl || pageUrl;
    const origin   = new URL(finalUrl).origin;

    const jsToken = html.match(/fn%28%22([A-Fa-f0-9]+)%22%29/)?.[1]
      || html.match(/jsToken["']?\s*[:=]\s*["']([A-Fa-f0-9]{32,})["']/)?.[1];
    const sign = html.match(/"sign"\s*:\s*"([a-f0-9]{40})"/i)?.[1];
    const timestamp = html.match(/"timestamp"\s*:\s*(\d{10})/)?.[1];
    const shareid = html.match(/"shareid"\s*:\s*(\d+)/)?.[1]
      || html.match(/"share_id"\s*:\s*(\d+)/)?.[1];
    const uk = html.match(/fid=(\d+)-\d+-/)?.[1]
      || html.match(/"uk"\s*:\s*"?(?!0)(\d{6,})"?/)?.[1];
    const fs_id = html.match(/"fs_id"\s*:\s*"?(\d+)"?/)?.[1];
    const filename = html.match(/"server_filename"\s*:\s*"([^"]+)"/)?.[1]
      || html.match(/<title>([^<]+?)\s*-\s*Share/i)?.[1]
      || surl;
    const sizeBytes = html.match(/"size"\s*:\s*"?(\d+)"?/)?.[1];
    const size = sizeBytes ? _fmtSize(Number(sizeBytes)) : null;

    const randsk = html.match(/randsk["']?\s*[:=]\s*["']([^"']+)["']/)?.[1];
    if (randsk) {
      try { jar.set('randsk', decodeURIComponent(randsk)); }
      catch { jar.set('randsk', randsk); }
    }

    if (!jsToken) throw new Error('TeraBox: jsToken not found');
    if (!sign || !timestamp) throw new Error('TeraBox: sign/timestamp missing');
    if (!shareid || !uk || !fs_id) {
      throw new Error(`TeraBox: missing ids shareid=${shareid} uk=${uk} fs_id=${fs_id}`);
    }

    const servers = [];
    const meta = { filename, size, files_count: 1, fs_id, shareid, uk };

    // ── 2. HLS streams (FORCE PLAYABLE — works from cloud IPs) ──────
    const qualities = [
      ['M3U8_AUTO_360', 'HLS 360p'],
      ['M3U8_AUTO_480', 'HLS 480p'],
      ['M3U8_FLV_264_480', 'HLS 480p (alt)'],
      ['M3U8_AUTO_720', 'HLS 720p'],
    ];

    for (const [type, label] of qualities) {
      const streamUrl =
        `${origin}/share/streaming?app_id=250528&web=1&channel=dubox&clienttype=0` +
        `&jsToken=${encodeURIComponent(jsToken)}` +
        `&type=${type}` +
        `&fid=${fs_id}&uk=${uk}` +
        `&sign=${encodeURIComponent(sign)}` +
        `&timestamp=${encodeURIComponent(timestamp)}` +
        `&shareid=${shareid}`;

      try {
        const r = await rawGet(streamUrl, {
          jar,
          headers: {
            'User-Agent': UA,
            'Accept'    : '*/*',
            'Referer'   : finalUrl,
          },
          timeout: 12000,
        });
        const body = (r.body || '').trim();
        if (r.status < 400 && body.startsWith('#EXTM3U')) {
          servers.push({
            label    : `${label} — ${filename}`,
            url      : streamUrl,
            server   : 'terabox-hls',
            size     : size,
            resumable: true,
            playable : true,
            bypassed : true,
            type     : 'm3u8',
            headers  : {
              'User-Agent': UA,
              'Referer'   : origin + '/',
            },
          });
        }
      } catch {
        // quality not available — skip
      }
    }

    // ── 3. Original dlink (download; client may need Referer) ────────
    try {
      const dlApi =
        `${origin}/api/sharedownload?app_id=250528&web=1&channel=dubox&clienttype=0` +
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
        timeout: 15000,
      });

      const json = JSON.parse(dlRes.body || '{}');
      if ((!json.errno || json.errno === 0) && json.list?.length) {
        for (const f of json.list) {
          if (!f.dlink) continue;
          const name = f.server_filename || filename;
          const fsize = f.size ? _fmtSize(Number(f.size)) : size;
          servers.push({
            label    : `Direct CDN — ${name}`,
            url      : f.dlink,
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
      }
    } catch (e) {
      console.warn('[terabox] sharedownload failed:', e.message);
    }

    if (!servers.length) {
      throw new Error('TeraBox: no HLS / dlink found');
    }

    return this._result(surl, meta, servers, {
      source_url: original,
      final_page: finalUrl,
      method    : 'hls+sharedownload',
      note      : 'Use HLS (m3u8) links for playback — they work from any IP. Direct CDN may need Referer header / home IP.',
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
