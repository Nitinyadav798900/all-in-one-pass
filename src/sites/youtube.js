'use strict';

/**
 * YouTube plugin — no-login forced
 * Strategy:
 *   1. GET watch page → extract ytInitialPlayerResponse (works without login for most)
 *   2. If that fails / LOGIN_REQUIRED → try ANDROID / ANDROID_VR / IOS innertube
 *   3. Never require cookies
 */

const BaseSite = require('../site-base');
const { rawGet, rawPost } = require('../http');

const KEY_ANDROID = 'AIzaSyA8eiZmM1FaDVjRy-df2KTyQ_vz_yYM39w';

const CLIENTS = [
  {
    name: 'ANDROID',
    version: '21.26.364',
    key: KEY_ANDROID,
    clientNameHeader: '3',
    ua: 'com.google.android.youtube/21.26.364 (Linux; U; Android 14) gzip',
    bodyExtra: { androidSdkVersion: 34, osName: 'Android', osVersion: '14' },
  },
  {
    name: 'ANDROID_VR',
    version: '1.62.27',
    key: KEY_ANDROID,
    clientNameHeader: '28',
    ua: 'com.google.android.apps.youtube.vr.oculus/1.62.27 (Linux; U; Android 12; Quest 3) gzip',
    bodyExtra: {
      androidSdkVersion: 32,
      deviceMake: 'Oculus',
      deviceModel: 'Quest 3',
    },
  },
  {
    name: 'IOS',
    version: '20.10.4',
    key: KEY_ANDROID,
    clientNameHeader: '5',
    ua: 'com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 17_5 like Mac OS X)',
    bodyExtra: {},
  },
];

class YouTube extends BaseSite {
  constructor() {
    super();
    this.name    = 'YouTube';
    this.id      = 'youtube';
    this.version = '1.3.0';
    this.domains = [
      'youtube.com',
      'www.youtube.com',
      'm.youtube.com',
      'youtu.be',
      'music.youtube.com',
    ];
  }

  extract(url) {
    const u = new URL(url);
    let id = null;

    if (u.hostname === 'youtu.be') {
      id = u.pathname.slice(1).split(/[?/]/)[0];
    } else {
      id = u.searchParams.get('v')
        || u.pathname.match(/\/(?:embed|shorts|live|v)\/([A-Za-z0-9_-]{11})/)?.[1]
        || null;
    }

    if (!id || id.length !== 11) {
      throw new Error('YouTube: cannot extract video ID from URL');
    }
    return { id };
  }

  validate() {
    return { valid: true };
  }

