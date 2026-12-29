// Parser stron Rozkładu7xp (SPEC 4.2). Funkcje czyste: tekst strony + profil przewoźnika →
// dane i lista problemów. Parser niczego nie pomija po cichu — każda rzecz, której nie umie
// przeczytać (nieznana etykieta typu dnia, litera bez znaczenia w legendzie, urwana nazwa,
// uszkodzona strona krańca), wraca jako problem, z którego budowa robi wpis w raporcie.
//
// Cztery strony:
//   data2json.php?co=stopsLatLng   słupki z nazwą, współrzędnymi i wykazem linii
//   data2json.php?co=linie         wzorce tras z `KierAB`, słupek po słupku
//   rozQR.php?nrStop&LpDay&Time    do sześciu najbliższych odjazdów, każdy z przebiegiem kursu
//   r7xp.php?cmd=rozID&ID&IDLinii  rozkład linii na słupku dla wszystkich typów dni
//
// Czasy zwracamy w sekundach doby obsługi: godzina przed początkiem doby z profilu należy do
// doby poprzedniej (≥ 24:00), a przebieg kursu przez północ rośnie dalej ponad 24:00 — parser
// niczego nie ucina (7.2 reguła 12).
import { parseHms } from '../../lib/time.mjs';
import { cleanText, textOf, stripNoise, cutElement, childElements, enclosingElement, elementById, classOf } from './html.mjs';

const DAY = 86400;

/** Problem do raportu budowy: `severity` error | warning | info. */
const problem = (severity, kind, message, data = {}) => ({ severity, kind, message, data });

/** Ustawienia źródła z profilu; brak sekcji to błąd konfiguracji, nie wartości domyślne (4.2). */
export function sourceOf(profile) {
  const src = profile?.sources?.rozklad7xp;
  if (!src) throw new Error('Profil przewoźnika nie ma źródła rozklad7xp');
  return src;
}

/** Początek doby obsługi w sekundach — z profilu (`dayStartSecs` z config.mjs albo `service_day_start`). */
export function dayStartOf(profile) {
  if (Number.isFinite(profile?.dayStartSecs)) return profile.dayStartSecs;
  const s = parseHms(profile?.service_day_start);
  if (s === null) throw new Error('Profil przewoźnika nie ma początku doby obsługi');
  return s;
}

/** Etykieta typu dnia ze strony → typ dnia przewoźnika (albo `null`, gdy profil jej nie zna). */
export function dayTypeOfLabel(label, profile) {
  const labels = sourceOf(profile).day_type_labels || {};
  const want = String(label ?? '').trim().toLowerCase();
  for (const [k, v] of Object.entries(labels)) if (k.trim().toLowerCase() === want) return v;
  return null;
}

/** `LpDay` ↔ typ dnia — z profilu (`lp_day`). */
export function lpDayOf(dayType, profile) {
  const v = sourceOf(profile).lp_day?.[dayType];
  return Number.isInteger(v) ? v : null;
}
export function dayTypeOfLpDay(lpDay, profile) {
  const n = Number(lpDay);
  for (const [k, v] of Object.entries(sourceOf(profile).lp_day || {})) if (v === n) return k;
  return null;
}

/** Godzina i minuta ze strony → sekundy doby obsługi (przed początkiem doby: +24 h). */
export function serviceSecs(h, m, dayStartSecs) {
  const s = Number(h) * 3600 + Number(m) * 60;
  return s < dayStartSecs ? s + DAY : s;
}

/** Klucz nazwy do porównań: bez wielkości liter i bez białych znaków („Al.J.Nazwa” = „Al. J. Nazwa” — źródła różnią się spacjami), po regułach nazw z profilu. */
export function nameKey(name, profile) {
  let s = cleanText(name).text;
  for (const p of profile?.names?.strip || []) s = s.replace(new RegExp(p, 'u'), '');
  for (const r of profile?.names?.replace || []) s = s.replace(new RegExp(r.pattern, 'gu'), r.with);
  return s.toLowerCase().replace(/\s+/g, '');
}

