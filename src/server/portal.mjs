// Portal danych wydawcy (`/`), strona przewoźnika (`/<slug>/`), dokumentacja (`/<slug>/docs/`)
// i opis interfejsu (`/<slug>/openapi.yaml`).
//
// Marka, adresy, licencja, barwy i logo pochodzą wyłącznie z `brand.json`, `instance.json`
// i profilu przewoźnika (zasada 13). Strony składamy po stronie serwera, bez skryptów
// i bez zasobów z zewnątrz — dokumentacja działa bez internetu i bez zależności. Opis
// interfejsu to szablon z podstawieniami; stronę dokumentacji składamy z tego samego tekstu,
// więc nie może pominąć żadnej ścieżki opisu.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { VERSION, PROGRAM } from '../version.mjs';
import { attribution } from './views.mjs';
import { deprecationValue } from './compat.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const OPENAPI_TEMPLATE_FILE = path.join(HERE, 'openapi.yaml');
export const CSS_FILE = path.join(HERE, 'public', 'portal.css');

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

export function createPortal({ cfg, template = fs.readFileSync(OPENAPI_TEMPLATE_FILE, 'utf8') }) {
  const brand = cfg.brand;
  const texts = new Map();
  const specs = new Map();
  const docs = new Map();

  function vars(op) {
    return {
      public_url: cfg.instance.public_url,
      slug: op.slug,
      publisher: brand.name,
      publisher_label: brand.official ? brand.name : `${brand.name} (${brand.texts.unofficial_note})`,
      contact_url: brand.contact_url,
      license_name: brand.license.name,
      license_url: brand.license.url,
      license_id: brand.license.id,
      operator_name: op.profile.agency.name,
      version: VERSION,
      sunset: cfg.instance.sunset,
      attribution: attribution(brand, op.profile),
      deprecation: deprecationValue(),
    };
  }

  /** `openapi.yaml` przewoźnika — szablon z podstawieniami, liczony raz. */
  function openapiText(op) {
    // Komentarz nagłówkowy szablonu (instrukcja dla piszących szablon) nie trafia do odbiorcy.
    if (!texts.has(op.slug)) {
      const text = fillTemplate(template.replace(/^(?:#[^\n]*\n)+/, ''), vars(op));
      texts.set(op.slug, dropPaths(text, disabledOverlay(cfg.instance.modules)));
    }
    return texts.get(op.slug);
  }

  function spec(op) {
    if (!specs.has(op.slug)) specs.set(op.slug, scanOpenapi(openapiText(op)));
    return specs.get(op.slug);
  }

  const logo = () => {
    const l = brand.portal.logo;
    if (l.file) return `<img src="/assets/logo" alt="${esc(l.alt)}" height="36">`;
    return `<span class="logo-text">${esc(l.text_before ?? '')}<span>${esc(l.text_after ?? '')}</span></span>`;
  };

  function layout({ title, body }) {
    const c = brand.portal.colors;
    const links = brand.portal.links.map((l) => `<a href="${esc(l.url)}">${esc(l.label)}</a>`).join('');
    const notice = brand.official ? '' : `<p class="notice">${esc(brand.texts.unofficial_note)}</p>`;
    return `<!doctype html>
<html lang="${esc(brand.lang)}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<link rel="stylesheet" href="/assets/portal.css">
<style>:root{--bg:${c.background};--accent:${c.accent};--paper:${c.paper};--text:${c.text};--muted:${c.muted ?? c.text}}</style>
</head>
<body>
<header class="top"><a class="logo" href="/">${logo()}</a><nav>${links}</nav></header>
<main>
${notice}${body}
</main>
<footer>
<p>${esc(brand.full_name ?? brand.name)} · <a href="${esc(brand.url)}">${esc(brand.url)}</a> · <a href="${esc(brand.contact_url)}">kontakt</a></p>
<p>Licencja opracowania: <a href="${esc(brand.license.url)}" rel="license">${esc(brand.license.name)}</a>.</p>
<p class="muted">${esc(PROGRAM)}</p>
</footer>
</body>
</html>
`;
  }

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
      body: `<h1>${esc(brand.portal.title)}</h1>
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
      body: `<h1>${esc(op.profile.agency.name)}</h1>
${releaseLine(op)}
<p class="muted">${esc(attribution(brand, op.profile))}</p>
<section class="card">${pathList(op)}</section>`,
    });
  }

  /** Dokumentacja `/<slug>/docs/` — każda operacja z `openapi.yaml`. */
  function docsHtml(op) {
    if (docs.has(op.slug)) return docs.get(op.slug);
    const base = `/${op.slug}`;
    const groups = new Map();
    for (const o of spec(op)) {
      const tag = o.tags[0] ?? 'inne';
      if (!groups.has(tag)) groups.set(tag, []);
      groups.get(tag).push(o);
    }
    const TAG_TITLES = { core: 'Rdzeń', overlays: 'Nakładki', api: 'Własne API (nieoficjalne)', instance: 'Instancja', admin: 'Administracja', deprecated: 'Ścieżki wycofywane' };
    const sections = [...groups].map(([tag, ops]) => `<section class="card"><h2>${esc(TAG_TITLES[tag] ?? tag)}</h2>
${ops.map((o) => {
    const linkable = o.method === 'get' && !o.path.includes('{');
    const label = `<code>${esc(o.path)}</code>`;
    const params = o.params.length
      ? `<ul class="params">${o.params.map((p) => `<li><code>${esc(p.name)}</code> <span class="muted">(${esc(p.in ?? '')}${p.required ? ', wymagany' : ''})</span> ${rich(p.description)}</li>`).join('')}</ul>`
      : '';
    return `<article class="op${o.deprecated ? ' deprecated' : ''}">
<h3><span class="method">${esc(o.method.toUpperCase())}</span> ${linkable ? `<a href="${base}${esc(o.path)}">${label}</a>` : label}${o.deprecated ? ' <span class="badge">wycofywana</span>' : ''}</h3>
<p>${rich(o.summary)}</p>
<p class="muted">${rich(o.description)}</p>
${params}</article>`;
  }).join('\n')}</section>`).join('\n');
    const html = layout({
      title: `API — ${op.profile.agency.name} — ${brand.name}`,
      body: `<h1>Dokumentacja interfejsu — ${esc(op.profile.agency.name)}</h1>
<p>Adres bazowy: <code>${esc(`${cfg.instance.public_url}${base}`)}</code>. Opis w formacie OpenAPI 3.1: <a href="${base}/openapi.yaml">openapi.yaml</a>.</p>
<p class="muted">${esc(attribution(brand, op.profile))} Ścieżki wycofywane działają do ${esc(cfg.instance.sunset)}.</p>
${sections}`,
    });
    docs.set(op.slug, html);
    return html;
  }

  return { openapiText, spec, portalHtml, operatorHtml, docsHtml };
}
