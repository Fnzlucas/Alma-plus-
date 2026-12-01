// Alma Company — analyse SEO d'un site (outil d'audit en rendez-vous)
// GET /api/seo-audit?url=exemple.fr&ville=Carpentras&activite=plombier
// Lit l'accueil + quelques pages internes, robots.txt, sitemap, poids des ressources.
// Garde-fous : http(s) uniquement, adresses privées refusées, taille et délais limités.

import dns from 'node:dns/promises';
import net from 'node:net';

const UA = 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36 AlmaAudit/1.0';
const MAX_BYTES = 2_500_000;

function privateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const l = ip.toLowerCase();
  return l === '::1' || l === '::' || l.startsWith('fc') || l.startsWith('fd') || l.startsWith('fe80') ||
    (l.startsWith('::ffff:') && privateIp(l.slice(7)));
}

async function safeUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { throw new Error('Adresse invalide'); }
  if (!/^https?:$/.test(u.protocol)) throw new Error('Seules les adresses http(s) sont acceptées');
  if (u.username || u.password) throw new Error('Adresse invalide');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) throw new Error('Adresse refusée');
  const ips = net.isIP(host) ? [{ address: host }] : await dns.lookup(host, { all: true }).catch(() => { throw new Error('Domaine introuvable'); });
  if (!ips.length || ips.some(x => privateIp(x.address))) throw new Error('Adresse refusée');
  return u;
}

async function get(raw, { method = 'GET', timeout = 8000, maxRedirects = 5, max = MAX_BYTES } = {}) {
  const chain = [];
  let url = raw;
  const t0 = Date.now();
  for (let i = 0; i <= maxRedirects; i++) {
    const u = await safeUrl(url);
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeout);
    let res;
    try {
      res = await fetch(u, { method, redirect: 'manual', signal: ctl.signal, headers: { 'User-Agent': UA, 'Accept': 'text/html,application/xhtml+xml,*/*;q=0.8', 'Accept-Language': 'fr-FR,fr;q=0.9' } });
    } catch (e) { clearTimeout(timer); throw new Error(e.name === 'AbortError' ? 'Délai dépassé' : 'Site injoignable'); }
    const ttfb = Date.now() - t0;
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      clearTimeout(timer);
      chain.push({ url: u.href, status: res.status });
      url = new URL(res.headers.get('location'), u).href;
      continue;
    }
    let body = '', bytes = 0;
    if (method === 'GET' && res.body) {
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          bytes += value.length;
          if (bytes <= max) body += dec.decode(value, { stream: true });
          else { ctl.abort(); break; }
        }
      } catch { /* coupé : on garde ce qui est lu */ }
    }
    clearTimeout(timer);
    return { url: u.href, status: res.status, headers: res.headers, body, bytes: bytes || Number(res.headers.get('content-length')) || 0, ttfb, ms: Date.now() - t0, chain };
  }
  throw new Error('Trop de redirections');
}

const dec = s => (s || '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'").replace(/&nbsp;/g, ' ')
  .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n)).replace(/&[a-z]+;/gi, ' ').replace(/\s+/g, ' ').trim();
