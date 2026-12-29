// Raport niezgodności `reconciliation.json` (SPEC 8.5, Załącznik D): materiał dla przewoźnika
// i wskazówki dla OpenStreetMap.
//
// Wypisujemy tylko to, co da się wykryć z danych — każdy wpis z liczbą i przykładami. Czego
// z danych wykryć się nie da (czy nazwa linii obowiązuje, który z dwóch punktów spornych jest
// prawdziwy), nie zgadujemy: lista takich spraw stoi w raporcie osobno, z powodem.
//
// Raport jest publiczny przez serwer, więc nie ma w nim ścieżek na dysku — tylko nazwy plików
// i skróty treści.
import { distanceM, median, projectOnSegment, round } from './geo.mjs';
import { SAME_STOP_M } from './osm.mjs';

const EXAMPLES = 20;
/** Słupki o jednej nazwie rozrzucone dalej niż tyle metrów to dla wyszukiwarki jedno miejsce, a nie są. */
export const SHARED_NAME_SPREAD_M = 300;
/** Przerwa między odczytami GPS, po której nie łączymy ich odcinkiem. */
const GPS_GAP_MS = 120000;
/** Mniej przejazdów niż tyle to za mało na wniosek o pozycji słupka (Załącznik D). */
const FEW_PASSES = 3;
/** Wzorzec trasy uznajemy za wariant rejestru, gdy wspólny ciąg słupków obejmuje tyle ich części. */
const PATTERN_MATCH = 0.6;

const section = (list, extra = {}) => ({ count: list.length, examples: list.slice(0, EXAMPLES), ...extra });
const byStr = (f) => (a, b) => (f(a) < f(b) ? -1 : f(a) > f(b) ? 1 : 0);

/** Nazwa do porównań: reguły z profilu, bez wielkości liter, kropek i odstępów. */
export function nameKey(name, profile) {
  let s = String(name ?? '');
  for (const p of profile.names?.strip ?? []) s = s.replace(new RegExp(p, 'u'), '');
  for (const r of profile.names?.replace ?? []) s = s.replace(new RegExp(r.pattern, 'gu'), r.with);
  return s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}

// ------------------------------------------------------------------ słupki

function disputed(registers) {
  return [...registers.stops.values()].filter((s) => s.status === 'sporny').sort(byStr((s) => s.stop_id))
    .map((s) => ({ stop_id: s.stop_id, name: s.stop_name, source: s.source, note: s.note }));
}

/** Pozycje słupków w źródle przewoźnika wobec rejestru (po poprawkach ręcznych). */
function positionsVsRegister(items, stops, threshold) {
  const far = [];
  const missing = [];
  for (const it of [...items].sort(byStr((x) => x.id))) {
    if (!Number.isFinite(it.lat) || !Number.isFinite(it.lon)) continue;
    const s = stops.get(it.id);
    if (!s) {
      missing.push(it);
      continue;
    }
    const d = distanceM([it.lat, it.lon], [s.stop_lat, s.stop_lon]);
    if (d <= threshold) continue;
    // Punkt leży przy innym słupku rejestru — zamiana numerów, nie pomiar (Załącznik D, rodzina 050).
    let near = null;
    for (const o of stops.values()) {
      if (o.stop_id === it.id) continue;
      const od = distanceM([it.lat, it.lon], [o.stop_lat, o.stop_lon]);
      if (od <= SAME_STOP_M && (!near || od < near.d)) near = { id: o.stop_id, d: od };
    }
    far.push({
      stop_id: it.id,
      name: it.name ?? s.stop_name,
      source_position: [it.lat, it.lon],
      register_position: [s.stop_lat, s.stop_lon],
      distance_m: round(d),
      ...(near ? { points_at_stop: near.id, points_at_distance_m: round(near.d) } : {}),
      ...(s.corrections?.length ? { register_corrected: true } : {}),
      ...(it.inBbox === false ? { outside_bbox: true } : {}),
    });
  }
  return { far: far.sort((a, b) => b.distance_m - a.distance_m), missing };
}

