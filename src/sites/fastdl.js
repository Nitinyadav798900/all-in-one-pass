'use strict';

const BaseSite = require('../site-base');
const { rawGet, CookieJar } = require('../http');

class FastDL extends BaseSite {
  constructor() {
    super();
    this.name    = 'FastDL';
    this.id      = 'fastdl';
    this.version = '1.2.0';
    this.domains = [
      'fastdl.rest',
      'fastdl.icu',
      'fastdl.top',
      'fastdl.lol',
      'fastdlserver.site',
      'dl.fastdlserver.site',
    ];
  }

  extract(url) {
    const u = new URL(url);
    // ?download=TOKEN | ?id=TOKEN | /embed.php/TOKEN | /file/TOKEN | /TOKEN
    const token =
      u.searchParams.get('download') ||
      u.searchParams.get('id')       ||
      u.pathname.match(/\/(?:file\/|embed\.php\/)?([A-Za-z0-9_-]{8,})/)?.[1];

    if (!token) throw new Error('FastDL: cannot extract token from URL');
    return { token, host: u.hostname };
  }

  validate(html) {
    return {
      valid : typeof html === 'string' && (
        html.includes('id="vd"') ||
        html.includes("id='vd'") ||
        html.includes('Download Now') ||
        html.includes('googleusercontent.com') ||
        /gdflix/i.test(html)
      ),
      reason: 'Missing FastDL download structure',
    };
  }

  async bypass(url) {
    const { token, host } = this.extract(url);
    const jar = new CookieJar();

    const embedUrl = `https://${host}/embed.php?download=${encodeURIComponent(token)}`;
    // Pehle original URL try karo (e.g. dl.fastdlserver.site/?id=...), phir embed fallback
    const candidates = [url, embedUrl].filter((u, i, arr) => u && arr.indexOf(u) === i);

    let html    = '';
    let usedUrl = url;
    let direct  = null;

    for (const targetUrl of candidates) {
      try {
        const page = await rawGet(targetUrl, {
          jar,
          referer: `https://${host}/`,
          headers: {
            'Accept'                   : 'text/html,application/xhtml+xml,*/*;q=0.8',
            'Upgrade-Insecure-Requests': '1',
          },
          timeout: 15000,
        });

        const finalUrl = page.finalUrl || targetUrl;

        // 1. HTTP redirect → GDFlix (e.g. dl.fastdlserver.site → new12.gdflix.io/file/...)
        if (/gdflix/i.test(finalUrl)) {
          console.log(`[fastdl] redirected to GDFlix → ${finalUrl}`);
          const gdflix = require('./gdflix');
          return await gdflix.bypass(finalUrl);
        }

        if (page.status === 404 || page.status >= 400) continue;

        const body = typeof page.body === 'string' ? page.body : '';

        // 2. HTML / JS / meta-refresh redirect → GDFlix
        const gdMatch = body.match(
          /https?:\/\/[a-z0-9.-]*gdflix[a-z0-9.-]*\/(?:file|f|d)\/[a-zA-Z0-9_-]+/i
        );
        if (gdMatch && !body.includes('id="vd"') && !body.includes("id='vd'")) {
          console.log(`[fastdl] chained to GDFlix from page → ${gdMatch[0]}`);
          const gdflix = require('./gdflix');
          return await gdflix.bypass(gdMatch[0]);
        }

        // 3. Normal FastDL direct link extraction
        const found = _extractDirect(body);
        if (found) {
          html    = body;
          usedUrl = finalUrl;
          direct  = found;
          break;
        }

        if (!html && body) {
          html    = body;
          usedUrl = finalUrl;
        }
      } catch (e) {
        console.warn(`[fastdl] fetch failed (${targetUrl.slice(0, 60)}): ${e.message}`);
      }
    }

    if (!direct) {
      console.error('[fastdl] usedUrl:', usedUrl);
      console.error('[fastdl] snippet:', html.slice(0, 1500));
      throw new Error('FastDL: download URL not found in page');
    }

    const meta    = _parseMeta(html, token);
    const servers = [{
      label : 'FastDL 10Gbps',
      url   : direct,
      server: _guessServer(direct),
    }];

    return this._result(token, meta, servers, { embed_url: usedUrl });
  }
}

// ── helpers ──────────────────────────────────────────────────────────────────

function _extractDirect(html) {
  // <a id="vd" href="URL">
  const vdHref = html.match(/<a[^>]+id=["']vd["'][^>]+href=["']([^"']+)["']/i)
              || html.match(/href=["']([^"']+)["'][^>]*id=["']vd["']/i);
  if (vdHref) return _cleanUrl(vdHref[1]);

  // googleusercontent direct
  const guc = html.match(/href=["'](https:\/\/video-downloads\.googleusercontent\.com\/[^"']+)["']/i);
  if (guc) return _cleanUrl(guc[1]);

  // any googleusercontent URL in page
  const gucRaw = html.match(/(https:\/\/video-downloads\.googleusercontent\.com\/[^\s"'<>]+)/);
  if (gucRaw) return _cleanUrl(gucRaw[1]);

  // generic direct file link
  const gen = html.match(/href=["'](https?:\/\/[^"']+\.(?:mp4|mkv|avi|zip|rar|7z|pdf)(?:\?[^"']*)?)["']/i);
  if (gen) return _cleanUrl(gen[1]);

  return null;
}

function _cleanUrl(raw) {
  return String(raw || '').replace(/&amp;/g, '&').trim();
}

function _parseMeta(html, fallbackId) {
  const meta  = { filename: fallbackId };
  const title = html.match(/<title[^>]*>([^<]{3,200})<\/title>/i);
  if (title) meta.title = title[1].trim();
  return meta;
}

function _guessServer(url) {
  if (url.includes('googleusercontent'))  return 'gdrive-cdn';
  if (url.includes('drive.google'))       return 'gdrive';
  if (url.includes('pixeldrain'))         return 'pixeldrain';
  if (url.includes('r2.cloudflarestorage') || url.includes('r2.dev')) return 'r2';
  return 'direct';
}

module.exports = new FastDL();
