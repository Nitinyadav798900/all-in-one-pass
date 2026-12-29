'use strict';

const BaseSite = require('../site-base');
const { rawGet, rawPost, sleep, CookieJar } = require('../http');

/**
 * LinksDDR / Linkspoint link protector (v2.0.0)
 * Supports:
 *   - Classic LinksDDR: _csrf_token_XXXX hidden field → view-well
 *   - Linkspoint flow : js_token = btoa(Date.now()) + submit1 + 1.5s delay → view-wellx / favicon-link
 */
class LinksDDR extends BaseSite {
  constructor() {
    super();
    this.name    = 'LinksDDR';
    this.id      = 'linksddr';
    this.version = '2.0.0';
    this.domains = [
      'linksddr.com', 'linksbaba.com', 'jiolink.in', 'linkspoint.net', 'bollydrive.hair',
      'linksddr.net', 'linksddr.org', 'linksmod.top', 'linkmake.in',
    ];
  }

  extract(url) {
    const u = new URL(url);

    // /view/ID, /v/ID, /link/ID format
    let m = u.pathname.match(/\/(?:view|v|link)\/([a-zA-Z0-9_-]+)/i);
    if (m) return { id: m[1], host: u.hostname };

    // Direct root ID format (e.g. https://linkspoint.net/1508342150)
    m = u.pathname.match(/^\/([a-zA-Z0-9_-]{4,})\/?$/);
    if (m) return { id: m[1], host: u.hostname };

    throw new Error('LinksDDR: cannot extract view ID');
  }

  validate(html) {
    return {
      valid: typeof html === 'string' && (
        html.includes('_csrf_token') ||
        html.includes('js_token') ||
        html.includes('view-well') ||
        html.includes('view-wellx') ||
        html.includes('view-links') ||
        html.includes('favicon-link') ||
        html.includes('Unlock Links') ||
        html.includes('View Links')
      ),
      reason: 'Missing LinksDDR / Linkspoint page structure',
    };
  }

  async bypass(url) {
    const { id, host } = this.extract(url);
    const origin       = `https://${host}`;
    const jar          = new CookieJar();

    // ── Stage 1: GET page ─────────────────────────────────────────────
    const getPage = await rawGet(url, {
      jar,
      referer : origin + '/',
      headers : {
        'Accept'                   : 'text/html,application/xhtml+xml,*/*;q=0.8',
        'Accept-Language'          : 'en-US,en;q=0.9',
        'Upgrade-Insecure-Requests': '1',
        'Sec-Fetch-Dest'           : 'document',
        'Sec-Fetch-Mode'           : 'navigate',
        'Sec-Fetch-Site'           : 'none',
      },
      timeout: 15000,
    });

    if (getPage.status === 403) throw new Error('LinksDDR: 403 blocked');
    if (getPage.status >= 400) throw new Error(`LinksDDR: GET HTTP ${getPage.status}`);

    const getHtml  = getPage.body || '';
    const finalUrl = getPage.finalUrl || url;

    // Already unlocked check (view-well / view-wellx / view-links)
    if (_isUnlockedPage(getHtml)) {
      const early = _extractViewWell(getHtml, host);
      if (early.length > 0) {
        console.log('[linksddr] already unlocked on GET');
        return this._processLinks(id, host, getHtml, finalUrl);
      }
    }

    // ── Build form payload (supports both classic CSRF & Linkspoint js_token) ──
    const { formData, postUrl, waitMs } = _buildUnlockForm(getHtml, finalUrl);

    if ([...formData.keys()].length === 0) {
      const directLinks = _extractViewWell(getHtml, host);
      if (directLinks.length > 0) {
        console.log('[linksddr] no form fields, but links found directly');
        return this._processLinks(id, host, getHtml, finalUrl);
      }
      console.error('[linksddr] GET finalUrl:', finalUrl);
      console.error('[linksddr] GET HTML snippet:', getHtml.slice(0, 2000));
      throw new Error('LinksDDR: cannot find unlock form or token');
    }

    console.log(`[linksddr] postUrl=${postUrl} wait=${waitMs}ms fields=${[...formData.keys()].join(', ')}`);

    // Wait matching the page's timer (e.g. 1500ms+ after js_token timestamp)
    await sleep(waitMs);

    // ── Stage 2: POST → unlock ────────────────────────────────────────
    const postPage = await rawPost(postUrl, formData.toString(), {
      jar,
      referer : finalUrl,
      headers : {
        'Content-Type'             : 'application/x-www-form-urlencoded',
        'Accept'                   : 'text/html,application/xhtml+xml,*/*;q=0.8',
        'Accept-Language'          : 'en-US,en;q=0.9',
        'Origin'                   : new URL(postUrl).origin,
        'Upgrade-Insecure-Requests': '1',
        'Sec-Fetch-Dest'           : 'document',
        'Sec-Fetch-Mode'           : 'navigate',
        'Sec-Fetch-Site'           : 'same-origin',
        'Cache-Control'            : 'max-age=0',
      },
      timeout: 15000,
    });

    if (postPage.status === 403) throw new Error('LinksDDR: POST 403 blocked');
    if (postPage.status >= 400) throw new Error(`LinksDDR: POST HTTP ${postPage.status}`);

    const postHtml = postPage.body || '';

    if (!_isUnlockedPage(postHtml)) {
      const fallbackLinks = _extractViewWell(postHtml, host);
      if (fallbackLinks.length === 0) {
        console.error('[linksddr] POST response snippet:', postHtml.slice(0, 2000));
        throw new Error('LinksDDR: unlock failed — no view-well in response');
      }
    }

    return this._processLinks(id, host, postHtml, postPage.finalUrl || postUrl);
  }

