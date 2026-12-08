'use strict';

const BaseSite = require('../site-base');
const { rawGet, CookieJar } = require('../http');

/**
 * SaveFiles.com file/video host
 * URL patterns:
 *   https://savefiles.com/FILE_CODE
 *   https://savefiles.com/FILE_CODE.html
 *   https://savefiles.com/d/FILE_CODE (download redirect)
 *
 * Flow:
 *   1. GET page → extract jwplayer sources (HLS m3u8 + quality)
 *   2. Extract download link from modal (/d/CODE_n)
 *   3. Extract file metadata (title, size, duration)
 *   4. Return all links
 */
class SaveFiles extends BaseSite {
  constructor() {
    super();
    this.name    = 'SaveFiles';
    this.id      = 'savefiles';
    this.version = '1.0.0';
    this.domains = [
      'savefiles.com', 'streamhls.to',
    ];
  }

  extract(url) {
    const u = new URL(url);
    // /FILE_CODE or /FILE_CODE.html or /d/FILE_CODE
    const m = u.pathname.match(/\/(?:d\/)?([a-zA-Z0-9]+?)(?:\.html)?(?:_[a-z])?$/);
    if (!m) throw new Error('SaveFiles: cannot extract file code');
    const code = m[1];
    if (code.length < 5) throw new Error('SaveFiles: code too short');
    return { code, host: u.hostname };
  }

  validate(html) {
    return {
      valid : html.includes('jwplayer') || html.includes('savefiles.com') ||
              html.includes('download-btn') || html.includes('download-title'),
      reason: 'Missing SaveFiles page structure',
    };
  }