/** Rodzaj strony i jej parametry z adresu. */
export function pageOf(url) {
  let u;
  try { u = new URL(url); } catch { return { kind: null, params: {} }; }
  const file = u.pathname.split('/').pop();
  const q = Object.fromEntries(u.searchParams);
  if (file === 'data2json.php' && q.co === 'stopsLatLng') return { kind: 'stopsLatLng', params: q };
  if (file === 'data2json.php' && q.co === 'linie') return { kind: 'linie', params: q };
  if (file === 'rozQR.php' && q.nrStop) return { kind: 'rozQR', params: { stopId: q.nrStop, lpDay: q.LpDay ?? null, time: q.Time ?? null } };
  if (file === 'r7xp.php' && q.cmd === 'rozID' && q.ID) return { kind: 'r7xp', params: { stopId: q.ID, line: q.IDLinii ?? null } };
  return { kind: null, params: q };
}

/** Wykaz linii przy słupku zapisany dowolnie („2”, „5.,7”, „2 3”) → same oznaczenia. */
export const splitLines = (text) => [...new Set(String(text ?? '').split(/[^0-9A-Za-z]+/).filter(Boolean))];

function parseJsonArray(text, what, problems) {
  let rows;
  try {
    rows = JSON.parse(String(text ?? ''));
  } catch (e) {
    problems.push(problem('error', 'broken_page', `${what}: strona nie jest poprawnym JSON (${e.message})`));
    return [];
  }
  if (!Array.isArray(rows)) {
    problems.push(problem('error', 'broken_page', `${what}: oczekiwana tablica`));
    return [];
  }
  return rows;
}

/**
 * `data2json.php?co=stopsLatLng` — słupki. Współrzędne są tylko do kontroli (część słupków
 * jest w nich przestawiona — Załącznik D), nazwa urwana w środku encji jest oznaczona.
 * @returns {{stops: {id, name, nameTruncated, lat, lon, lines: string[]}[], problems}}
 */
export function stopsLatLng(text) {
  const problems = [];
  const stops = [];
  for (const r of parseJsonArray(text, 'stopsLatLng', problems)) {
    if (!r || !r.ID) continue;
    const { text: name, truncated } = cleanText(r.Nazwa);
    if (truncated) problems.push(problem('info', 'truncated_name', `Nazwa słupka ${r.ID} urwana w środku encji — nazwa z rejestru przystanków`, { stopId: r.ID, raw: r.Nazwa }));
    const lat = Number.parseFloat(r.Lat);
    const lon = Number.parseFloat(r.Lng);
    stops.push({ id: String(r.ID), name, nameTruncated: truncated, lat: Number.isFinite(lat) ? lat : null, lon: Number.isFinite(lon) ? lon : null, lines: splitLines(r.Linie) });
  }
  return { stops, problems };
}

/**
 * `data2json.php?co=linie` — wzorce tras w kolejności ze źródła, z `KierAB` (kontrola kierunku).
 * @returns {{patterns: {id, line, kierAB, description, stops: {id, name, nameTruncated}[]}[], problems}}
 */
export function linie(text) {
  const problems = [];
  const byId = new Map();
  for (const r of parseJsonArray(text, 'linie', problems)) {
    if (!r || !r.IDKursu || !r.ID) continue;
    if (!byId.has(r.IDKursu)) {
      byId.set(r.IDKursu, { id: String(r.IDKursu), line: String(r.IDLinii), kierAB: String(r.KierAB ?? ''), description: cleanText(r.Opis).text, stops: [] });
    }
    const { text: name, truncated } = cleanText(r.Nazwa);
    byId.get(r.IDKursu).stops.push({ id: String(r.ID), name, nameTruncated: truncated });
  }
  return { patterns: [...byId.values()], problems };
}

const TIME_LETTERS_RE = /^(\d{1,2}):(\d{2})\s*([A-Za-z]*)$/;

