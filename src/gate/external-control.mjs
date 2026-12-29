// Kontrola zewnętrzna (SPEC 10.1 pkt 3): „wynik procesu powinien pokrywać się z rozkładem na
// stronie”. Każdy odjazd z rozkładów przystankowych przewoźnika (strony `r7xp` z archiwum tej
// budowy, także godziny przyjazdu ze stron krańców) musi mieć odpowiednik w paczce GTFS:
// ta sama minuta na tym słupku — zgodny; ±tolerancja z profilu na tym słupku albo ten sam odjazd
// na słupku bliźniaczym — ostrzeżenie ze słupkiem i godziną; brak odpowiednika — „urwany”,
// co blokuje wydanie. Odjazd, którego nie umiemy przeczytać, też nie przechodzi (nierozpoznany).
//
// Kontrola czyta paczkę, a nie model: sprawdzamy to, co wyjdzie do odbiorców.
import { parseCsv } from '../lib/csv.mjs';
import { parseHms } from '../lib/time.mjs';
import { parseKey } from '../key.mjs';
import { stopPageDepartures, eventIndex, matchDepartures, twinIndex } from '../adapters/rozklad7xp/control.mjs';

/**
 * @param {{documents: Map<string, {record, text}>, files: Map<string, Buffer|string>, profile: object, registers: object}} p
 * @returns {{pages: number, departures: number, matched: number, offByOne: object[], onTwin: object[],
 *   duplicates: object[], broken: object[], unrecognized: object[], tolerance_min: number, untyped_trips: number}}
 */
export function externalControl({ documents, files, profile, registers }) {
  const tolMin = profile.thresholds?.control_tolerance_min ?? 0;
  const { pages, departures, unrecognized } = stopPageDepartures(documents ?? new Map(), profile);
  const { events, untyped } = packageEvents(files, profile, registers);
  const m = matchDepartures(departures, events, { tolS: tolMin * 60, twinsOf: twinIndex(registers, profile) });
  return {
    pages,
    departures: m.departures,
    matched: m.matched,
    offByOne: m.offByOne,
    onTwin: m.onTwin,
    // Poza kontraktem z CONTRACTS §8 (pytanie do PACZKI): ten sam odjazd wypisany na stronie dwa
    // razy (z literą i bez) — ma jeden odpowiednik, więc nie jest urwany ani „na bliźniaku”.
    duplicates: m.duplicates,
    broken: m.broken,
    unrecognized,
    tolerance_min: tolMin,
    untyped_trips: untyped,
  };
}

const text = (v) => (v === undefined || v === null ? null : Buffer.isBuffer(v) ? v.toString('utf8') : String(v));

/**
 * Zdarzenia paczki: (typ dnia, linia, słupek) → godziny przyjazdu i odjazdu. Typ dnia i linię
 * czytamy wprost z klucza kursu (6.3 — klucz jest odwracalny bez tabeli); kurs o identyfikatorze
 * spoza schematu klucza bierze linię z `routes.txt` i pasuje do każdego typu dnia, żeby kontrola
 * nie uznała go za brak — taki kurs liczymy osobno.
 *
 * Rekord postoju wyrównawczego (7.2 reguła 5: słupek dwa razy pod rząd w wariancie) to dwa
 * przejazdy przez słupek, a strona słupka pokazuje dwa odjazdy — więc daje dwa zdarzenia, także
 * gdy przyjazd i odjazd mają tę samą minutę. Które słupki wariant ma dwa razy pod rząd, mówi
 * rejestr wariantów (wariant odczytany z klucza).
 */
function packageEvents(files, profile, registers) {
  const get = (name) => text(files instanceof Map ? files.get(name) : files?.[name]);
  const events = eventIndex();
  const stopTimes = get('stop_times.txt');
  if (!stopTimes) return { events, untyped: 0 };
  const doubled = new Map();
  for (const v of registers?.variants?.values() ?? []) {
    const twice = new Set(v.stops.filter((s, i) => i > 0 && v.stops[i - 1] === s));
    if (twice.size) doubled.set(`${v.line}|${v.variant_no}|${v.direction}`, twice);
  }
  const routeLine = new Map(parseCsv(get('routes.txt') ?? '').map((r) => [r.route_id, r.route_short_name]));
  const tripInfo = new Map();
  for (const t of parseCsv(get('trips.txt') ?? '')) {
    try {
      const k = parseKey(t.trip_id, { ownVariantRange: profile.key?.own_variant_range });
      tripInfo.set(t.trip_id, { dayTypes: [k.dayType], line: k.line, twice: doubled.get(`${k.line}|${k.variantNo}|${k.direction}`) ?? null });
    } catch {
      tripInfo.set(t.trip_id, { dayTypes: profile.day_types ?? [], line: routeLine.get(t.route_id) ?? null, twice: null, untyped: true });
    }
  }
  const untyped = [...tripInfo.values()].filter((x) => x.untyped).length;
  for (const r of parseCsv(stopTimes)) {
    const info = tripInfo.get(r.trip_id);
    if (!info?.line) continue;
    const arr = parseHms(r.arrival_time);
    const dep = parseHms(r.departure_time);
    const two = !!info.twice?.has(r.stop_id);
    for (const dayType of info.dayTypes) {
      if (arr !== null) events.add(dayType, info.line, r.stop_id, arr);
      if (dep !== null && (dep !== arr || two)) events.add(dayType, info.line, r.stop_id, dep);
    }
  }
  return { events, untyped };
}