/** Słupki o tej samej nazwie daleko od siebie albo w kilku pisowniach. */
function sharedNames(stops, profile) {
  const groups = new Map();
  for (const s of stops.values()) {
    const k = nameKey(s.stop_name, profile);
    if (!k) continue;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(s);
  }
  const out = [];
  for (const list of groups.values()) {
    if (list.length < 2) continue;
    let spread = 0;
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) spread = Math.max(spread, distanceM([list[i].stop_lat, list[i].stop_lon], [list[j].stop_lat, list[j].stop_lon]));
    }
    const spellings = [...new Set(list.map((s) => s.stop_name))].sort();
    if (spread <= SHARED_NAME_SPREAD_M && spellings.length < 2) continue;
    out.push({ name: spellings[0], spellings, stops: list.map((s) => s.stop_id).sort(), spread_m: round(spread) });
  }
  return out.sort((a, b) => b.spread_m - a.spread_m || (a.name < b.name ? -1 : 1));
}

/** Najmniejsza odległość słupka od śladu przejazdu; `null`, gdy ślad nie obejmuje słupka. */
function closestApproach(p, points, { terminal }) {
  let best = Infinity;
  let at = -1;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1];
    const b = points[i];
    const d = b.t - a.t <= GPS_GAP_MS ? projectOnSegment(p, a, b).distance : Math.min(distanceM(p, a), distanceM(p, b));
    if (d < best) {
      best = d;
      at = i;
    }
  }
  if (at < 0) return null;
  // Najbliżej na samym brzegu śladu: przejazd nie obejmował słupka (urwany ślad), chyba że to kraniec.
  if (!terminal && (at === 1 || at === points.length - 1) && points.length > 2) {
    const edge = at === 1 ? points[0] : points.at(-1);
    if (distanceM(p, edge) <= best + 1) return null;
  }
  return best;
}

/** Słupki, obok których autobusy linii nie przejeżdżają — pozycja do sprawdzenia (Załącznik D). */
function gpsVsStops(gps, registers, stops, profile) {
  const limit = profile.thresholds.new_stop_max_track_m;
  const per = new Map();
  for (const j of gps?.journeys ?? []) {
    const v = registers.variants.get(j.variantId);
    if (!v || j.points.length < 2) continue;
    const first = v.stops[0];
    const last = v.stops.at(-1);
    for (const id of new Set(v.stops)) {
      const s = stops.get(id);
      if (!s) continue;
      const d = closestApproach([s.stop_lat, s.stop_lon], j.points, { terminal: id === first || id === last });
      if (d === null) continue;
      if (!per.has(id)) per.set(id, []);
      per.get(id).push(d);
    }
  }
  const far = [];
  for (const [id, ds] of per) {
    const min = Math.min(...ds);
    if (min <= limit) continue;
    const s = stops.get(id);
    far.push({
      stop_id: id,
      name: s.stop_name,
      status: s.status,
      passes: ds.length,
      closest_m: round(min),
      median_m: round(median(ds)),
      conclusive: ds.length >= FEW_PASSES,
      hint: ds.length >= FEW_PASSES ? `autobusy przejeżdżają nie bliżej niż ${round(min)} m — pozycja słupka do sprawdzenia` : 'za mało przejazdów na wniosek',
    });
  }
  return { checked: per.size, far: far.sort((a, b) => b.closest_m - a.closest_m), limit_m: limit };
}