/** Przebieg kursu: czasy rosnące, przez północ dalej ponad 24:00. */
function serviceRun(rows, dayStartSecs) {
  let offset = 0;
  let prev = null;
  return rows.map((r, i) => {
    let s = Number(r.h) * 3600 + Number(r.m) * 60;
    if (i === 0 && s < dayStartSecs) offset = DAY;
    if (prev !== null && s + offset < prev - 6 * 3600) offset += DAY;
    s += offset;
    prev = s;
    return { time: s, letters: r.letters, name: r.name, nameTruncated: r.nameTruncated };
  });
}

/**
 * `rozQR.php` — najbliższe odjazdy ze słupka, każdy z rozwiniętym przebiegiem kursu
 * (godzina przy każdym przystanku i sama nazwa, bez numeru słupka).
 * @returns {{stopName: string|null, dayType: string|null, dayLabel: string|null,
 *   departures: {line, time, letters: string[], direction, run: {time, letters: string[], name}[]}[],
 *   listed: {line, time, clock: 'HH:MM', letters: string[], direction}[], problems}}
 */
export function rozQR(html, profile) {
  const problems = [];
  const dayStartSecs = dayStartOf(profile);
  const doc = stripNoise(html);
  const stopName = (() => {
    const m = /Przystanek:\s*<span\b[^>]*>([\s\S]*?)<\/span>/i.exec(doc);
    return m ? textOf(m[1]) : null;
  })();

  // Wybrany typ dnia: przycisk `btn-primary` (pozostałe są `btn-outline-primary`).
  let dayLabel = null;
  let dayType = null;
  for (const m of doc.matchAll(/<a\b([^>]*\bhref="[^"]*LpDay=\d+[^"]*"[^>]*)>([\s\S]*?)<\/a>/gi)) {
    const cls = classOf(`<a ${m[1]}>`).split(/\s+/);
    if (!cls.includes('btn-primary')) continue;
    dayLabel = textOf(m[2]);
    dayType = dayTypeOfLabel(dayLabel, profile);
    if (!dayType) problems.push(problem('error', 'unknown_day_label', `Nieznana etykieta typu dnia „${dayLabel}” — brak jej w profilu przewoźnika`, { label: dayLabel }));
  }

  const departures = [];
  // Wszystkie pozycje listy, także przyjazdy na kraniec bez przebiegu — po nich pobieracz
  // przesuwa okno doby (strona krańca ma same przyjazdy i bez nich obchód kończyłby się od razu).
  const listed = [];
  const seen = new Set();
  for (const m of doc.matchAll(/<a\b[^>]*\bhref="#(collapseBus\d+)"[^>]*>([\s\S]*?)<\/a>/gi)) {
    const blockId = m[1];
    if (seen.has(blockId)) continue; // drugi odnośnik to przycisk „zwiń” w bloku
    seen.add(blockId);
    const line = textOf(m[2]);
    const head = enclosingElement(doc, 'tr', m.index);
    const cells = head ? childElements(head.inner, 'td') : [];
    if (!line || cells.length < 3) {
      problems.push(problem('warning', 'broken_departure', `Odjazd ${blockId} bez linii albo bez komórek nagłówka`, { blockId }));
      continue;
    }
    // Godzina i litery stoją przed kierunkiem; kierunek to ostatni czerwony napis w komórce.
    const cellHtml = cells[2].inner;
    const dirAt = cellHtml.search(/<span\b[^>]*class\s*=\s*"[^"]*text-danger/i);
    const before = textOf(dirAt >= 0 ? cellHtml.slice(0, dirAt) : cellHtml);
    const tm = /\bo\s+(\d{1,2}):(\d{2})\s*([A-Za-z]*)\s*$/.exec(before);
    const dirSpans = [...cellHtml.matchAll(/<span\b[^>]*class\s*=\s*"[^"]*text-danger[^"]*"[^>]*>([\s\S]*?)<\/span>/gi)];
    const direction = dirSpans.length ? textOf(dirSpans.at(-1)[1]) : '';
    if (tm) listed.push({ line, time: serviceSecs(tm[1], tm[2], dayStartSecs), clock: `${tm[1].padStart(2, '0')}:${tm[2]}`, letters: [...tm[3]], direction });

    const block = elementById(doc, 'div', blockId);
    const rows = [];
    for (const tr of block ? childElements(cutElement(block.inner, 'table')?.inner ?? block.inner, 'tr') : []) {
      const td = childElements(tr.inner, 'td');
      if (td.length < 3) continue;
      const t = TIME_LETTERS_RE.exec(textOf(td[1].inner));
      const nm = cleanText(td[2].inner.replace(/<[^>]*>/g, ' '));
      if (!t) {
        problems.push(problem('warning', 'broken_run_row', `Wiersz przebiegu odjazdu ${blockId} bez godziny: „${textOf(tr.inner)}”`, { blockId }));
        continue;
      }
      // Wiersz z godziną i bez nazwy zostaje: źródło nie umie nazwać części słupków (krańce
      // spoza jego wykazu), ale godzina przejazdu jest jego. O tym, co z nim zrobić, decyduje budowa.
      rows.push({ h: t[1], m: t[2], letters: [...t[3]], name: nm.text, nameTruncated: nm.truncated });
    }
    if (!rows.length) {
      // Tak wygląda odjazd ze słupka krańcowego: źródło pokazuje przyjazd bez przebiegu.
      problems.push(problem('info', 'departure_without_run', `Odjazd linii ${line} bez przebiegu kursu`, { blockId, line, time: tm ? `${tm[1]}:${tm[2]}` : null }));
      continue;
    }
    const unnamed = rows.filter((r) => !r.name).length;
    if (unnamed) problems.push(problem('info', 'unnamed_run_row', `Przebieg odjazdu linii ${line}: ${unnamed} wierszy z godziną bez nazwy przystanku`, { blockId, line, unnamed }));
    const run = serviceRun(rows, dayStartSecs);
    const time = tm ? serviceSecs(tm[1], tm[2], dayStartSecs) : run[0].time;
    if (tm && time !== run[0].time) {
      problems.push(problem('warning', 'departure_mismatch', `Odjazd linii ${line}: godzina w nagłówku ${tm[1]}:${tm[2]} różni się od pierwszego wiersza przebiegu`, { blockId, line }));
    }
    departures.push({ line, time, letters: tm ? [...tm[3]] : run[0].letters, direction, run });
  }
  return { stopName, dayType, dayLabel, departures, listed, problems };
}