const attr = (tag, name) => { const m = tag.match(new RegExp(`\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i')); return m ? dec(m[2] ?? m[3] ?? m[4]) : null; };
const tags = (html, name) => html.match(new RegExp(`<${name}\\b[^>]*>`, 'gi')) || [];
const meta = (html, key) => { for (const t of tags(html, 'meta')) { const n = (attr(t, 'name') || attr(t, 'property') || '').toLowerCase(); if (n === key) return attr(t, 'content'); } return null; };
const text = s => dec(s.replace(/<(script|style|noscript|svg|template)\b[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' '));
const norm = s => (s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');

function parse(html, pageUrl, ville) {
  const base = new URL(pageUrl);
  const head = html.slice(0, 200000);
  const title = (head.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1];
  const canonTag = tags(head, 'link').find(t => (attr(t, 'rel') || '').toLowerCase() === 'canonical');
  const iconTag = tags(head, 'link').find(t => /icon/i.test(attr(t, 'rel') || ''));
  const h = n => (html.match(new RegExp(`<h${n}\\b[^>]*>([\\s\\S]*?)<\\/h${n}>`, 'gi')) || []).map(x => text(x)).filter(Boolean);
  const body = text(html);
  const words = body.split(/\s+/).filter(w => w.length > 1).length;
  const imgs = tags(html, 'img');
  const noAlt = imgs.filter(t => { const a = attr(t, 'alt'); return a === null || (a === '' && !/role\s*=\s*"?presentation/i.test(t)); }).length;
  const links = tags(html, 'a').map(t => attr(t, 'href')).filter(Boolean);
  const internal = new Set(), external = new Set();
  let tel = 0, mail = 0, wa = 0;
  for (const l of links) {
    if (/^tel:/i.test(l)) { tel++; continue; }
    if (/^mailto:/i.test(l)) { mail++; continue; }
    if (/wa\.me|whatsapp/i.test(l)) wa++;
    if (/^(javascript:|#)/i.test(l)) continue;
    try {
      const u = new URL(l, base); u.hash = '';
      if (!/^https?:$/.test(u.protocol)) continue;
      if (u.hostname.replace(/^www\./, '') === base.hostname.replace(/^www\./, '')) internal.add(u.href); else external.add(u.hostname);
    } catch {}
  }
  const ld = [];
  for (const m of html.matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const walk = o => { if (!o || typeof o !== 'object') return; if (Array.isArray(o)) return o.forEach(walk); if (o['@type']) [].concat(o['@type']).forEach(t => ld.push(String(t))); if (o['@graph']) walk(o['@graph']); };
      walk(JSON.parse(m[1].trim()));
    } catch { ld.push('(JSON invalide)'); }
  }
  const resources = [
    ...tags(html, 'script').map(t => attr(t, 'src')).filter(Boolean).map(s => ({ t: 'js', s })),
    ...tags(html, 'link').filter(t => /stylesheet/i.test(attr(t, 'rel') || '')).map(t => ({ t: 'css', s: attr(t, 'href') })),
    ...imgs.map(t => ({ t: 'img', s: attr(t, 'src') || attr(t, 'data-src') })).filter(x => x.s && !/^data:/.test(x.s))
  ].map(r => { try { return { t: r.t, s: new URL(r.s, base).href }; } catch { return null; } }).filter(Boolean);
  const v = norm(ville);
  const phoneText = /(?:\+33\s?|0)[1-9](?:[\s.-]?\d{2}){4}/.test(body);
  return {
    url: pageUrl,
    title: title ? dec(title) : '',
    desc: meta(head, 'description') || '',
    canonical: canonTag ? attr(canonTag, 'href') : '',
    robots: meta(head, 'robots') || '',
    lang: attr((html.match(/<html\b[^>]*>/i) || [''])[0], 'lang') || '',
    viewport: !!meta(head, 'viewport'),
    favicon: !!iconTag,
    h1: h(1).slice(0, 5), h2: h(2).length, h3: h(3).length,
    words,
    imgs: imgs.length, imgsNoAlt: noAlt,
    lazy: imgs.filter(t => /loading\s*=\s*"?lazy/i.test(t)).length,
    internal: [...internal], externalCount: external.size,
    tel, mail, wa, phoneText,
    og: { title: !!meta(head, 'og:title'), image: !!meta(head, 'og:image'), desc: !!meta(head, 'og:description') },
    ld,
    maps: /google\.[a-z.]+\/maps|maps\.google|goo\.gl\/maps|maps\.app\.goo/i.test(html),
    form: /<form\b/i.test(html),
    villeTitle: v ? norm(title).includes(v) : null,
    villeH1: v ? h(1).some(x => norm(x).includes(v)) : null,
    villeBody: v ? norm(body).includes(v) : null,
    mixed: base.protocol === 'https:' ? (html.match(/(?:src|href)\s*=\s*["']http:\/\/(?!www\.w3\.org)[^"']+\.(?:js|css|png|jpe?g|gif|webp|svg)/gi) || []).length : 0,
    resources,
    socials: ['facebook.com', 'instagram.com', 'tiktok.com', 'linkedin.com', 'youtube.com'].filter(s => [...external].some(e => e.includes(s.split('.')[0])))
  };
}

function guess(html) {
  const head = html.slice(0, 200000);
  let nom = '', ville = '', cp = '';
  for (const m of html.matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const walk = o => { if (!o || typeof o !== 'object') return; if (Array.isArray(o)) return o.forEach(walk);
        const t = [].concat(o['@type'] || []).join(' ');
        if (!nom && o.name && t && !/WebSite|WebPage|Breadcrumb|ImageObject|Person|ListItem|Offer|Product|Article|SearchAction|Review|Rating|Place|PostalAddress|SiteNavigation|Video|FAQ|Question|Answer|Event|Car|Vehicle/i.test(t)) nom = String(o.name);
        const a = o.address; if (a && typeof a === 'object' && !ville) { const x = Array.isArray(a) ? a[0] : a; if (x && x.addressLocality) { ville = String(x.addressLocality); cp = String(x.postalCode || ''); } }
        Object.values(o).forEach(v => typeof v === 'object' && walk(v)); };
      walk(JSON.parse(m[1].trim()));
    } catch {}
  }
  const title = dec((head.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '');
  if (!nom) nom = meta(head, 'og:site_name') || '';
  const parts = title.split(/\s[|\-–—:•·]\s|\s\|\s?|\s-\s/).map(x => x.trim()).filter(Boolean);
  if (!nom && parts.length) nom = parts.length > 1 ? parts.reduce((a, b) => a.length <= b.length ? a : b) : parts[0];
  if (!ville) {
    const m = text(html).match(/\b(\d{5})\s+((?:(?:[A-ZÀ-Ý][A-Za-zÀ-ÿ'’]*|sur|en|de|du|la|le|les|lès|lez|d'|l')[\s\-]?){1,5})/);
    if (m) {
      const ws = [];
      for (const w of m[2].trim().split(/(?<=[\s\-])/)) { if (/^(France|T[ée]l|Tel|Email|Mail|Horaires|Ouvert|Lundi|Mardi|Contact|SIRET|RCS|Fax|Port|Mob)/i.test(w.trim())) break; ws.push(w); }
      ville = ws.join('').replace(/[\s\-]+(sur|en|de|du|la|le|les|lès|lez)?$/i, '').trim(); cp = m[1];
    }
  }
  if (/^(accueil|home|bienvenue|index|page d'accueil)$/i.test(nom.trim())) nom = '';
  if (nom && nom === nom.toUpperCase()) nom = nom.toLowerCase().replace(/(^|[\s\-'])\p{L}/gu, c => c.toUpperCase());
  ville = ville.replace(/\s*cedex.*$/i, '').trim();
  ville = ville && ville === ville.toUpperCase() ? ville.toLowerCase().replace(/(^|[\s\-'])\p{L}/gu, c => c.toUpperCase()) : ville;
  // activité : ce qui reste du titre sans le nom, la ville ni le code postal
  const n = norm(nom), v = norm(ville);
  let act = parts.filter(p => norm(p) !== n).join(' ') || meta(head, 'description') || '';
  act = act.replace(/\(\d{2,5}\)|\b\d{5}\b/g, ' ');
  let words = act.split(/\s+/).filter(w => w && !n.split(' ').includes(norm(w)) && norm(w) !== v && !v.split(/[\s\-]/).includes(norm(w)) && !/^(a|à|au|en|de|du|des|la|le|les|et|sur|pour|votre|vos|nos|bienvenue|accueil|site|officiel|the|and)$/i.test(w));
  act = words.slice(0, 4).join(' ').replace(/[,.;:!]+$/, '').toLowerCase();
  return { nom: nom.slice(0, 60), ville: ville.slice(0, 40), cp, act: act.slice(0, 50) };
}

function detect(html, headers) {
  const h = html.slice(0, 400000);
  const cms = /wp-content|wp-includes/i.test(h) ? 'WordPress' : /static\.wixstatic|wix\.com/i.test(h) ? 'Wix' : /cdn\.shopify|Shopify\.theme/i.test(h) ? 'Shopify'
    : /squarespace/i.test(h) ? 'Squarespace' : /webflow/i.test(h) ? 'Webflow' : /jimdo/i.test(h) ? 'Jimdo' : /prestashop/i.test(h) ? 'PrestaShop'
    : /duda|dudamobile|multiscreensite/i.test(h) ? 'Duda' : /pagesjaunes|solocal/i.test(h) ? 'Solocal / PagesJaunes' : /_next\/static/.test(h) ? 'Next.js' : '';
  return {
    cms,
    ga4: /gtag\/js\?id=G-|googletagmanager\.com\/gtag/i.test(h),
    gtm: /googletagmanager\.com\/gtm\.js|GTM-[A-Z0-9]+/.test(h),
    cookies: /tarteaucitron|axeptio|cookiebot|didomi|onetrust|complianz|cookie-law|cookieyes|iubenda/i.test(h),
    server: headers.get('server') || '',
    compression: headers.get('content-encoding') || '',
    hsts: !!headers.get('strict-transport-security')
  };
}

const pick = (links, home) => {
  const score = u => { const p = norm(new URL(u).pathname); if (p === '/' || p === norm(new URL(home).pathname)) return -1; if (/\.(pdf|jpe?g|png|webp|zip|docx?)$/.test(p)) return -1;
    return (/contact/.test(p) ? 9 : 0) + (/service|prestation|offre|nos-|tarif|activite|depann|reparation|menu|carte/.test(p) ? 6 : 0) + (/propos|qui-sommes|entreprise|societe/.test(p) ? 4 : 0) - (/mention|cgv|cgu|politique|privacy|cookie|login|panier|cart|account|tag\/|category\//.test(p) ? 10 : 0) - p.split('/').length * .3; };
  return links.map(u => ({ u, s: score(u) })).filter(x => x.s >= 0).sort((a, b) => b.s - a.s).slice(0, 5).map(x => x.u);
};


export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') return res.status(200).end();
  const q = req.query || {};
  let raw = String(q.url || '').trim();
  let ville = String(q.ville || '').slice(0, 80);
  if (!raw) return res.status(400).json({ error: 'Adresse du site manquante' });
  if (!/^https?:\/\//i.test(raw)) raw = 'https://' + raw;

  const out = { input: raw, at: new Date().toISOString() };
  try {
    let home;
    try { home = await get(raw, { timeout: 12000 }); }
    catch (e) { if (raw.startsWith('https://')) home = await get(raw.replace('https://', 'http://'), { timeout: 12000 }); else throw e; }
    out.finalUrl = home.url; out.status = home.status; out.redirects = home.chain; out.ttfb = home.ttfb; out.htmlBytes = home.bytes; out.loadMs = home.ms;
    out.https = home.url.startsWith('https://');
    if (home.status >= 400) return res.status(200).json({ ...out, error: `Le site répond avec une erreur ${home.status}` });
    out.guess = guess(home.body);
    if (!out.guess.ville) {
      // la ville est souvent seulement sur la page contact
      const c = (home.body.match(/href\s*=\s*["']([^"']*contact[^"']*)["']/i) || [])[1];
      if (c) { try { const cp = await get(new URL(c, home.url).href, { timeout: 6000 }); const g2 = guess(cp.body); if (g2.ville) { out.guess.ville = g2.ville; out.guess.cp = g2.cp; } } catch {} }
    }
    if (!out.guess.ville) { const m = out.guess.act.match(/\b([a-zà-ÿ][a-zà-ÿ\-]{3,})$/i); /* dernier mot du titre, souvent la ville */ if (m && /\(\d{2}\)/.test(home.body.slice(0, 5000))) out.guess.ville = m[1][0].toUpperCase() + m[1].slice(1); }
    if (out.guess.ville) { const v = norm(out.guess.ville); out.guess.act = out.guess.act.split(' ').filter(w => !v.split(/[\s\-]/).includes(norm(w))).join(' '); }
    if (!ville) ville = out.guess.ville;
    out.villeUsed = ville;
    const homeP = parse(home.body, home.url, ville);
    out.tech = detect(home.body, home.headers);
    const origin = new URL(home.url).origin;

    const [httpRedir, robots, pages, weight] = await Promise.all([
      // http -> https ?
      out.https ? get('http://' + new URL(home.url).host + '/', { method: 'HEAD', timeout: 6000 }).then(r => r.url.startsWith('https://')).catch(() => null) : Promise.resolve(false),
      // robots + sitemap
      (async () => {
        const r = await get(origin + '/robots.txt', { timeout: 6000, max: 200000 }).catch(() => null);
        const ok = r && r.status === 200 && !/<html/i.test(r.body.slice(0, 500));
        const txt = ok ? r.body : '';
        const sitemaps = [...txt.matchAll(/^\s*sitemap:\s*(\S+)/gim)].map(m => m[1]);
        const disallowAll = /user-agent:\s*\*[\s\S]*?^\s*disallow:\s*\/\s*$/im.test(txt);
        let sm = null;
        for (const s of [...sitemaps, origin + '/sitemap.xml', origin + '/sitemap_index.xml', origin + '/wp-sitemap.xml'].slice(0, 4)) {
          const x = await get(s, { timeout: 6000, max: 1500000 }).catch(() => null);
          if (x && x.status === 200 && /<(urlset|sitemapindex)/i.test(x.body)) { sm = { url: x.url, urls: (x.body.match(/<loc>/gi) || []).length, index: /<sitemapindex/i.test(x.body) }; break; }
        }
        return { exists: ok, disallowAll, sitemap: sm };
      })(),
      // pages internes
      Promise.all(pick(homeP.internal, home.url).map(u => get(u, { timeout: 7000 }).then(p => {
        const d = p.status < 400 && /html/i.test(p.headers.get('content-type') || 'html') ? parse(p.body, p.url, ville) : null;
        if (d) { delete d.internal; delete d.resources; }
        return { url: u, status: p.status, ms: p.ms, ...(d || {}) };
      }).catch(e => ({ url: u, status: 0, error: e.message })))),
      // poids des ressources de l'accueil (HEAD, 20 max)
      (async () => {
        const list = homeP.resources.slice(0, 20);
        const r = await Promise.all(list.map(x => get(x.s, { method: 'HEAD', timeout: 5000 }).then(h => ({ t: x.t, b: Number(h.headers.get('content-length')) || 0 })).catch(() => ({ t: x.t, b: 0 }))));
        const by = { js: 0, css: 0, img: 0 }; r.forEach(x => by[x.t] += x.b);
        return { counted: r.length, total: homeP.resources.length, bytes: by, biggestImg: Math.max(0, ...r.filter(x => x.t === 'img').map(x => x.b)) };
      })()
    ]);
    out.httpToHttps = httpRedir;
    out.robots = robots;
    out.pages = pages;
    out.weight = weight;
    out.counts = { js: homeP.resources.filter(r => r.t === 'js').length, css: homeP.resources.filter(r => r.t === 'css').length };
    out.internalCount = homeP.internal.length;
    delete homeP.resources; delete homeP.internal;
    out.home = homeP;
    res.status(200).json(out);
  } catch (e) {
    res.status(200).json({ ...out, error: e.message || 'Analyse impossible' });
  }
}