/** Nowy słupek z systemu tablic i jego bezpiecznik (8.1): prostokąt i odległość od śladu linii. */
function newStopCandidates(missing, gps, profile) {
  const limit = profile.thresholds.new_stop_max_track_m;
  return missing.map((st) => {
    let track = null;
    for (const j of gps?.journeys ?? []) {
      if (st.lines?.length && !st.lines.includes(j.line)) continue;
      const d = closestApproach([st.lat, st.lon], j.points, { terminal: true });
      if (d !== null && (track === null || d < track)) track = d;
    }
    const passes = st.inBbox === true && track !== null && track <= limit;
    return {
      stop_id: st.id,
      name: st.name,
      lines: st.lines ?? [],
      in_bbox: st.inBbox,
      track_distance_m: track === null ? null : round(track),
      safety_check: passes ? 'spełniony' : 'niespełniony',
      hint: passes
        ? 'słupka nie ma w rejestrze; bezpiecznik 8.1 spełniony — wpis do rejestru ręcznie, ze źródłem'
        : `słupka nie ma w rejestrze; bezpiecznik 8.1 niespełniony (${st.inBbox !== true ? 'poza prostokątem przewoźnika' : track === null ? 'brak śladu linii' : `ślad linii ${round(track)} m dalej niż ${limit} m`})`,
    };
  });
}

// ------------------------------------------------------------------ warianty i linie

function repeatedStops(variants, source) {
  const out = [];
  for (const [id, stops] of variants) {
    for (let i = 1; i < stops.length; i++) {
      if (stops[i] === stops[i - 1]) out.push({ source, variant: id, stop_id: stops[i], position: i, kind: 'pod rząd' });
    }
    const seen = new Map();
    stops.forEach((s, i) => {
      if (seen.has(s) && stops[i - 1] !== s) out.push({ source, variant: id, stop_id: s, position: i, first_position: seen.get(s), kind: 'ponownie w ciągu' });
      if (!seen.has(s)) seen.set(s, i);
    });
  }
  return out.sort(byStr((x) => `${x.variant}|${String(x.position).padStart(4, '0')}`));
}

function boardVariants(board, registers) {
  const out = { only_in_board: [], only_in_register: [], different_stops: [] };
  if (!board?.variants?.items?.length) return out;
  const boardIds = new Set(board.variants.items.map((v) => v.id));
  const lines = new Set(board.variants.items.map((v) => v.line));
  for (const v of board.variants.items) if (!registers.variants.has(v.id)) out.only_in_board.push({ variant: v.id, line: v.line, destination: v.destination });
  for (const v of registers.variants.values()) if (lines.has(v.line) && !boardIds.has(v.id)) out.only_in_register.push({ variant: v.id, line: v.line, destination: v.destination });
  for (const [id, seq] of board.variants.sequences ?? []) {
    const reg = registers.variants.get(id);
    if (!reg) continue;
    const a = seq;
    const b = reg.stops;
    if (a.join('|') === b.join('|')) continue;
    let i = 0;
    while (i < Math.min(a.length, b.length) && a[i] === b[i]) i++;
    out.different_stops.push({ variant: id, board_stops: a.length, register_stops: b.length, first_difference: i, board_at: a[i] ?? null, register_at: b[i] ?? null });
  }
  for (const k of Object.keys(out)) out[k].sort(byStr((x) => x.variant));
  return out;
}

function lcs(a, b) {
  const dp = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) dp[i][j] = a[i - 1] === b[j - 1] ? dp[i - 1][j - 1] + 1 : Math.max(dp[i - 1][j], dp[i][j - 1]);
  }
  return dp[a.length][b.length];
}

/**
 * `KierAB` wzorców tras Rozkładu7xp wobec kierunku wariantu rejestru. Zgodność oznaczeń
 * ustalamy z większości dopasowanych wzorców (np. A ↔ 0); wzorzec wbrew niej to wpis.
 * Kursów wzorca nie liczymy — kurs ma wzorzec dopiero po złożeniu rozkładu (raport budowy).
 */
