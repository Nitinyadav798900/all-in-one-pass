'use strict';

/**
 * YouTube plugin — hard fixed
 * Root cause of previous 400:
 *   rawPost defaults to form-urlencoded (json:false).
 *   Nested {context:{...}} becomes query params → YouTube returns
 *   "Unknown name \"context\": Cannot bind query parameter"
 *
 * Fix: every rawPost call now passes { json: true }
 */

const BaseSite = require('../site-base');
const { rawPost } = require('../http');

const KEY_ANDROID = 'AIzaSyA8eiZmM1FaDVjRy-df2KTyQ_vz_yYM39w';
const KEY_WEB     = 'AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8';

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
  {
    name: 'WEB',
    version: '2.20260708.00.00',
    key: KEY_WEB,
    clientNameHeader: '1',
    ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    bodyExtra: {},
  },
];

class YouTube extends BaseSite {
  constructor() {
    super();
    this.name    = 'YouTube';
    this.id      = 'youtube';
    this.version = '1.2.0';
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

    let lastErr = null;
    let player = null;
    let usedClient = null;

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
        lastErr = new Error(`YouTube [${c.name}]: ${status || 'FAIL'} — ${reason}`);
      } catch (e) {
        lastErr = e;
      }
    }

    if (!_hasFormats(player)) {
      throw lastErr || new Error('YouTube: all clients failed');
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
      note: 'High qualities (esp 4K) are usually adaptive video-only. Merge with best audio via ffmpeg.',
    });
  }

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

    const endpoint = `https://www.youtube.com/youtubei/v1/player?key=${client.key}&prettyPrint=false`;

    // CRITICAL: json: true  →  Content-Type application/json + JSON.stringify(body)
    const r = await rawPost(endpoint, body, {
      json: true,                    // <—— this was missing
      headers: {
        'User-Agent'               : client.ua,
        'X-Youtube-Client-Name'    : client.clientNameHeader,
        'X-Youtube-Client-Version' : client.version,
        'Origin'                   : 'https://www.youtube.com',
        'Referer'                  : `https://www.youtube.com/watch?v=${videoId}`,
        'Accept'                   : 'application/json',
        'Accept-Language'          : 'en-US,en;q=0.9',
      },
      timeout: 18000,
    });

    if (r.status >= 400) {
      const snippet = (r.body || '').slice(0, 320).replace(/\s+/g, ' ');
      throw new Error(`YouTube [${client.name}]: player HTTP ${r.status} — ${snippet}`);
    }

    try {
      return JSON.parse(r.body);
    } catch {
      throw new Error(`YouTube [${client.name}]: invalid player JSON`);
    }
  }
}

// ── helpers ──────────────────────────────────────────────────────────────

function _hasFormats(player) {
  const sd = player?.streamingData;
  if (!sd) return false;
  return (Array.isArray(sd.formats) && sd.formats.length > 0)
      || (Array.isArray(sd.adaptiveFormats) && sd.adaptiveFormats.length > 0);
}

function _itagLabel(height, fps, mime) {
  const h = height ? `${height}p` : 'audio';
  const f = fps && fps > 30 ? `${Math.round(fps)}fps` : '';
  const m = (mime || '').includes('webm') ? 'webm'
          : (mime || '').includes('mp4')  ? 'mp4' : '';
  return [h, f, m].filter(Boolean).join(' · ');
}

function _buildServers(player) {
  const sd = player.streamingData || {};
  const all = [
    ...(sd.formats || []).map(f => ({ ...f, kind: 'progressive' })),
    ...(sd.adaptiveFormats || []).map(f => ({ ...f, kind: 'adaptive' })),
  ];

  const servers = [];
  const seen = new Set();

  all.sort((a, b) => (b.height || 0) - (a.height || 0) || (b.bitrate || 0) - (a.bitrate || 0));

  for (const f of all) {
    const url = f.url || null;
    if (!url || seen.has(url)) continue;
    if (f.signatureCipher || f.cipher) continue; // pure path only

    seen.add(url);

    const height = f.height || 0;
    if (height > 2160) continue;

    const mime = f.mimeType || '';
    const hasVideo = mime.startsWith('video/');
    const hasAudio = mime.startsWith('audio/');

    let label, server;
    if (hasVideo && hasAudio) {
      label  = `${height || '?'}p progressive`;
      server = 'progressive';
    } else if (hasVideo) {
      label  = _itagLabel(height, f.fps, mime);
      server = height >= 2160 ? '4k' : height >= 1440 ? '2k' : height >= 1080 ? '1080p' : 'video';
    } else {
      label  = `audio · ${Math.round((f.bitrate || 0) / 1000)}kbps`;
      server = 'audio';
    }

    const size = f.contentLength ? _fmtSize(+f.contentLength) : null;

    servers.push({
      label  : size ? `${label} · ${size}` : label,
      url,
      server,
      height : height || null,
      itag   : f.itag,
      mime,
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
  return `${n.toFixed(1)} ${u[i]}`;
}

module.exports = new YouTube();
