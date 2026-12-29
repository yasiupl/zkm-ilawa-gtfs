// Odjazdy z rozkładów przystankowych Rozkładu7xp jako miara zewnętrzna (SPEC 10.1 pkt 3):
// „wynik procesu powinien pokrywać się z rozkładem na stronie”. Ten sam licznik służy budowie
// (ile odjazdów ze stron model kładzie na słupku bliźniaczym — reguła 4) i bramce (kontrola
// zewnętrzna paczki), więc obie liczą tak samo.
import { formatHm } from '../../lib/time.mjs';
import { pageOf, r7xp, nameKey } from './parse.mjs';

const byCodeUnits = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const hms = formatHm;

/** Odjazdy jednej przeczytanej strony `r7xp` (wspólne dla budowy i bramki). */
export function departuresOfPage(url, stopId, line, parsed) {
  const out = [];
  if (parsed.missing) return out;
  for (const [dayType, list] of Object.entries(parsed.days).sort(([a], [b]) => byCodeUnits(a, b))) {
    for (const d of list) out.push({ url, stopId, line, dayType, time: d.time, letters: d.letters, terminal: parsed.terminal });
  }
  return out;
}

/**
 * Wszystkie odjazdy ze stron `r7xp` doby (także godziny przyjazdu ze stron krańców).
 * @returns {{pages: number, departures: {url, stopId, line, dayType, time, letters: string[], terminal: boolean}[],
 *   unrecognized: {url, stopId, line, reason}[]}}
 */
export function stopPageDepartures(documents, profile) {
  const departures = [];
  const unrecognized = [];
  let pages = 0;
  for (const url of [...documents.keys()].sort(byCodeUnits)) {
    const page = pageOf(url);
    if (page.kind !== 'r7xp') continue;
    pages++;
    const { stopId, line } = page.params;
    let parsed;
    try {
      parsed = r7xp(documents.get(url).text, profile);
    } catch (err) {
      unrecognized.push({ url, stopId, line, reason: `strona nieczytelna: ${err?.message ?? err}` });
      continue;
    }
    if (parsed.missing) continue;
    // Sekcja z nieznaną etykietą typu dnia: odjazdów nie umiemy przypisać do typu dnia, więc nie
    // da się ich sprawdzić — to nie jest „zgodne”, tylko nierozpoznane.
    for (const p of parsed.problems) {
      if (p.kind === 'unknown_day_label' || p.kind === 'broken_page') unrecognized.push({ url, stopId, line, reason: p.message });
    }
    if (!line || !stopId) {
      unrecognized.push({ url, stopId, line, reason: 'adres strony bez słupka albo linii' });
      continue;
    }
    departures.push(...departuresOfPage(url, stopId, line, parsed));
  }
  return { pages, departures, unrecognized };
}

/** Bliźniaki słupka: inne słupki rejestru o tej samej nazwie (po normalizacji z profilu). */
export function twinIndex(registers, profile) {
  const byKey = new Map();
  const keyOf = new Map();
  for (const [id, s] of [...registers.stops].sort(([a], [b]) => byCodeUnits(a, b))) {
    const k = nameKey(s.stop_name ?? '', profile);
    keyOf.set(id, k);
    if (!k) continue;
    if (!byKey.has(k)) byKey.set(k, []);
    byKey.get(k).push(id);
  }
  return (stopId) => (byKey.get(keyOf.get(stopId)) ?? []).filter((id) => id !== stopId);
}

/**
 * Zdarzenia paczki albo modelu: `add(dayType, line, stopId, secs)` — przyjazdy i odjazdy kursów
 * na słupku, z krotnością (dwa kursy o tej samej minucie to dwa zdarzenia).
 */
export function eventIndex() {
  const idx = new Map();
  return {
    add(dayType, line, stopId, secs) {
      const k = `${dayType}|${line}|${stopId}`;
      if (!idx.has(k)) idx.set(k, []);
      idx.get(k).push(secs);
    },
    get: (dayType, line, stopId) => idx.get(`${dayType}|${line}|${stopId}`) ?? [],
  };
}

/**
 * Odjazd ze strony ↔ zdarzenie paczki, jeden do jednego: dwa odjazdy na stronie potrzebują dwóch
 * kursów w paczce. Kolejność:
 *   1. ta sama minuta na tym słupku → zgodny;
 *   2. wolne zdarzenie ±tolerancja na tym słupku → „±1 min” (strona sama podaje taką tolerancję);
 *   3. strona podaje ten sam odjazd drugi raz (ta sama minuta i te same litery), a pierwszy już ma
 *      odpowiednik → „powtórzony na stronie” — to nie bliźniak i nie brak, tylko zapis źródła;
 *      ta sama minuta z innymi literami („08:16” i „08:16s”) to drugi autobus → „urwany”;
 *   4. zdarzenie na słupku bliźniaczym (ta sama nazwa) w tolerancji → „na bliźniaku”;
 *   5. inaczej → „urwany”.
 */
export function matchDepartures(departures, events, { tolS, twinsOf }) {
  const out = { departures: departures.length, matched: 0, offByOne: [], duplicates: [], onTwin: [], broken: [] };
  const groups = new Map();
  for (const d of departures) {
    const k = `${d.dayType}|${d.line}|${d.stopId}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(d);
  }
  for (const k of [...groups.keys()].sort(byCodeUnits)) {
    const list = groups.get(k).sort((a, b) => a.time - b.time || byCodeUnits(a.letters.join(''), b.letters.join('')));
    const [dayType, line, stopId] = k.split('|');
    const free = [...events.get(dayType, line, stopId)].sort((a, b) => a - b);
    const take = (t) => free.splice(free.indexOf(t), 1);
    const rest = [];
    const minutes = new Set();
    const matched = new Set();
    const written = (d) => `${d.time}|${d.letters.join('')}`;
    for (const d of list) {
      if (free.includes(d.time)) {
        take(d.time);
        matched.add(written(d));
        minutes.add(d.time);
        out.matched++;
      } else rest.push(d);
    }
    for (const d of rest) {
      const where = { stopId: d.stopId, line: d.line, dayType: d.dayType, time: hms(d.time), letters: d.letters.join(''), terminal: d.terminal };
      const near = free.filter((t) => Math.abs(t - d.time) <= tolS).sort((a, b) => Math.abs(a - d.time) - Math.abs(b - d.time) || a - b)[0];
      if (near !== undefined) {
        take(near);
        out.offByOne.push({ ...where, package_time: hms(near) });
        continue;
      }
      if (matched.has(written(d))) {
        out.duplicates.push(where);
        continue;
      }
      if (minutes.has(d.time)) {
        out.broken.push(where);
        continue;
      }
      let twin = null;
      for (const id of twinsOf(d.stopId)) {
        const t = events.get(d.dayType, d.line, id).find((x) => Math.abs(x - d.time) <= tolS);
        if (t !== undefined) {
          twin = { twin: id, package_time: hms(t) };
          break;
        }
      }
      if (twin) out.onTwin.push({ ...where, ...twin });
      else out.broken.push(where);
    }
  }
  return out;
}