function kierAb(patterns, registers) {
  const matched = [];
  const unmatched = [];
  for (const p of patterns ?? []) {
    const seq = (p.stops ?? []).map((s) => s.id);
    let best = null;
    for (const v of registers.variants.values()) {
      if (v.line !== p.line) continue;
      const score = lcs(seq, v.stops) / Math.max(seq.length, v.stops.length, 1);
      if (!best || score > best.score + 1e-9 || (Math.abs(score - best.score) <= 1e-9 && v.id < best.variant.id)) best = { variant: v, score };
    }
    if (!best || best.score < PATTERN_MATCH) {
      unmatched.push({ pattern: p.id, line: p.line, kierAB: p.kierAB, description: p.description ?? null });
      continue;
    }
    matched.push({ pattern: p.id, line: p.line, kierAB: p.kierAB, description: p.description ?? null, variant: best.variant.id, direction: best.variant.direction, match: round(best.score, 2) });
  }
  const votes = new Map();
  for (const m of matched) {
    const k = `${m.kierAB}|${m.direction}`;
    votes.set(k, (votes.get(k) ?? 0) + 1);
  }
  const convention = {};
  for (const ab of [...new Set(matched.map((m) => m.kierAB))].sort()) {
    const d0 = votes.get(`${ab}|0`) ?? 0;
    const d1 = votes.get(`${ab}|1`) ?? 0;
    convention[ab] = d0 === d1 ? null : d0 > d1 ? 0 : 1;
  }
  const contradictions = matched.filter((m) => convention[m.kierAB] !== null && convention[m.kierAB] !== undefined && convention[m.kierAB] !== m.direction)
    .map((m) => ({ ...m, expected_direction: convention[m.kierAB], hint: `wzorzec ${m.pattern} ma KierAB ${m.kierAB}, a wariant ${m.variant} kierunek ${m.direction} (pozostałe wzorce: ${m.kierAB} ↔ ${convention[m.kierAB]}) — kierunek z wariantu` }));
  return { patterns: (patterns ?? []).length, matched: matched.length, convention, contradictions, unmatched };
}

/** Nazwy linii wymieniające miejsca, których nie ma wśród nazw słupków rejestru (Załącznik D). */
function lineNames(lines, stops, profile, source) {
  const names = [...new Set([...stops.values()].map((s) => nameKey(s.stop_name, profile)).filter(Boolean))];
  const out = [];
  for (const l of lines) {
    const text = String(l.name ?? '').trim();
    if (!text) continue;
    const terms = text.split(/\s*(?:\|\||-\s*>|\s-\s|->)\s*/u).map((t) => t.trim()).filter(Boolean);
    const unknown = [...new Set(terms)].filter((t) => {
      const k = nameKey(t, profile);
      return k.length >= 3 && !names.some((n) => n.includes(k) || (n.length >= 4 && k.includes(n)));
    });
    if (unknown.length) out.push({ line: l.line, name: text, unknown_places: unknown, source, hint: 'nazwa linii wymienia miejsce, którego nie ma wśród nazw słupków — nazwa nieaktualna albo literówka' });
  }
  return out.sort(byStr((x) => x.line));
}

function lineNameChanges(boardLines, registers) {
  const out = [];
  for (const b of boardLines ?? []) {
    const reg = registers.lines.get(b.line);
    if (!reg) {
      out.push({ line: b.line, board: b.nameRaw, register: null, hint: 'linia z systemu tablic, której nie ma w rejestrze linii' });
      continue;
    }
    if (reg.carrier_name !== undefined && b.nameRaw && reg.carrier_name !== b.nameRaw) {
      out.push({ line: b.line, board: b.nameRaw, register: reg.carrier_name, hint: 'nazwa w systemie tablic zmieniła się od zasiewu rejestru' });
    }
  }
  return out.sort(byStr((x) => x.line));
}

// ------------------------------------------------------------------ całość

/** Sprawy z Załącznika D, których z danych nie da się wykryć — nie zgadujemy ich. */
export const NOT_DETECTABLE = Object.freeze([
  { what: 'aktualność nazw linii', why: 'dane podają nazwę, nie to, czy obowiązuje; wykrywamy tylko nazwy z miejscami spoza rejestru słupków i zmiany nazwy w systemie tablic' },
  { what: 'która z pozycji spornych jest prawdziwa', why: 'rozstrzyga teren albo ortofotomapa; raport podaje odległości do obiektów OSM i do śladów GPS, bez wyboru' },
  { what: 'zamiana numerów słupków w OSM', why: 'bez drugiego źródła pozycji (oficjalnego feedu z zasiewu) nie wiadomo, która strona ma numery zamienione; wykrywamy numer w kilku miejscach i obiekt daleko od rejestru' },
  { what: 'różnice godzin między listą kursów a rozkładem przystankowym', why: 'to kontrola zewnętrzna budowy (7.1) — ostrzeżenia stoją w raporcie budowy, ze słupkiem i godziną' },
  { what: 'liczba kursów wzorca ze sprzecznym KierAB', why: 'kurs ma wzorzec dopiero po złożeniu rozkładu; uzgadniacz podaje wzorce, budowa — kursy' },
]);

