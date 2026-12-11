'use strict';

const BaseSite              = require('../site-base');
const { rawGet, CookieJar } = require('../http');

/**
 * TeraBox / 1024terabox bypass
 * URL examples:
 *   https://1024terabox.com/s/1UH-serl6DQQw29NmG2PqsA
 *   https://www.terabox.com/s/1UH-serl6DQQw29NmG2PqsA
 *   https://terabox.app/s/xxxxx?pwd=xxxx
 *
 * Flow:
 *   1. Extract surl
 *   2. Try native share/list (jsToken)
 *   3. Fallback → public workers
 *   4. Return download + playable (range) links
 */
class TeraBox extends BaseSite {
  constructor() {
    super();
    this.name    = 'TeraBox';
    this.id      = 'terabox';
    this.version = '1.0.0';
    this.domains = [
      '1024terabox.com',
      'terabox.com',
      'www.terabox.com',
      'terabox.app',
      'www.terabox.app',
      'teraboxapp.com',
      'teraboxshare.com',
      'teraboxlink.com',
      'terasharelink.com',
      'terafileshare.com',
      'terasharefile.com',
      '1024tera.com',
      '4funbox.com',
      'mirrobox.com',
      'nephobox.com',
      'freeterabox.com',
    ];
  }

  extract(url) {
    const u = new URL(url);

    // /s/1XXXX  or  /s/XXXX
    let surl =
      u.pathname.match(/\/s\/([A-Za-z0-9_-]+)/)?.[1] ||
      u.searchParams.get('surl');

    if (!surl) throw new Error('TeraBox: cannot extract surl from URL');

    // optional password
    const pwd = u.searchParams.get('pwd') || u.searchParams.get('password') || null;

    return { surl, host: u.hostname, pwd, original: url };
  }

  validate() {
    return { valid: true };
  }

  async bypass(url) {
    const { surl, host, pwd, original } = this.extract(url);
    const jar = new CookieJar();

    // ── Try 1: Native flow (share page → jsToken → /share/list) ───────
    try {
      const native = await this._nativeBypass(surl, host, jar);
      if (native && native.servers.length > 0) {
        return this._result(surl, native.meta, native.servers, {
          source_url: original,
          method    : 'native',
        });
      }
    } catch (e) {
      console.warn(`[terabox] native failed: ${e.message}`);
    }

    // ── Try 2: Public workers (fallback) ──────────────────────────────
    const workers = [
      `https://terabox-worker.robinkumarshakya103.workers.dev/api?url=${encodeURIComponent(original)}`,
      `https://tbx-proxy.shakir-ansarii075.workers.dev/?mode=resolve&surl=${encodeURIComponent(surl)}`,
    ];

    for (const api of workers) {
      try {
        const r = await rawGet(api, {
          jar,
          headers: {
            'Accept'    : 'application/json',
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
          },
          timeout: 20000,
        });

        if (r.status >= 400) continue;
        const json = JSON.parse(r.body || '{}');
        const parsed = _parseWorkerResponse(json, surl);
        if (parsed.servers.length > 0) {
          return this._result(surl, parsed.meta, parsed.servers, {
            source_url: original,
            method    : 'worker',
            worker    : api.split('/')[2],
          });
        }
      } catch (e) {
        console.warn(`[terabox] worker failed (${api.slice(0, 60)}): ${e.message}`);
      }
    }

    throw new Error('TeraBox: no download/playable links found (native + workers failed)');
  }