  async _processLinks(id, host, html, sourceUrl) {
    const rawLinks = _extractViewWell(html, host);

    console.log(`[linksddr] id=${id} extracted ${rawLinks.length} links`);
    rawLinks.forEach(l => console.log(`  raw → [${l.type}] ${l.url}`));

    if (rawLinks.length === 0) throw new Error('LinksDDR: no links in view-well');

    const meta = _parseMeta(html, id);

    // ── Stage 3: Chain each link ──────────────────────────────────────
    const finalServers = [];
    const seen         = new Set();

    for (const link of rawLinks) {
      try {
        const chained = await _chainLink(link);
        for (const s of chained) {
          if (!s.url || seen.has(s.url)) continue;
          seen.add(s.url);
          finalServers.push(s);
        }
      } catch (e) {
        console.warn(`[linksddr] chain [${link.type}] ${link.url.slice(0, 60)}: ${e.message}`);
        if (!seen.has(link.url)) {
          seen.add(link.url);
          finalServers.push({
            label   : link.label,
            url     : link.url,
            server  : link.type,
            bypassed: false,
            via     : 'linksddr-fallback',
          });
        }
      }
      await sleep(300);
    }

    if (finalServers.length === 0) throw new Error('LinksDDR: all chains failed');

    finalServers.sort((a, b) => _priority(a.server) - _priority(b.server));

    return this._result(id, meta, finalServers, {
      source_url : sourceUrl,
      link_count : finalServers.length,
    });
  }
}

// ── Form Builder ──────────────────────────────────────────────────────────

function _isUnlockedPage(html) {
  return (
    html.includes('view-wellx') ||
    html.includes('view-well') ||
    html.includes('view-links') ||
    html.includes('alert-success') ||
    html.includes('favicon-link')
  );
}

function _buildUnlockForm(html, pageUrl) {
  const formData = new URLSearchParams();
  let postUrl    = pageUrl;
  let waitMs     = 1000;

  // Use last non-empty action if nested <form> tags exist
  const actionRe = /<form\b[^>]*\baction=["']([^"']*)["'][^>]*>/gi;
  let am;
  while ((am = actionRe.exec(html)) !== null) {
    const act = am[1].trim();
    if (act) {
      try { postUrl = new URL(act, pageUrl).href; } catch (_) {}
    }
  }

  // Scan all <input> tags (handles nested forms & any attribute order)
  const inputRe = /<input\b[^>]*>/gi;
  let im;
  while ((im = inputRe.exec(html)) !== null) {
    const tag   = im[0];
    const nameM = tag.match(/\bname=["']([^"']+)["']/i);
    const valM  = tag.match(/\bvalue=["']([^"']*)["']/i);
    const typeM = tag.match(/\btype=["']([^"']+)["']/i);
    if (!nameM) continue;

    const name = nameM[1];
    const val  = valM ? valM[1] : '';
    const type = (typeM ? typeM[1] : '').toLowerCase();

    // Linkspoint JS token: btoa(Date.now().toString())
    if (name === 'js_token' || /jsToken/i.test(tag)) {
      const jsToken = val || Buffer.from(String(Date.now())).toString('base64');
      formData.set(name, jsToken);
      waitMs = Math.max(waitMs, 1800); // > 1500ms setTimeout on page
      continue;
    }

    // Honeypot field must stay empty
    if (name === 'email_check') {
      formData.set(name, '');
      continue;
    }

    // Standard hidden / CSRF inputs
    if (type === 'hidden' || /csrf|token/i.test(name)) {
      formData.set(name, val);
    }
  }

  // Include submit button name/value (e.g. <button type="submit" name="submit1">)
  const btnRe = /<button\b[^>]*>/gi;
  let bm;
  while ((bm = btnRe.exec(html)) !== null) {
    const tag   = bm[0];
    const typeM = tag.match(/\btype=["']([^"']+)["']/i);
    const nameM = tag.match(/\bname=["']([^"']+)["']/i);
    const valM  = tag.match(/\bvalue=["']([^"']*)["']/i);
    if (nameM && (!typeM || typeM[1].toLowerCase() === 'submit')) {
      formData.set(nameM[1], valM ? valM[1] : '');
      break;
    }
  }

  // Match page setTimeout delay if present (capped safely at 5s)
  const delayM = html.match(/setTimeout\([\s\S]{0,400}?viewBtn[\s\S]{0,400}?,\s*(\d{3,5})\s*\)/i);
  if (delayM) {
    const ms = Number(delayM[1]);
    if (Number.isFinite(ms) && ms > 0) {
      waitMs = Math.min(Math.max(waitMs, ms + 300), 5000);
    }
  }

  return { formData, postUrl, waitMs };
}

