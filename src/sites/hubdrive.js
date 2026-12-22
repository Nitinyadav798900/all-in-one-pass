'use strict';

const BaseSite = require('../site-base');
const { rawGet, rawPost, sleep, CookieJar } = require('../http');

class HubDrive extends BaseSite {
  constructor() {
    super();
    this.name    = 'HubDrive';
    this.id      = 'hubdrive';
    this.version = '2.0.0';
    this.domains = [
      'hubdrive.blog',
      'hubdrive.me',
      'hubdrive.in',
      'hubdrive.xyz',
      'hubdrive.cc',
    ];
  }

  extract(url) {
    const u = new URL(url);
    const m = u.pathname.match(/\/file\/(\d+)/i)
           || u.pathname.match(/\/f\/(\d+)/i)
           || u.pathname.match(/\/(\d{6,})/);
    if (!m) throw new Error('HubDrive: cannot extract file ID');
    return { id: m[1], host: u.hostname };
  }

  validate(html) {
    return {
      valid: /down-id|hubcloud|Direct\/Instant|GDrive/i.test(html || ''),
      reason: 'Missing HubDrive structure',
    };
  }

  async bypass(url) {
    const { id, host } = this.extract(url);
    const jar     = new CookieJar();
    const pageUrl = `https://${host}/file/${id}`;

    // ── Stage 1: file page ────────────────────────────────────────────
    const page = await rawGet(pageUrl, {
      jar,
      referer: 'https://www.google.com/',
      headers: {
        Accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
        'Upgrade-Insecure-Requests': '1',
      },
      timeout: 20000,
    });

    if (page.status >= 400) throw new Error(`HubDrive: HTTP ${page.status}`);
    const html = page.body || '';
    const meta = _parseMeta(html, id);

    // ── Stage 2: links from HTML (HubCloud / Telegram / etc.) ─────────
    const fromHtml = _parseHtmlLinks(html);

    // ── Stage 3: try AJAX direct-download (optional, often 408) ────────
    let fromAjax = [];
    try {
      fromAjax = await _tryAjax(host, id, jar, pageUrl);
    } catch (e) {
      console.warn('[hubdrive] ajax:', e.message);
    }

    // merge
    const intermediate = [];
    const seen = new Set();
    for (const l of [...fromAjax, ...fromHtml]) {
      if (!l.url || seen.has(l.url)) continue;
      seen.add(l.url);
      intermediate.push(l);
    }

    if (intermediate.length === 0) {
      throw new Error('HubDrive: koi bhi download link nahi mila');
    }

    console.log(`[hubdrive] intermediate: ${intermediate.length}`);
    intermediate.forEach((l) => console.log(`  → [${l.server}] ${l.url.slice(0, 80)}`));

    // ── Stage 4: chain via orchestrator (hubcloud etc.) ────────────────
    const orchestrator = require('../orchestrator');
    const registry     = require('../registry');

    const finalServers = [];
    const seenFinal = new Set();
    const add = (s) => {
      if (!s?.url || seenFinal.has(s.url)) return;
      seenFinal.add(s.url);
      finalServers.push(s);
    };

    for (const link of intermediate) {
      const plugin = registry.match(link.url);
      if (plugin && plugin.id !== 'hubdrive') {
        console.log(`[hubdrive] → chain [${plugin.id}]: ${link.url.slice(0, 70)}`);
        try {
          const result = await orchestrator.bypass(link.url, { skipCache: true });
          if (result?.servers?.length) {
            result.servers.forEach((s) =>
              add({
                ...s,
                via: `hubdrive→${plugin.id}`,
                source_label: link.label,
                source_url: link.url,
              })
            );
            await sleep(400);
            continue;
          }
        } catch (e) {
          console.warn(`[hubdrive] chain failed [${plugin.id}]: ${e.message}`);
        }
      }

      // keep intermediate
      add({
        label: link.label,
        url: link.url,
        server: link.server,
        bypassed: !!link.bypassed,
        via: link.via || 'hubdrive',
      });
    }

    if (finalServers.length === 0) {
      throw new Error('HubDrive: koi bhi download link nahi mila');
    }

    finalServers.sort((a, b) => _priority(a.server) - _priority(b.server));
    return this._result(id, meta, finalServers, {
      intermediate_count: intermediate.length,
      final_count: finalServers.length,
    });
  }
}

// ── helpers ───────────────────────────────────────────────────────────────

function _parseMeta(html, fallbackId) {
  const meta = { filename: fallbackId };
  const title = html.match(/<title[^>]*>([^<]{3,200})<\/title>/i);
  if (title) meta.title = title[1].trim();

  // common filename patterns on hubdrive
  const fn =
    html.match(/File\s*Name[^<]*<\/t[dh]>\s*<t[dh][^>]*>\s*([^<]{3,200})/i) ||
    html.match(/card-header[^>]*>\s*([^<\n]{5,200})/i) ||
    html.match(/<h[1-4][^>]*>\s*([^<]{5,200}?)\s*<\/h[1-4]>/i);
  if (fn) meta.filename = fn[1].replace(/\s+/g, ' ').trim();

  const sz = html.match(/(\d+(?:\.\d+)?\s*(?:KB|MB|GB|TB))/i);
  if (sz) meta.size = sz[1];

  return meta;
}