  // ── Native extraction ─────────────────────────────────────────────────
  async _nativeBypass(surl, host, jar) {
    const shorturl = surl.startsWith('1') ? surl.slice(1) : surl;

    // 1. Load share page to extract jsToken
    const pageUrl = `https://${host}/s/${surl}`;
    const page = await rawGet(pageUrl, {
      jar,
      headers: {
        'User-Agent'     : 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Accept'         : 'text/html,application/xhtml+xml,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
        'Referer'        : `https://${host}/`,
      },
      timeout: 15000,
    });

    if (page.status >= 400) throw new Error(`share page HTTP ${page.status}`);

    const html = page.body || '';
    const jsToken =
      html.match(/fn%28%22([A-Fa-f0-9]+)%22%29/)?.[1] ||
      html.match(/"jsToken"\s*:\s*"([A-Fa-f0-9]+)"/)?.[1] ||
      html.match(/jsToken["']?\s*[:=]\s*["']([A-Fa-f0-9]{32,})["']/)?.[1];

    if (!jsToken) throw new Error('jsToken not found on share page');

    // 2. Call share/list
    const listUrl =
      `https://www.terabox.com/share/list` +
      `?app_id=250528&web=1&channel=dubox&clienttype=0` +
      `&jsToken=${encodeURIComponent(jsToken)}` +
      `&shorturl=${encodeURIComponent(shorturl)}` +
      `&root=1&page=1&num=100`;

    const listRes = await rawGet(listUrl, {
      jar,
      headers: {
        'User-Agent'      : 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Accept'          : 'application/json, text/plain, */*',
        'X-Requested-With': 'XMLHttpRequest',
        'Referer'         : pageUrl,
        'Origin'          : `https://${host}`,
      },
      timeout: 15000,
    });

    const data = JSON.parse(listRes.body || '{}');
    if (data.errno && data.errno !== 0) {
      throw new Error(`share/list errno=${data.errno} ${data.errmsg || ''}`);
    }

    const files = data.list || data.file_list || [];
    if (!files.length) throw new Error('empty file list');

    const servers = [];
    let meta = { filename: surl, files_count: 0 };

    for (const f of files) {
      if (f.isdir === 1 || f.is_dir === 1) continue; // skip folders for now

      const name = f.server_filename || f.filename || f.name || 'file';
      const size = f.size ? _fmtSize(f.size) : null;
      const dlink = f.dlink || f.download_url || f.link;

      if (!meta.filename || meta.filename === surl) meta.filename = name;
      if (size) meta.size = size;
      meta.files_count++;

      if (dlink) {
        servers.push({
          label    : `TeraBox Direct — ${name}`,
          url      : dlink,
          server   : 'terabox-cdn',
          size,
          resumable: true,
          playable : true,          // range requests supported
          bypassed : true,
        });
      }
    }

    if (servers.length === 0) throw new Error('no dlink in response');
    return { meta, servers };
  }
}

// ── Helpers ───────────────────────────────────────────────────────────────

function _parseWorkerResponse(json, fallbackId) {
  const servers = [];
  const meta = { filename: fallbackId };

  // Format A: { success: true, files: [ { file_name, download_url, ... } ] }
  const list =
    json.files ||
    json.list ||
    (json.data && (json.data.files || json.data.list)) ||
    (json.data && !Array.isArray(json.data) ? [json.data] : null) ||
    [];

  for (const f of (Array.isArray(list) ? list : [list])) {
    if (!f) continue;
    const name =
      f.file_name || f.filename || f.name || f.title || fallbackId;
    const size = f.size || f.file_size || null;
    const dlink =
      f.download_url ||
      f.original_download_url ||
      f.dlink ||
      f.download_link ||
      f.link ||
      f.url;

    if (name) meta.filename = name;
    if (size) meta.size = typeof size === 'number' ? _fmtSize(size) : size;

    if (dlink && typeof dlink === 'string' && dlink.startsWith('http')) {
      servers.push({
        label    : `TeraBox — ${name}`,
        url      : dlink,
        server   : 'terabox-cdn',
        size     : typeof size === 'number' ? _fmtSize(size) : size,
        resumable: true,
        playable : true,
        bypassed : true,
      });
    }

    // some workers also give streaming_url
    if (f.streaming_url) {
      servers.push({
        label    : `Stream — ${name}`,
        url      : f.streaming_url,
        server   : 'terabox-stream',
        playable : true,
        bypassed : true,
      });
    }
  }

  // single-file shape: { data: { dlink, name, size } }
  if (servers.length === 0 && json.data?.dlink) {
    const d = json.data;
    servers.push({
      label    : `TeraBox — ${d.name || fallbackId}`,
      url      : d.dlink,
      server   : 'terabox-cdn',
      size     : d.size ? (typeof d.size === 'number' ? _fmtSize(d.size) : d.size) : null,
      resumable: true,
      playable : true,
      bypassed : true,
    });
    if (d.name) meta.filename = d.name;
  }

  return { meta, servers };
}

function _fmtSize(bytes) {
  if (!bytes || isNaN(bytes)) return null;
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let n = Number(bytes);
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n.toFixed(1)} ${units[i]}`;
}

module.exports = new TeraBox();