// ── Chain dispatcher ──────────────────────────────────────────────────────

async function _chainLink(link) {
  const CHAINABLE = new Set([
    'hubcloud', 'hubdrive', 'multicloud', 'drivehub',
    'gdflix', 'gofile', 'pixeldrain', 'streamtape', 'voe',
    'fastdl', 'sendnow', 'drivebull',
  ]);

  if (!CHAINABLE.has(link.type)) {
    return [{
      label   : link.label,
      url     : link.url,
      server  : link.type,
      bypassed: false,
      via     : 'linksddr-direct',
    }];
  }

  const plugin = _loadPlugin(link.type);
  if (!plugin) {
    return [{
      label   : link.label,
      url     : link.url,
      server  : link.type,
      bypassed: false,
      via     : 'linksddr-noplugin',
    }];
  }

  try {
    const res = await plugin.bypass(link.url);
    if (res && res.servers && res.servers.length > 0) {
      return res.servers.map(s => ({
        ...s,
        label: `${link.label} → ${s.label || s.server}`,
        via  : `linksddr→${link.type}`,
      }));
    }
  } catch (e) {
    console.warn(`[linksddr→${link.type}] ${e.message}`);
  }

  return [{
    label   : link.label,
    url     : link.url,
    server  : link.type,
    bypassed: false,
    via     : 'linksddr-chain-failed',
  }];
}

// ── Extract links from view-well / view-wellx / favicon-link ──────────────

