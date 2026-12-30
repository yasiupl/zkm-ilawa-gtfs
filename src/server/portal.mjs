// Portal danych wydawcy (`/`), strona przewoźnika (`/<slug>/`), dokumentacja (`/<slug>/docs/`)
// i opis interfejsu (`/<slug>/openapi.yaml`).
//
// Marka, adresy, licencja, barwy i logo pochodzą wyłącznie z `brand.json`, `instance.json`
// i profilu przewoźnika (zasada 13). Strony składamy po stronie serwera, bez zasobów
// z zewnątrz. Dokumentacja i opis interfejsu są po polsku i po angielsku (`?lang=pl|en`,
// domyślnie język wydawcy); pokazuje je Swagger UI z plików w `public/`. Bez skryptów zostaje
// lista ścieżek z tego samego opisu, więc żadna nie może zniknąć.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { VERSION, PROGRAM } from '../version.mjs';
import { assetUrl } from './assets.mjs';
import { attribution } from './views.mjs';
import { deprecationValue } from './compat.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** Szablon opisu w każdym języku; ten sam zestaw ścieżek i pól sprawdza test. */
export const OPENAPI_TEMPLATES = Object.freeze({ pl: path.join(HERE, 'openapi.yaml'), en: path.join(HERE, 'openapi.en.yaml') });