/**
 * @param {object} p
 * @param {object} p.registers   `loadRegisters`
 * @param {Map}    p.stops       `effectiveStops`
 * @param {object} p.profile
 * @param {object} p.trips       wynik `tripProposals`
 * @param {object|null} p.archive  wynik `readArchive`
 * @param {object|null} p.osm      `{stops, shapes}` z `checkStopRefs` i `compareShapes`
 */
export function buildReconciliation({ operator, generatedAt, programVersion, registers, stops, profile, trips, archive, osm, inputs, problems }) {
  const threshold = profile.thresholds.stop_dispute_m;
  const board = archive?.board ?? null;
  const r7 = archive?.rozklad7xp ?? null;

  const boardStops = board?.stops?.items ? positionsVsRegister(board.stops.items, stops, threshold) : null;
  const r7Stops = r7?.stops ? positionsVsRegister(r7.stops, stops, threshold) : null;
  const usedStops = new Set([...registers.variants.values()].flatMap((v) => v.stops));
  const notInBoard = board?.stops?.items ? [...usedStops].filter((id) => !board.stops.items.some((s) => s.id === id)).sort() : null;
  const gpsStops = gpsVsStops(archive?.gps, registers, stops, profile);
  const repeated = [
    ...repeatedStops([...registers.variants.values()].map((v) => [v.id, v.stops]), 'rejestr'),
    ...repeatedStops([...(board?.variants?.sequences ?? new Map())], 'system tablic'),
  ];
  const kier = r7?.patterns ? kierAb(r7.patterns, registers) : null;
  const boardVar = board?.variants ? boardVariants(board, registers) : null;
  const boardLines = board?.lines?.items ?? null;
  const lineSource = boardLines ? 'system tablic (lines)' : 'rejestr linii (carrier_name z zasiewu)';
  const lineHints = lineNames(
    boardLines ? boardLines.map((l) => ({ line: l.line, name: l.name })) : [...registers.lines.values()].map((l) => ({ line: l.line, name: String(l.carrier_name ?? '').replace(new RegExp(`^${l.line.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*-\\s*`, 'u'), '') })),
    stops, profile, lineSource,
  );

  const t = trips;
  const report = {
    v: 1,
    operator,
    generated_at: generatedAt,
    program: programVersion,
    inputs,
    trips: {
      stats: t.stats,
      outside_register: section(t.outside, { note: 'kursy jadące, których klucza nie ma w rejestrze kursów — z najbliższymi kluczami rejestru (±próg wiązania przybliżonego) i godziną startu z rozkładu przystankowego, gdy jest w archiwum' }),
      conflicts: section(t.conflicts, { note: 'sprzeczne brygady albo numery kursów — propozycje tylko-człowiek, dane bez zmian' }),
      departures_outside_register: section(t.departures_outside, { note: 'klucze z odjazdów z pierwszego słupka wariantu (system tablic), których nie ma w rejestrze kursów' }),
      binding_mismatch: section(t.anomalies.binding_mismatch, { note: 'klucz z wiązania w dzienniku różny od klucza z danych pojazdu (wariant, planowy start, typ dnia)' }),
      journeys_without_key: section(t.anomalies.unkeyed),
      several_brigades: section(t.anomalies.multi_brigade),
      several_tasks: section(t.anomalies.multi_task),
      several_vehicles: section(t.anomalies.multi_vehicle, { note: 'jedno wykonanie z kilkoma numerami bocznymi' }),
      task_on_several_keys: section(t.anomalies.task_on_several_keys, { note: 'jeden numer zadania na kilku kluczach w jednej dobie' }),
      day_type_mismatch: section(t.anomalies.day_type_mismatch),
      departures_without_key: section(t.anomalies.departures_without_key),
    },
    stops: {
      disputed: section(disputed(registers)),
      board_far_from_register: boardStops ? section(boardStops.far, { threshold_m: threshold, source_day: board.stops.day }) : null,
      board_not_in_register: boardStops ? section(newStopCandidates(boardStops.missing, archive?.gps, profile)) : null,
      register_not_in_board: notInBoard ? section(notInBoard.map((id) => ({ stop_id: id, name: stops.get(id)?.stop_name ?? null }))) : null,
      rozklad7xp_far_from_register: r7Stops ? section(r7Stops.far, { threshold_m: threshold, source_day: r7.day }) : null,
      rozklad7xp_not_in_register: r7Stops ? section(r7Stops.missing.map((s) => ({ stop_id: s.id, name: s.name }))) : null,
      shared_names: section(sharedNames(stops, profile), { spread_threshold_m: SHARED_NAME_SPREAD_M, note: 'jedna nazwa na słupkach daleko od siebie albo w kilku pisowniach — wyszukiwarki traktują ją jak jedno miejsce; nazw nie zmieniamy' }),
      gps_far_from_stop: section(gpsStops.far, { stops_checked: gpsStops.checked, limit_m: gpsStops.limit_m, journeys: archive?.gps?.journeys?.length ?? 0 }),
    },
    variants: {
      repeated_stop: section(repeated, { note: 'słupek pod rząd to zwykle postój wyrównawczy — zostaje w ciągu (7.2 reguła 9)' }),
      board_vs_register: boardVar ? {
        only_in_board: section(boardVar.only_in_board),
        only_in_register: section(boardVar.only_in_register),
        different_stops: section(boardVar.different_stops),
      } : null,
      kierab: kier ? { patterns: kier.patterns, matched: kier.matched, convention: kier.convention, contradictions: section(kier.contradictions), unmatched: section(kier.unmatched), source_day: r7.day } : null,
    },
    lines: {
      names_with_unknown_places: section(lineHints),
      board_name_changes: boardLines ? section(lineNameChanges(boardLines, registers)) : null,
    },
    osm: osm ? { stops: osm.stops, shapes: { summary: osm.shapes.summary, variants: osm.shapes.variants } } : null,
    not_detectable: NOT_DETECTABLE,
    problems,
  };
  report.summary = summarize(report);
  return report;
}