  async bypass(url) {
    const { code, host } = this.extract(url);
    const jar = new CookieJar();

    // ── Stage 1: GET file page ────────────────────────────────────────
    const pageUrl = `https://${host}/${code}`;
    let html = '';
    try {
      const page = await rawGet(pageUrl, {
        jar,
        referer : `https://${host}/`,
        headers : {
          'Accept'          : 'text/html,application/xhtml+xml,*/*;q=0.8',
          'Accept-Language' : 'en-US,en;q=0.9',
          'Sec-Fetch-Dest'  : 'document',
          'Sec-Fetch-Mode'  : 'navigate',
          'Sec-Fetch-Site'  : 'none',
        },
        timeout: 15000,
      });
      if (page.status === 404) throw new Error('SaveFiles: file not found (404)');
      if (page.status >= 400) throw new Error(`SaveFiles: HTTP ${page.status}`);
      html = page.body || '';
    } catch (e) {
      throw new Error(`SaveFiles: page fetch failed — ${e.message}`);
    }

    console.log(`[savefiles] code=${code} page len=${html.length}`);

    // ── Stage 2: Extract HLS/video URL from jwplayer ──────────────────
    const servers = [];
    const seen    = new Set();

    const push = (label, url, server, extra = {}) => {
      url = (url || '').trim().replace(/&amp;/g, '&');
      if (!url || !url.startsWith('http') || seen.has(url)) return;
      seen.add(url);
      servers.push({ label, url, server, bypassed: true, via: 'savefiles', ...extra });
    };

    // ── HLS master.m3u8 from jwplayer sources ────────────────────────
    // Pattern: sources: [{file:"https://s4.savefiles.com/hls2/.../master.m3u8?t=..."}]
    const hlsRe = /sources\s*:\s*\[\s*\{[^}]*file\s*:\s*["'`](https?:\/\/[^"'`]+\.m3u8[^"'`]*)["'`]/gi;
    let m;
    while ((m = hlsRe.exec(html)) !== null) {
      push('HLS Stream [Master]', m[1], 'hls', { resumable: false, stream: true });
    }

    // Broader HLS match
    const hlsRe2 = /(https?:\/\/s\d+\.savefiles\.com\/hls2\/[^\s"'`<>]+\.m3u8[^"'`\s<>]*)/gi;
    while ((m = hlsRe2.exec(html)) !== null) {
      push('HLS Stream', m[1].replace(/&amp;/g,'&'), 'hls', { resumable: false, stream: true });
    }

    // Any .m3u8 URL
    const hlsRe3 = /(https?:\/\/[^\s"'`<>]+\.m3u8[^\s"'`<>]*)/gi;
    while ((m = hlsRe3.exec(html)) !== null) {
      push('HLS Stream', m[1].replace(/&amp;/g,'&'), 'hls', { resumable: false, stream: true });
    }

    // ── Download link from modal (/d/CODE_n) ──────────────────────────
    // <a class="btn download-item" href="https://savefiles.com/d/CODE_n">
    const dlRe = /href=["'](https?:\/\/savefiles\.com\/d\/[a-zA-Z0-9_]+)["']/gi;
    while ((m = dlRe.exec(html)) !== null) {
      const dlUrl = m[1];
      const qual  = _extractQuality(html, dlUrl);
      push(`Direct Download [${qual}]`, dlUrl, 'direct', { resumable: true, quality: qual });
    }

    // ── Fallback: any savefiles CDN direct link ───────────────────────
    const cdnRe = /href=["'](https?:\/\/s\d+\.savefiles\.com\/[^"'<>\s]+\.(?:mp4|mkv|avi|mov|webm)[^"'<>\s]*)["']/gi;
    while ((m = cdnRe.exec(html)) !== null) {
      push('CDN Direct', m[1], 'cdn', { resumable: true });
    }

    // ── Thumbnail URL extraction (for metadata) ───────────────────────
    const thumbMatch = html.match(/image\s*:\s*["'`](https?:\/\/img\.savefiles\.com\/[^"'`]+)["'`]/i)
                    || html.match(/src=["'](https?:\/\/img\.savefiles\.com\/[^"']+_xt\.[a-z]+)["']/i);

    if (servers.length === 0) {
      console.error('[savefiles] html snippet:', html.slice(0, 3000));
      throw new Error('SaveFiles: no video/download links found');
    }

    // ── Metadata extraction ───────────────────────────────────────────
    const meta = _parseMeta(html, code);
    if (thumbMatch) meta.thumbnail = thumbMatch[1];

    servers.sort((a, b) => _priority(a.server) - _priority(b.server));

    return this._result(code, meta, servers, {
      source_url : pageUrl,
      link_count : servers.length,
    });
  }
}

// ── Extract quality label for download link ───────────────────────────────

function _extractQuality(html, dlUrl) {
  // Find the <a> containing this URL and look for quality text nearby
  const idx = html.indexOf(dlUrl);
  if (idx < 0) return 'Direct';

  const context = html.slice(Math.max(0, idx - 300), idx + 300);

  // "720p quality" or "1080p quality"
  const qm = context.match(/(\d{3,4}p)\s*quality/i)
           || context.match(/>\s*(\d{3,4}p)\s*</i)
           || context.match(/(\d{3,4}p)/i);
  if (qm) return qm[1];

  // size hint
  const sm = context.match(/(\d+(?:\.\d+)?\s*(?:MB|GB))/i);
  if (sm) return sm[1];

  return 'Direct';
}

// ── Metadata ──────────────────────────────────────────────────────────────

function _parseMeta(html, fallback) {
  const meta = { filename: fallback };

  // Title from download-title or h1
  const t1 = html.match(/class=["'][^"']*download-title[^"']*["'][^>]*>[\s\S]*?<span[^>]*>([^<]+)<\/span>/i)
           || html.match(/<h1[^>]*class=["'][^"']*download-title[^"']*["'][^>]*>([^<]+)<\/h1>/i)
           || html.match(/<title[^>]*>([^<]+)<\/title>/i);
  if (t1) meta.title = t1[1].replace(/<[^>]+>/g, '').trim();

  // Duration from jwplayer
  const dur = html.match(/duration\s*:\s*["']?([0-9.]+)["']?/i);
  if (dur) {
    const secs = parseFloat(dur[1]);
    if (secs > 0) {
      const h = Math.floor(secs / 3600);
      const mn = Math.floor((secs % 3600) / 60);
      const s = Math.floor(secs % 60);
      meta.duration = h > 0
        ? `${h}:${String(mn).padStart(2,'0')}:${String(s).padStart(2,'0')}`
        : `${mn}:${String(s).padStart(2,'0')}`;
    }
  }

  // Size from download modal
  const sz = html.match(/(\d+(?:\.\d+)?\s*(?:MB|GB|KB))/i);
  if (sz) meta.size = sz[1];

  // Resolution
  const res = html.match(/(\d{3,4}x\d{3,4})/i);
  if (res) meta.resolution = res[1];

  // Quality labels from jwplayer
  const ql = html.match(/'qualityLabels'\s*:\s*\{([^}]+)\}/i);
  if (ql) {
    try {
      const qls = ql[1].replace(/"/g, '"');
      meta.quality_labels = qls;
    } catch (_) {}
  }

  return meta;
}

function _priority(server) {
  const p = {
    hls   : 0,   // stream first
    direct: 1,   // then direct download
    cdn   : 2,
  };
  return p[server] ?? 50;
}

module.exports = new SaveFiles();