/** Legenda strony: „Legenda: / s- kursuje w dni nauki szkolnej / k- do Celu”. */
export function parseLegend(text) {
  const out = [];
  const body = String(text ?? '').replace(/^\s*Legenda:\s*/i, '');
  // Rozdzielamy tylko na „/ x-”, bo sam opis bywa ze ukośnikami („/między wiaduktami/”).
  for (const m of body.matchAll(/(?:^|\/)\s*([A-Za-z])\s*[-–:]\s*([\s\S]*?)(?=\s*\/\s*[A-Za-z]\s*[-–:]|\s*$)/g)) {
    out.push({ letter: m[1], text: m[2].replace(/\s+/g, ' ').trim() });
  }
  return out;
}

/** Znaczenie wpisu legendy według reguł profilu: `school` | `short_destination` | `via` | `other` | `null`. */
export function legendMeaning(text, profile) {
  for (const r of sourceOf(profile).legend_rules || []) {
    if (new RegExp(r.pattern, 'iu').test(text)) return r.meaning;
  }
  return null;
}

/**
 * `r7xp.php?cmd=rozID` — rozkład linii na słupku dla wszystkich typów dni.
 *
 * Strona krańca ma pusty „Kierunek” i godziny **przyjazdu** (`terminal`), a jej trasa
 * i legenda kończą się błędem PHP (`broken`). Strona „Brak rozkładu dla tego przystanku”
 * to `missing` — wpis w raporcie, nie przerwanie budowy.
 * @returns {{stopId, line, stopName, direction, validFrom, terminal: boolean, broken: boolean, missing: boolean,
 *   days: Object<string, {time, letters: string[]}[]>, dayLabels: string[], legend: {letter, text, meaning}[],
 *   route: {stopId, offsetMin, name}[], problems}}
 */