function summarize(r) {
  const c = (s) => (s && typeof s.count === 'number' ? s.count : null);
  return {
    trips_outside_register: c(r.trips.outside_register),
    trip_conflicts: c(r.trips.conflicts),
    binding_mismatch: c(r.trips.binding_mismatch),
    disputed_stops: c(r.stops.disputed),
    board_far_from_register: c(r.stops.board_far_from_register),
    board_not_in_register: c(r.stops.board_not_in_register),
    rozklad7xp_far_from_register: c(r.stops.rozklad7xp_far_from_register),
    shared_names: c(r.stops.shared_names),
    gps_far_from_stop: c(r.stops.gps_far_from_stop),
    repeated_stop: c(r.variants.repeated_stop),
    kierab_contradictions: c(r.variants.kierab?.contradictions),
    line_names_with_unknown_places: c(r.lines.names_with_unknown_places),
    osm_same_ref_in_several_places: c(r.osm?.stops?.same_ref_in_several_places),
    osm_far_from_register: c(r.osm?.stops?.far_from_register),
    osm_missing: c(r.osm?.stops?.missing_in_osm),
    shapes_changed: r.osm?.shapes?.summary?.changed ?? null,
    shapes_no_path: r.osm?.shapes?.summary?.no_path ?? null,
    problems: r.problems.length,
  };
}