function _parseHtmlLinks(html) {
  const links = [];
  const seen = new Set();
  const push = (label, url, server) => {
    url = (url || '').replace(/&amp;/g, '&').trim();
    if (!url.startsWith('http') || seen.has(url)) return;
    if (/hubdrive\.|snvhost|fontawesome|googleapis|adsboost|googletag/i.test(url)
        && !/hubcloud|tg\/go/i.test(url)) return;
    seen.add(url);
    links.push({ label, url, server });
  };

  const aRe = /<a\s[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = aRe.exec(html)) !== null) {
    const href = m[1];
    const text = m[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

    if (/hubcloud\.[a-z]+\/(?:box|drive|video|d)\//i.test(href)) {
      push(text.includes('HubCloud') ? 'HubCloud Server' : 'HubCloud', href, 'hubcloud');
      continue;
    }
    if (/hubcloud\.[a-z]+\/tg\/go/i.test(href) || /Telegram/i.test(text)) {
      if (/\/tg\/go/i.test(href)) push('Telegram', href, 'telegram');
      continue;
    }
    if (/drive\.google\.com/i.test(href)) {
      push('Google Drive', href, 'gdrive');
      continue;
    }
    if (/pixeldrain\./i.test(href)) {
      push('PixelDrain', href, 'pixeldrain');
      continue;
    }
  }

  // bare hubcloud URLs
  const bare = html.match(/https?:\/\/hubcloud\.[a-z]+\/(?:box|drive|video|d)\/[a-z0-9_-]+/gi) || [];
  for (const u of bare) push('HubCloud Server', u, 'hubcloud');

  return links;
}

async function _tryAjax(host, id, jar, referer) {
  const out = [];
  const endpoints = [
    { ajax: 'direct-download', label: 'Direct/Instant' },
    { ajax: 'download', label: 'HubDrive Download' },
  ];

  // site JS waits ~5s before POST — short wait helps sometimes
  await sleep(1500);

  for (const ep of endpoints) {
    try {
      const r = await rawPost(
        `https://${host}/ajax.php?ajax=${ep.ajax}`,
        { id: String(id) },
        {
          jar,
          referer,
          headers: {
            Accept: 'application/json, text/javascript, */*; q=0.01',
            'X-Requested-With': 'XMLHttpRequest',
            Origin: `https://${host}`,
            'X-Tz': _tzHeader(),
          },
          timeout: 20000,
        }
      );

      const body = r.body || '';
      let json = null;
      try { json = JSON.parse(body); } catch (_) {}

      if (!json) {
        // maybe raw URL in body
        const m = body.match(/https?:\/\/[^\s"'<>]+/);
        if (m) out.push({ label: ep.label, url: m[0], server: _guess(m[0]), bypassed: true, via: 'hubdrive-ajax' });
        continue;
      }

      console.log(`[hubdrive] ajax ${ep.ajax}:`, json.code, json.title || json.file || '');

      if (String(json.code) !== '200') continue;

      // res.data shapes vary
      const data = json.data;
      if (typeof data === 'string' && data.startsWith('http')) {
        out.push({ label: ep.label, url: data, server: _guess(data), bypassed: true, via: 'hubdrive-ajax' });
      } else if (data && typeof data === 'object') {
        const candidates = [
          data.url, data.link, data.download, data.direct,
          data.file, data.href,
        ].filter(Boolean);
        if (Array.isArray(data)) {
          for (const item of data) {
            const u = typeof item === 'string' ? item : (item?.url || item?.link);
            if (u) candidates.push(u);
          }
        }
        for (const u of candidates) {
          if (typeof u === 'string' && u.startsWith('http')) {
            out.push({ label: ep.label, url: u, server: _guess(u), bypassed: true, via: 'hubdrive-ajax' });
          }
        }
      }
    } catch (e) {
      console.warn(`[hubdrive] ajax ${ep.ajax} error:`, e.message);
    }
  }

  return out;
}

function _tzHeader() {
  try {
    const o = -new Date().getTimezoneOffset();
    const m = Math.abs(o);
    return `${o < 0 ? '-' : '+'}${Math.floor(m / 60)}.${String(m % 60).padStart(2, '0')}`;
  } catch (_) {
    return '+5.30';
  }
}

function _guess(url) {
  const u = (url || '').toLowerCase();
  if (u.includes('hubcloud')) return 'hubcloud';
  if (u.includes('drive.google')) return 'gdrive';
  if (u.includes('pixeldrain')) return 'pixeldrain';
  if (u.includes('/tg/')) return 'telegram';
  if (u.includes('r2.cloudflare')) return 'r2';
  return 'direct';
}

function _priority(server) {
  const p = {
    r2: 0, t3: 0, hubcloud: 1, workers: 2, tbox: 3,
    pixeldrain: 4, gdrive: 5, gofile: 6, telegram: 9, direct: 10,
  };
  return p[server] ?? 50;
}

module.exports = new HubDrive();