/** Barwa odnośników, gdy marka jej nie podaje: czytelna na jasnym tle (sprawdza test kontrastu). */
export const DEFAULT_LINK = '#3f6d93';

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** Tekst z `kodem` w odwrotnych apostrofach → HTML. */
const rich = (s) => esc(s).replace(/`([^`]+)`/g, '<code>$1</code>');

/**
 * Podstawienia w szablonie: wartość wstawiamy z ucieczkami jak w napisie JSON — ucieczki JSON
 * są podzbiorem ucieczek napisu YAML w cudzysłowie, więc cudzysłów w nazwie wydawcy
 * nie rozbije opisu.
 */
export function fillTemplate(text, vars) {
  return text.replace(/\{\{(\w+)\}\}/g, (whole, key) => (Object.hasOwn(vars, key) ? JSON.stringify(String(vars[key])).slice(1, -1) : whole));
}

/**
 * Operacje z sekcji `paths` opisu: ścieżka, metoda, opis, oznaczenie wycofania, parametry.
 * Czyta wyłącznie postać, w jakiej jest napisany szablon (pola w jednym wierszu,
 * w cudzysłowie) — serwer nie ma parsera YAML, a test sprawdza zgodność z prawdziwym.
 */
export function scanOpenapi(text) {
  const ops = [];
  let inPaths = false;
  let currentPath = null;
  let op = null;
  let inParams = false;
  for (const line of text.split('\n')) {
    if (/^\S/.test(line)) {
      inPaths = /^paths:\s*$/.test(line);
      currentPath = null;
      op = null;
      continue;
    }
    if (!inPaths) continue;
    let m;
    if ((m = /^ {2}(\/\S*):\s*$/.exec(line))) {
      currentPath = m[1];
      op = null;
      continue;
    }
    if ((m = /^ {4}(get|post|put|patch|delete|head|options):\s*$/.exec(line)) && currentPath) {
      op = { path: currentPath, method: m[1], summary: '', description: '', deprecated: false, tags: [], params: [] };
      ops.push(op);
      inParams = false;
      continue;
    }
    if (!op) continue;
    if ((m = /^ {6}(\w+):/.exec(line))) {
      inParams = m[1] === 'parameters';
      const value = line.slice(m[0].length).trim();
      if (m[1] === 'summary') op.summary = JSON.parse(value);
      else if (m[1] === 'description') op.description = JSON.parse(value);
      else if (m[1] === 'deprecated') op.deprecated = value === 'true';
      else if (m[1] === 'tags') op.tags = value.replace(/^\[|\]$/g, '').split(',').map((s) => s.trim()).filter(Boolean);
      continue;
    }
    if (!inParams) continue;
    if ((m = /^ {8}- name: (\S+)\s*$/.exec(line))) op.params.push({ name: m[1], in: null, required: false, description: '' });
    else if (op.params.length && (m = /^ {10}(in|required|description):\s*(.*)$/.exec(line))) {
      const p = op.params.at(-1);
      if (m[1] === 'in') p.in = m[2].trim();
      else if (m[1] === 'required') p.required = m[2].trim() === 'true';
      else p.description = JSON.parse(m[2].trim());
    }
  }
  return ops;
}

/**
 * Usuwa z opisu ścieżki wyłączonych nakładek (SIRI-Lite, NeTEx): serwer ich wtedy nie obsługuje,
 * więc opis i /docs/ też ich nie pokazują. Blok ścieżki to wiersz `  /ścieżka:` i wszystko głębiej.
 */
export function dropPaths(text, drop) {
  const out = [];
  let inPaths = false;
  let skipping = false;
  for (const line of text.split('\n')) {
    if (/^\S/.test(line)) {
      inPaths = /^paths:\s*$/.test(line);
      skipping = false;
    } else if (inPaths && /^ {2}\S/.test(line)) {
      const m = /^ {2}(\/[^:\s]*):\s*$/.exec(line);
      skipping = Boolean(m && drop(m[1]));
    }
    if (!skipping) out.push(line);
  }
  return out.join('\n');
}

/** Czy ścieżka należy do nakładki wyłączonej w konfiguracji instancji. */
export const disabledOverlay = (modules) => (p) => (!modules?.siri && p.startsWith('/siri/')) || (!modules?.netex && /^\/netex\.(zip|xml)$/.test(p));

export function createPortal({ cfg }) {
  const brand = cfg.brand;
  // Komentarz nagłówkowy szablonu (instrukcja dla piszących szablon) nie trafia do odbiorcy.
  const templates = Object.fromEntries(Object.entries(OPENAPI_TEMPLATES).map(([l, file]) => [l, fs.readFileSync(file, 'utf8').replace(/^(?:#[^\n]*\n)+/, '')]));

  /** Język opisu: z zapytania, inaczej język wydawcy, a gdy nie ma w nim opisu — angielski. */
  const langOf = (asked) => [asked, brand.lang].find((l) => Object.hasOwn(templates, l ?? '')) ?? 'en';

  /** Atrybucja w `brand.json` jest w języku wydawcy; w drugim języku składamy ją z nazw. */
  const attributionIn = (op, lang) => (lang === brand.lang || lang !== 'en' ? attribution(brand, op.profile) : `Published by ${brand.name} from public data of ${op.profile.attribution?.name ?? op.profile.agency.name}.${brand.official ? '' : ' This is an unofficial compilation.'}`);

  function vars(op, lang) {
    return {
      public_url: cfg.instance.public_url,
      slug: op.slug,
      publisher: brand.name,
      contact_url: brand.contact_url,
      license_url: brand.license.url,
      license_name: lang === brand.lang ? brand.license.name : brand.license.id,
      operator_name: op.profile.agency.name,
      version: VERSION,
      sunset: cfg.instance.sunset,
      attribution: attributionIn(op, lang),
      deprecation: deprecationValue(),
    };
  }

  /** `openapi.yaml` przewoźnika — szablon z podstawieniami; wynik pamięta serwer. */
  const openapiText = (op, lang = langOf()) => dropPaths(fillTemplate(templates[lang], vars(op, lang)), disabledOverlay(cfg.instance.modules));

  const logo = () => {
    const l = brand.portal.logo;
    if (l.file) return `<img src="/assets/logo" alt="${esc(l.alt)}" height="36">`;
    return `<span class="logo-text">${esc(l.text_before ?? '')}<span>${esc(l.text_after ?? '')}</span></span>`;
  };

  const LABELS = {
    pl: { data: 'Dane', nav: 'Serwis danych', contact: 'kontakt', license: 'Licencja opracowania' },
    en: { data: 'Data', nav: 'Data service', contact: 'contact', license: 'Licence' },
  };

  /** Wspólna oprawa. `tagline` — dopisek przy logo, `nav` — pozycje menu, `foot` — pierwszy wiersz stopki. */
  function layout({ title, body, lang = brand.lang, tagline = '', nav = [], button = null, foot = '', head = '', wide = false }) {
    const c = brand.portal.colors;
    const l = LABELS[lang] ?? LABELS.en;
    const items = nav.map((n) => `<a href="${esc(n.url)}"${n.current ? ' aria-current="page"' : ''}${n.lang ? ` lang="${n.lang}" hreflang="${n.lang}"` : ''}>${esc(n.label)}</a>`).join('');
    return `<!doctype html>