function _extractViewWell(html, currentHost = '') {
  const results  = [];
  const seen     = new Set();
  const selfHost = currentHost.toLowerCase().replace(/^www\./, '');

  const push = (rawUrl, customLabel = '') => {
    let url;
    try { url = new URL(rawUrl.trim()).href; } catch { return; }
    if (!url.startsWith('http') || seen.has(url)) return;

    const uHost = new URL(url).hostname.toLowerCase().replace(/^www\./, '');
    if (
      (selfHost && uHost === selfHost) ||
      uHost.includes('linksddr.') ||
      uHost.includes('linksbaba.') ||
      uHost.includes('jiolink.') ||
      uHost.includes('linkspoint.') ||
      url.includes('google.com/recaptcha') ||
      url.includes('googleapis.com') ||
      url.includes('googletagmanager.com') ||
      url.includes('cloudflareinsights') ||
      url.includes('cdnjs.cloudflare.com') ||
      url.includes('stackpath.bootstrap') ||
      url.includes('adsboosters.xyz') ||
      url.includes('gimpedbrl.com')
    ) return;

    seen.add(url);
    const type  = _guessType(url);
    const label = customLabel && !/^https?:\/\//i.test(customLabel)
      ? customLabel
      : _labelFor(url);
    results.push({ label, url, type });
  };

  let m;

  // 1. Primary (Linkspoint): <a class="favicon-link ..." href="...">Label</a>
  const favRe = /<a\b[^>]*class=["'][^"']*favicon-link[^"']*["'][^>]*href=["'](https?:\/\/[^"']{10,})["'][^>]*>([\s\S]*?)<\/a>/gi;
  while ((m = favRe.exec(html)) !== null) {
    const label = m[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    push(m[1], label);
  }

  // Reverse attr order fallback (href before class)
  if (results.length === 0) {
    const favRe2 = /<a\b[^>]*href=["'](https?:\/\/[^"']{10,})["'][^>]*class=["'][^"']*favicon-link[^"']*["'][^>]*>([\s\S]*?)<\/a>/gi;
    while ((m = favRe2.exec(html)) !== null) {
      const label = m[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      push(m[1], label);
    }
  }

  // 2. Fallback: view-wellx / view-well div
  if (results.length === 0) {
    const wellMatch = html.match(/class=["'][^"']*view-wellx?[^"']*["'][^>]*>([\s\S]*?)<\/div>/i);
    if (wellMatch) {
      const hrefRe = /href=["'](https?:\/\/[^"']{10,})["']/gi;
      while ((m = hrefRe.exec(wellMatch[1])) !== null) push(m[1]);
    }
  }

  // 3. Fallback: alert-success / view-links section
  if (results.length === 0) {
    const alertMatch = html.match(/view-links[\s\S]{0,8000}?(?=view-options|<\/section>|<footer)/i);
    if (alertMatch) {
      const hrefRe2 = /href=["'](https?:\/\/[^"']{10,})["']/gi;
      while ((m = hrefRe2.exec(alertMatch[0])) !== null) push(m[1]);
    }
  }

  // 4. Last resort: all external hrefs in body
  if (results.length === 0) {
    const bodyMatch = html.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
    if (bodyMatch) {
      const hrefRe3 = /href=["'](https?:\/\/[^"']{10,})["']/gi;
      while ((m = hrefRe3.exec(bodyMatch[1])) !== null) push(m[1]);
    }
  }

  return results;
}

// ── Plugin loader ─────────────────────────────────────────────────────────

const _pluginCache = {};
function _loadPlugin(id) {
  if (_pluginCache[id]) return _pluginCache[id];
  try {
    const p = require(`./${id}`);
    _pluginCache[id] = p;
    return p;
  } catch (e) {
    console.warn(`[linksddr] plugin ${id} not found: ${e.message}`);
    return null;
  }
}

// ── Helpers ───────────────────────────────────────────────────────────────

function _parseMeta(html, fallback) {
  const meta  = { filename: fallback };
  const title = html.match(/<title[^>]*>([^<]+)<\/title>/i);
  if (title) meta.title = title[1].replace(/View Links\s*[-|]\s*/i, '').trim();
  return meta;
}

function _labelFor(url) {
  try {
    const h = new URL(url).hostname
      .replace(/^www\./, '').replace(/^new\d+\./, '').split('.')[0];
    return h.charAt(0).toUpperCase() + h.slice(1);
  } catch { return 'Direct'; }
}

function _guessType(url) {
  const u = url.toLowerCase();
  if (u.includes('hubcloud'))                           return 'hubcloud';
  if (u.includes('hubdrive'))                           return 'hubdrive';
  if (u.includes('drivebull'))                          return 'drivebull';
  if (u.includes('multicloudlinks') ||
      u.includes('multicloud'))                         return 'multicloud';
  if (u.includes('drivehub'))                           return 'drivehub';
  if (u.includes('gdflix') || u.includes('gdlink'))    return 'gdflix';
  if (u.includes('gofile'))                             return 'gofile';
  if (u.includes('pixeldrain'))                         return 'pixeldrain';
  if (u.includes('streamtape'))                         return 'streamtape';
  if (u.includes('voe'))                                return 'voe';
  if (u.includes('mega.nz'))                            return 'mega';
  if (u.includes('drive.google'))                       return 'gdrive';
  if (u.includes('mediafire'))                          return 'mediafire';
  if (u.includes('buzzheavier'))                        return 'buzzheavier';
  if (u.includes('fuckingfast'))                        return 'fuckingfast';
  if (u.includes('1fichier'))                           return '1fichier';
  if (u.includes('fastdl'))                             return 'fastdl';
  if (u.includes('send.cm') || u.includes('send.now')) return 'sendnow';
  if (u.includes('vikingfile'))                         return 'vikingfile';
  if (u.includes('megaup'))                             return 'megaup';
  if (u.includes('multiup'))                            return 'multiup';
  if (u.includes('filepress') || u.includes('frdl'))   return 'filepress';
  if (u.includes('uploadflix'))                         return 'uploadflix';
  return 'direct';
}

function _priority(server) {
  const p = {
    r2: 0, cdn: 0,
    hubcloud: 1, multicloud: 1,
    drivehub: 2, hubdrive: 2, drivebull: 2,
    gdflix: 3, gofile: 4,
    pixeldrain: 5, gdrive: 6,
    mega: 7, mediafire: 8,
    streamtape: 9, voe: 10,
    '1fichier': 11, megaup: 12,
    vikingfile: 13, multiup: 14,
    uploadflix: 15, filepress: 16,
    direct: 50,
  };
  return p[server] ?? 30;
}

module.exports = new LinksDDR();
