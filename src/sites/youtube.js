'use strict';

/**
 * YouTube bypass plugin — matches the multi-site API shape
 * Drop into: src/sites/youtube.js
 * Registry auto-loads any file that exports a BaseSite instance.
 *
 * Returns progressive + adaptive formats up to 2160p (4K).
 * Adaptive 4K is video-only; pair with best audio or let the client merge.
 */

const BaseSite = require('../site-base');
const { rawGet, rawPost } = require('../http');

const INNERTUBE_KEY = 'AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8'; // public web client key
const CLIENT = {
  clientName   : 'WEB',
  clientVersion: '2.20241210.01.00',
  hl           : 'en',
  gl           : 'US',
  userAgent    : 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
};

class YouTube extends BaseSite {
  constructor() {
    super();
    this.name    = 'YouTube';
    this.id      = 'youtube';
    this.version = '1.0.0';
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

    // 1. try WEB client player endpoint
    let player = await this._player(id, 'WEB');

    // 2. fallback ANDROID client (often cleaner adaptive urls)
    if (!_hasFormats(player)) {
      player = await this._player(id, 'ANDROID');
    }

    if (!_hasFormats(player)) {
      throw new Error('YouTube: no streaming formats returned (age-gate / region / private?)');
    }

    const meta = {
      filename : (player.videoDetails?.title || id) + '.mp4',
      title    : player.videoDetails?.title || id,
      duration : Number(player.videoDetails?.lengthSeconds) || 0,
      author   : player.videoDetails?.author || '',
      thumb    : player.videoDetails?.thumbnail?.thumbnails?.slice(-1)?.[0]?.url || null,
      isLive   : !!player.videoDetails?.isLiveContent,
    };

    const servers = _buildServers(player);
    if (servers.length === 0) {
      throw new Error('YouTube: formats present but no usable urls');
    }

    return this._result(id, meta, servers, {
      note: '4K / high adaptive are video-only. Merge with best audio (itag 140/251) via ffmpeg.',
    });
  }

  async _player(videoId, clientName = 'WEB') {
    const clients = {
      WEB: {
        clientName   : 'WEB',
        clientVersion: '2.20241210.01.00',
        userAgent    : CLIENT.userAgent,
      },
      ANDROID: {
        clientName   : 'ANDROID',
        clientVersion: '19.44.38',
        userAgent    : 'com.google.android.youtube/19.44.38 (Linux; U; Android 14) gzip',
        androidSdkVersion: 34,
      },
    };

    const c = clients[clientName] || clients.WEB;

    const body = {
      context: {
        client: {
          clientName   : c.clientName,
          clientVersion: c.clientVersion,
          hl           : 'en',
          gl           : 'US',
          ...(c.androidSdkVersion ? { androidSdkVersion: c.androidSdkVersion } : {}),
        },
      },
      videoId,
      contentCheckOk: true,
      racyCheckOk  : true,
    };

    const r = await rawPost(
      `https://www.youtube.com/youtubei/v1/player?key=${INNERTUBE_KEY}&prettyPrint=false`,
      body,
      {
        headers: {
          'Content-Type'      : 'application/json',
          'User-Agent'        : c.userAgent,
          'X-Youtube-Client-Name': clientName === 'ANDROID' ? '3' : '1',
          'X-Youtube-Client-Version': c.clientVersion,
          'Origin'            : 'https://www.youtube.com',
          'Referer'           : `https://www.youtube.com/watch?v=${videoId}`,
        },
        timeout: 15000,
      }
    );

    if (r.status >= 400) {
      throw new Error(`YouTube: player HTTP ${r.status}`);
    }

    try {
      return JSON.parse(r.body);
    } catch {
      throw new Error('YouTube: invalid player JSON');
    }
  }
}

// ── helpers ──────────────────────────────────────────────────────────────

function _hasFormats(player) {
  const sd = player?.streamingData;
  return !!(sd && ((sd.formats && sd.formats.length) || (sd.adaptiveFormats && sd.adaptiveFormats.length)));
}

function _itagLabel(itag, height, fps, mime) {
  const h = height ? `${height}p` : 'audio';
  const f = fps && fps > 30 ? `${fps}fps` : '';
  const m = (mime || '').includes('webm') ? 'webm' : (mime || '').includes('mp4') ? 'mp4' : '';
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

  // prefer higher first
  all.sort((a, b) => (b.height || 0) - (a.height || 0) || (b.bitrate || 0) - (a.bitrate || 0));

  for (const f of all) {
    // skip if signatureCipher still present and no ready url (rare with ANDROID)
    const url = f.url || null;
    if (!url || seen.has(url)) continue;
    if (f.signatureCipher || f.cipher) continue; // needs decipher — skip for pure path

    seen.add(url);

    const height = f.height || 0;
    if (height > 2160) continue; // hard cap 4K

    const hasVideo = (f.mimeType || '').startsWith('video/');
    const hasAudio = (f.mimeType || '').startsWith('audio/');

    let label;
    let server;

    if (hasVideo && hasAudio) {
      label  = `${height || '?'}p progressive`;
      server = 'progressive';
    } else if (hasVideo) {
      label  = _itagLabel(f.itag, height, f.fps, f.mimeType);
      server = height >= 2160 ? '4k' : height >= 1440 ? '2k' : height >= 1080 ? '1080p' : 'video';
    } else {
      label  = `audio · ${Math.round((f.bitrate || 0) / 1000)}kbps`;
      server = 'audio';
    }

    // size estimate
    const size = f.contentLength ? _fmtSize(+f.contentLength) : null;

    servers.push({
      label : size ? `${label} · ${size}` : label,
      url,
      server,
      height: height || null,
      itag  : f.itag,
      mime  : f.mimeType,
      bitrate: f.bitrate || null,
      fps   : f.fps || null,
    });
  }

  return servers;
}

function _fmtSize(bytes) {
  if (!bytes) return null;
  const units = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  let n = bytes;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n.toFixed(1)} ${units[i]}`;
}

module.exports = new YouTube();