<html lang="${esc(lang)}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
${head}<link rel="stylesheet" href="${assetUrl('portal.css')}">
<style>:root{--bg:${c.background};--accent:${c.accent};--paper:${c.paper};--text:${c.text};--muted:${c.muted ?? c.text};--link:${c.link ?? DEFAULT_LINK}}</style>
</head>
<body>
<header class="top"><div class="wrap">
<a class="logo" href="/">${logo()}</a>
${tagline ? `<span class="tagline">${tagline}</span>` : ''}
<nav aria-label="${esc(l.nav)}">${items}${button ? `<a class="btn" href="${esc(button.url)}">${esc(button.label)}</a>` : ''}</nav>
</div></header>
<main${wide ? ' class="wide"' : ''}>
${body}
</main>
<footer>
${foot}<p>${esc(brand.full_name ?? brand.name)} · <a href="${esc(brand.url)}">${esc(brand.url)}</a> · <a href="${esc(brand.contact_url)}">${l.contact}</a></p>
<p>${l.license}: <a href="${esc(brand.license.url)}" rel="license">${esc(lang === brand.lang ? brand.license.name : brand.license.id)}</a>.</p>
<p class="muted">${esc(PROGRAM)}</p>
</footer>
</body>
</html>
`;
  }

  const notice = () => (brand.official ? '' : `<p class="notice">${esc(brand.texts.unofficial_note)}</p>`);

  /** Menu portalu: strony serwisu danych i odnośniki wydawcy. */
  const portalNav = (slug, current) => [
    { label: LABELS[brand.lang]?.data ?? LABELS.en.data, url: '/', current },
    { label: 'API', url: `/${slug}/docs/` },
    ...brand.portal.links,
  ];

  /** Odnośniki ścieżek przewoźnika — wspólne dla portalu i strony przewoźnika. */
  function pathList(op) {
    const base = `/${op.slug}`;
    const m = cfg.instance.modules;
    const item = (href, label, note) => `<li><a href="${base}/${href}"><code>${esc(`${base}/${href}`)}</code></a> — ${esc(label)}${note ? ` <span class="muted">${esc(note)}</span>` : ''}</li>`;
    const core = [
      item('gtfs/static.zip', 'rozkład GTFS, bieżące wydanie'),
      item('gtfs/releases.json', 'wszystkie wydania, niezmienne'),
      item('gtfs-rt/vehicle-positions.pb', 'GTFS Realtime: pozycje pojazdów'),
      item('gtfs-rt/trip-updates.pb', 'GTFS Realtime: odchyłki kursów'),
      item('gtfs-rt/alerts.pb', 'GTFS Realtime: komunikaty'),
      item('gtfs-rt/archive', 'archiwum RT'),
    ];
    const overlays = [
      ...(m.siri ? [item('siri/vehicle-monitoring', 'SIRI-Lite: pojazdy'), item('siri/stop-monitoring', 'SIRI-Lite: odjazdy ze słupka', 'parametr MonitoringRef')] : []),
      ...(m.netex ? [item('netex.zip', 'NeTEx, profil minimalny')] : []),
      item('stops.geojson', 'słupki (GeoJSON)'),
      item('routes.geojson', 'przebiegi wariantów (GeoJSON)'),
    ];
    const api = [
      item('v1/variants', 'linie i warianty z liczbą kursów'),
      item('v1/trip-register', 'rejestr kursów'),
      item('v1/vehicles', 'pojazdy z pozycją GPS'),
      item('v1/history/days', 'punktualność dób'),
      item('reports/build.json', 'raport budowy'),
      item('status', 'stan'),
    ];
    return `<h3>Rdzeń</h3><ul class="paths">${core.join('')}</ul>
<h3>Nakładki</h3><ul class="paths">${overlays.join('')}</ul>
<h3>Własne API (nieoficjalne)</h3><ul class="paths">${api.join('')}</ul>
<p><a href="${base}/docs/">Dokumentacja wszystkich ścieżek</a> · <a href="${base}/openapi.yaml">openapi.yaml</a></p>`;
  }

  const releaseLine = (op) => (op.release
    ? `<p>Bieżące wydanie: <code>${esc(op.release.name)}</code>${op.release.feedVersion ? `, feed_version <code>${esc(op.release.feedVersion)}</code>` : ''}.</p>`
    : '<p class="warn">Brak wczytanego wydania rozkładu.</p>');

  /** Portal wydawcy: wszyscy przewoźnicy instancji. */
  function portalHtml(operators) {
    const cards = [...operators.values()].map((op) => `<section class="card">
<h2><a href="/${op.slug}/">${esc(op.profile.agency.name)}</a></h2>
${releaseLine(op)}
<p class="muted">${esc(attribution(brand, op.profile))}</p>
${pathList(op)}
</section>`).join('\n');
    return layout({
      title: brand.portal.title,
      nav: portalNav(cfg.instance.default_operator, true),
      body: `${notice()}<h1>${esc(brand.portal.title)}</h1>
${brand.portal.description ? `<p class="lead">${esc(brand.portal.description)}</p>` : ''}
${cards}
<section class="card"><h2>Instancja</h2><ul class="paths">
<li><a href="/status"><code>/status</code></a> — stan wszystkich przewoźników</li>
<li><a href="/metrics"><code>/metrics</code></a> — metryki (Prometheus)</li>
</ul></section>`,
    });
  }

  /** Strona przewoźnika `/<slug>/`. */
  function operatorHtml(op) {
    return layout({
      title: `${op.profile.agency.name} — ${brand.name}`,
      nav: portalNav(op.slug, false),
      body: `${notice()}<h1>${esc(op.profile.agency.name)}</h1>