export function r7xp(html, profile) {
  const problems = [];
  const dayStartSecs = dayStartOf(profile);
  const raw = String(html ?? '');
  const doc = stripNoise(raw);
  const result = { stopId: null, line: null, stopName: null, direction: null, validFrom: null, terminal: false, broken: false, missing: false, days: {}, dayLabels: [], legend: [], route: [], problems };

  const missing = /Brak rozkładu dla tego przystanku:\s*([0-9A-Za-z-]+)/.exec(textOf(doc));
  if (missing && !/odjazd-list/.test(doc)) {
    result.missing = true;
    result.stopId = missing[1];
    problems.push(problem('warning', 'missing_timetable', `Źródło nie ma rozkładu dla słupka ${missing[1]}`, { stopId: missing[1] }));
    return result;
  }
  result.broken = /<b>\s*(Warning|Notice|Fatal error)\s*<\/b>\s*:/i.test(raw);

  const header = /<table\b[^>]*id="przystanek"/i.exec(doc);
  const headerEl = header ? cutElement(doc, 'table', header.index) : null;
  const headText = headerEl ? textOf(headerEl.inner) : '';
  result.stopId = /nr:\s*\(([^)]+)\)/.exec(headText)?.[1] ?? null;
  result.validFrom = /Ważny od:\s*(\d{4}-\d{2}-\d{2})/.exec(headText)?.[1] ?? null;
  if (headerEl) {
    const nameM = /Przystanek:\s*<\/span>\s*<span\b[^>]*>([\s\S]*?)<\/span>/i.exec(headerEl.inner);
    if (nameM) result.stopName = cleanText(nameM[1].replace(/<[^>]*>/g, ' ')).text;
    const dirM = /Kierunek:\s*<span\b[^>]*>([\s\S]*?)<\/span>/i.exec(headerEl.inner);
    result.direction = dirM ? textOf(dirM[1]) : null;
    const lineM = /<span\b[^>]*class\s*=\s*"[^"]*\bfs-1\b[^"]*"[^>]*>([\s\S]*?)<\/span>/i.exec(headerEl.inner);
    if (lineM) result.line = textOf(lineM[1]) || null;
  } else {
    problems.push(problem('error', 'broken_page', 'Strona rozkładu bez nagłówka przystanku'));
  }
  result.terminal = result.direction === '';

  // Sekcje typów dni: przycisk z `data-bs-target` → blok z listą `odjazd-list`.
  for (const m of doc.matchAll(/<button\b[^>]*data-bs-target="#([^"]+)"[^>]*>([\s\S]*?)<\/button>/gi)) {
    const section = elementById(doc, 'div', m[1]);
    if (!section || !/<li\b[^>]*class\s*=\s*"[^"]*odjazd-list/i.test(section.inner)) continue;
    const label = textOf(m[2]);
    result.dayLabels.push(label);
    const dayType = dayTypeOfLabel(label, profile);
    if (!dayType) {
      problems.push(problem('error', 'unknown_day_label', `Nieznana etykieta typu dnia „${label}” — brak jej w profilu przewoźnika`, { label }));
      continue;
    }
    const list = result.days[dayType] ?? (result.days[dayType] = []);
    for (const li of section.inner.matchAll(/<li\b[^>]*>/gi)) {
      const item = cutElement(section.inner, 'li', li.index);
      if (!item) continue;
      const hourAt = item.inner.search(/<span\b[^>]*class\s*=\s*"[^"]*\bgodz\b/i);
      const minAt = item.inner.search(/<span\b[^>]*class\s*=\s*"[^"]*\bmin\b/i);
      if (hourAt < 0 || minAt < 0) continue; // wiersz nagłówka „godz, min”
      const hour = textOf(cutElement(item.inner, 'span', hourAt)?.inner);
      // Komórka minut z własnymi `<span>` na minutach z oznaczeniem — wycinana z liczeniem zagnieżdżeń.
      const minutes = textOf(cutElement(item.inner, 'span', minAt)?.inner);
      if (!/^\d{1,2}$/.test(hour)) {
        problems.push(problem('warning', 'broken_row', `Nieczytelna godzina „${hour}” w sekcji ${label}`, { label }));
        continue;
      }
      for (const t of minutes.matchAll(/(\d{1,2})([A-Za-z]*)/g)) {
        list.push({ time: serviceSecs(hour, t[1], dayStartSecs), letters: [...t[2]] });
      }
    }
    list.sort((a, b) => a.time - b.time);
  }

  // Legenda i jej znaczenia według reguł profilu.
  const legendM = /Legenda:([\s\S]*?)<\/div>/i.exec(doc);
  if (legendM) {
    for (const e of parseLegend(textOf(legendM[1]))) {
      result.legend.push({ ...e, meaning: legendMeaning(e.text, profile) });
    }
  }

  // Trasa „min, przystanki” — numery słupków i minuty od tego słupka (kontrola).
  const route = elementById(doc, 'div', 'collapse-przebieg');
  for (const a of (route?.inner ?? '').matchAll(/<a\b[^>]*href="[^"]*[?&](?:amp;)?ID=([^&"]+)[^"]*"[^>]*>([\s\S]*?)<\/a>/gi)) {
    const t = textOf(a[2]);
    // Za tym słupkiem „12 - Nazwa”, przed nim samo „- Nazwa” (bez minut).
    const mm = /^(\d+)?\s*-\s*(.*)$/.exec(t);
    result.route.push({ stopId: a[1], offsetMin: mm?.[1] !== undefined ? Number(mm[1]) : null, name: mm ? mm[2] : t });
  }

  const letters = new Set(Object.values(result.days).flat().flatMap((d) => d.letters));
  const known = new Set(result.legend.map((e) => e.letter));
  for (const l of [...letters].sort()) {
    if (!known.has(l)) problems.push(problem('warning', 'letter_without_legend', `Litera „${l}” przy minutach nie ma wpisu w legendzie strony`, { letter: l }));
  }
  for (const e of result.legend) {
    if (!e.meaning) problems.push(problem('warning', 'unrecognized_letter', `Litera „${e.letter}” („${e.text}”) — profil nie rozpoznaje jej znaczenia`, { letter: e.letter, text: e.text }));
  }
  if (result.terminal && result.broken) {
    problems.push(problem('info', 'terminal_page_broken', 'Strona krańca: pusty „Kierunek”, godziny przyjazdu, trasa i legenda z błędem PHP', {}));
  }
  return result;
}

/**
 * Niezależny, prosty licznik odjazdów strony `r7xp` (kryterium kroku 3): bez wycinania
 * elementów — tekst każdego wiersza listy godzin, pierwsza liczba to godzina, reszta minuty.
 */
export function countDeparturesNaive(html) {
  let n = 0;
  const text = String(html ?? '').replace(/<!--[\s\S]*?-->/g, '');
  for (const li of text.split(/<li\b/i).slice(1)) {
    const end = li.search(/<\/li\s*>/i);
    const body = (end >= 0 ? li.slice(0, end) : li).replace(/^[^>]*>/, '');
    if (!/class\s*=\s*"[^"]*\bgodz\b/i.test(body)) continue;
    const numbers = body.replace(/<[^>]*>/g, ' ').match(/\d{1,2}/g) || [];
    if (numbers.length > 1) n += numbers.length - 1;
  }
  return n;
}