  async bypass(url) {
    const { id } = this.extract(url);

    let player = null;
    let usedClient = 'page';
    let lastErr = null;

    // ── 1. page scrape (no login) ──────────────────────────────────────
    try {
      player = await this._fromPage(id);
      if (!_hasFormats(player)) {
        const status = player?.playabilityStatus?.status;
        const reason = player?.playabilityStatus?.reason || 'no formats';
        lastErr = new Error('YouTube [page]: ' + (status || 'FAIL') + ' — ' + reason);
        player = null;
      }
    } catch (e) {
      lastErr = e;
      player = null;
    }

    // ── 2. innertube clients (still no cookies) ────────────────────────
    if (!_hasFormats(player)) {
      for (const c of CLIENTS) {
        try {
          player = await this._player(id, c);
          if (_hasFormats(player)) {
            usedClient = c.name;
            break;
          }
          const status = player?.playabilityStatus?.status;
          const reason = player?.playabilityStatus?.reason
                      || player?.playabilityStatus?.messages?.[0]
                      || 'no formats';
          lastErr = new Error('YouTube [' + c.name + ']: ' + (status || 'FAIL') + ' — ' + reason);
          player = null;
        } catch (e) {
          lastErr = e;
          player = null;
        }
      }
    }

    if (!_hasFormats(player)) {
      throw lastErr || new Error('YouTube: all methods failed (bot check / region / private)');
    }

    const meta = {
      filename : ((player.videoDetails?.title) || id).replace(/[\\/:*?"<>|]+/g, '_') + '.mp4',
      title    : player.videoDetails?.title || id,
      duration : Number(player.videoDetails?.lengthSeconds) || 0,
      author   : player.videoDetails?.author || '',
      thumb    : player.videoDetails?.thumbnail?.thumbnails?.slice(-1)?.[0]?.url || null,
      isLive   : !!(player.videoDetails?.isLiveContent || player.videoDetails?.isLive),
      client   : usedClient,
    };

    const servers = _buildServers(player);
    if (servers.length === 0) {
      throw new Error('YouTube: formats present but no usable direct urls (all ciphered)');
    }

    return this._result(id, meta, servers, {
      note: 'High qualities (esp 4K) usually adaptive video-only. Merge with best audio via ffmpeg.',
    });
  }

  // ── page scrape ──────────────────────────────────────────────────────
  async _fromPage(videoId) {
    const watchUrl = 'https://www.youtube.com/watch?v=' + videoId + '&hl=en&gl=US&has_verified=1&bpctr=9999999999';

    const r = await rawGet(watchUrl, {
      headers: {
        'User-Agent'      : 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Accept-Language' : 'en-US,en;q=0.9',
        'Accept'          : 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      },
      timeout: 15000,
    });

    if (r.status >= 400) {
      throw new Error('YouTube [page]: HTTP ' + r.status);
    }

    const html = r.body || '';

    // primary: ytInitialPlayerResponse
    let m = html.match(/ytInitialPlayerResponse\s*=\s*(\{.+?\})\s*;/s)
         || html.match(/ytInitialPlayerResponse\s*=\s*(\{.+?\})\s*;\s*(?:var\s+|window\.|<\/script>)/s);

    // fallback: embedded in ytcfg or other
    if (!m) {
      m = html.match(/"playerResponse"\s*:\s*(\{.+?\})\s*[,}]/s);
    }

    if (!m) {
      // last try: look for playabilityStatus inside any big json blob
      if (html.includes('LOGIN_REQUIRED') || html.includes('Sign in to confirm')) {
        throw new Error('YouTube [page]: LOGIN_REQUIRED — Sign in to confirm you’re not a bot');
      }
      throw new Error('YouTube [page]: ytInitialPlayerResponse not found');
    }

    try {
      return JSON.parse(m[1]);
    } catch (e) {
      // sometimes the match is truncated — try a more careful extract
      const start = html.indexOf('ytInitialPlayerResponse');
      if (start === -1) throw new Error('YouTube [page]: parse failed');
      const jsonStart = html.indexOf('{', start);
      let depth = 0;
      let end = jsonStart;
      for (let i = jsonStart; i < html.length && i < jsonStart + 2_000_000; i++) {
        if (html[i] === '{') depth++;
        else if (html[i] === '}') {
          depth--;
          if (depth === 0) { end = i + 1; break; }
        }
      }
      return JSON.parse(html.slice(jsonStart, end));
    }
  }

  // ── innertube ────────────────────────────────────────────────────────
  async _player(videoId, client) {
    const body = {
      context: {
        client: {
          clientName   : client.name,
          clientVersion: client.version,
          hl           : 'en',
          gl           : 'US',
          utcOffsetMinutes: 0,
          ...client.bodyExtra,
        },
      },
      videoId,
      contentCheckOk: true,
      racyCheckOk  : true,
    };

    const endpoint = 'https://www.youtube.com/youtubei/v1/player?key=' + client.key + '&prettyPrint=false';

    const r = await rawPost(endpoint, body, {
      json: true,
      headers: {
        'User-Agent'               : client.ua,
        'X-Youtube-Client-Name'    : client.clientNameHeader,
        'X-Youtube-Client-Version' : client.version,
        'Origin'                   : 'https://www.youtube.com',
        'Referer'                  : 'https://www.youtube.com/watch?v=' + videoId,
        'Accept'                   : 'application/json',
        'Accept-Language'          : 'en-US,en;q=0.9',
      },
      timeout: 18000,
    });

    if (r.status >= 400) {
      const snippet = (r.body || '').slice(0, 280).replace(/\s+/g, ' ');
      throw new Error('YouTube [' + client.name + ']: player HTTP ' + r.status + ' — ' + snippet);
    }

    return JSON.parse(r.body);
  }
}

function _hasFormats(player) {
  const sd = player?.streamingData;
  if (!sd) return false;
  return (Array.isArray(sd.formats) && sd.formats.length > 0)
      || (Array.isArray(sd.adaptiveFormats) && sd.adaptiveFormats.length > 0);
}

function _itagLabel(height, fps, mime) {
  const h = height ? height + 'p' : 'audio';
  const f = fps && fps > 30 ? Math.round(fps) + 'fps' : '';
  const m = (mime || '').includes('webm') ? 'webm'
          : (mime || '').includes('mp4')  ? 'mp4' : '';
  return [h, f, m].filter(Boolean).join(' · ');
}

function _buildServers(player) {
  const sd = player.streamingData || {};
  const all = [
    ...(sd.formats || []).map(function (f) { return Object.assign({}, f, { kind: 'progressive' }); }),
    ...(sd.adaptiveFormats || []).map(function (f) { return Object.assign({}, f, { kind: 'adaptive' }); }),
  ];

  const servers = [];
  const seen = new Set();

  all.sort(function (a, b) {
    return (b.height || 0) - (a.height || 0) || (b.bitrate || 0) - (a.bitrate || 0);
  });

  for (const f of all) {
    const url = f.url || null;
    if (!url || seen.has(url)) continue;
    if (f.signatureCipher || f.cipher) continue;

    seen.add(url);

    const height = f.height || 0;
    if (height > 2160) continue;

    const mime = f.mimeType || '';
    const hasVideo = mime.startsWith('video/');
    const hasAudio = mime.startsWith('audio/');

    let label, server;
    if (hasVideo && hasAudio) {
      label  = (height || '?') + 'p progressive';
      server = 'progressive';
    } else if (hasVideo) {
      label  = _itagLabel(height, f.fps, mime);
      server = height >= 2160 ? '4k' : height >= 1440 ? '2k' : height >= 1080 ? '1080p' : 'video';
    } else {
      label  = 'audio · ' + Math.round((f.bitrate || 0) / 1000) + 'kbps';
      server = 'audio';
    }

    const size = f.contentLength ? _fmtSize(+f.contentLength) : null;

    servers.push({
      label  : size ? label + ' · ' + size : label,
      url    : url,
      server : server,
      height : height || null,
      itag   : f.itag,
      mime   : mime,
      bitrate: f.bitrate || null,
      fps    : f.fps || null,
    });
  }

  return servers;
}

function _fmtSize(bytes) {
  if (!bytes) return null;
  const u = ['B', 'KB', 'MB', 'GB'];
  let i = 0, n = bytes;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return n.toFixed(1) + ' ' + u[i];
}

module.exports = new YouTube();