${releaseLine(op)}
<p class="muted">${esc(attribution(brand, op.profile))}</p>
<section class="card">${pathList(op)}</section>`,
    });
  }

  const DOCS = {
    pl: { title: 'dokumentacja API', tagline: 'rozkład i dane bieżące', status: 'Stan', back: 'Wróć do', other: 'English', base: 'Adres bazowy', spec: 'Opis OpenAPI 3.1', required: 'wymagany', deprecated: 'wycofywana' },
    en: { title: 'API documentation', tagline: 'timetable and live data', status: 'Status', back: 'Back to', other: 'Polski', base: 'Base address', spec: 'OpenAPI 3.1 description', required: 'required', deprecated: 'deprecated' },
  };

  /** Lista operacji z `openapi.yaml` w samym HTML — widoczna, gdy przeglądarka nie uruchamia skryptów. */
  function staticList(op, lang) {
    const base = `/${op.slug}`;
    const l = DOCS[lang];
    const groups = new Map();
    for (const o of scanOpenapi(openapiText(op, lang))) {
      const tag = o.tags[0] ?? 'other';
      if (!groups.has(tag)) groups.set(tag, []);
      groups.get(tag).push(o);
    }
    const operation = (o) => {
      const linkable = o.method === 'get' && !o.path.includes('{');
      const label = `<code>${esc(o.path)}</code>`;
      const params = o.params.length
        ? `<ul class="params">${o.params.map((p) => `<li><code>${esc(p.name)}</code> <span class="muted">(${esc(p.in ?? '')}${p.required ? `, ${l.required}` : ''})</span> ${rich(p.description)}</li>`).join('')}</ul>`
        : '';
      return `<article class="op${o.deprecated ? ' deprecated' : ''}">
<h3><span class="method">${esc(o.method.toUpperCase())}</span> ${linkable ? `<a href="${base}${esc(o.path)}">${label}</a>` : label}${o.deprecated ? ` <span class="badge">${l.deprecated}</span>` : ''}</h3>
<p>${rich(o.summary)}</p>
<p class="muted">${rich(o.description)}</p>
${params}</article>`;
    };
    return [...groups].map(([tag, ops]) => `<section class="card"><h2>${esc(tag)}</h2>
${ops.map(operation).join('\n')}</section>`).join('\n');
  }

  /** Dokumentacja `/<slug>/docs/` — Swagger UI z plików serwera; adresy bierze ze strony (`docs.js`). */
  function docsHtml(op, lang = langOf()) {
    const base = `/${op.slug}`;
    const l = DOCS[lang];
    const other = lang === 'pl' ? 'en' : 'pl';
    const yaml = `${base}/openapi.yaml?lang=${lang}`;
    return layout({
      lang,
      title: `${op.profile.agency.name} — ${l.title} — ${brand.name}`,
      tagline: `<b>${esc(op.profile.agency.name)}</b> — ${l.tagline}`,
      nav: [
        { label: LABELS[lang].data, url: '/' },
        { label: 'API', url: `${base}/docs/?lang=${lang}`, current: true },
        { label: 'GTFS', url: `${base}/gtfs/static.zip` },
        { label: l.status, url: `${base}/status` },
        { label: l.other, url: `${base}/docs/?lang=${other}`, lang: other },
      ],
      button: { label: `${l.back} ${brand.name}`, url: brand.url },
      foot: `<p>${esc(attributionIn(op, lang))}</p>\n`,
      head: `<link rel="stylesheet" href="${assetUrl('swagger-ui.css')}">\n<link rel="stylesheet" href="${assetUrl('docs.css')}">\n`,
      wide: true,
      body: `<div id="swagger" data-spec="${yaml}" data-server="${esc(`${cfg.instance.public_url}${base}`)}" data-base="${base}"></div>
<noscript>
<h1>${esc(op.profile.agency.name)} — ${l.title}</h1>
<p>${l.base}: <code>${esc(`${cfg.instance.public_url}${base}`)}</code>. ${l.spec}: <a href="${yaml}">openapi.yaml</a>.</p>
${staticList(op, lang)}
</noscript>
<script src="${assetUrl('swagger-ui-bundle.js')}"></script>
<script src="${assetUrl('docs.js')}"></script>`,
    });
  }

  return { langOf, openapiText, portalHtml, operatorHtml, docsHtml };
}
