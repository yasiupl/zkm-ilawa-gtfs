// Przebiegi pod uzgadniaczem (SPEC 8.2) i kontrola słupków po numerze w wycinku OSM (8.1).
//
// Przebieg leży w rejestrze z odciskiem wejścia, a nowy wycinek mapy niczego nie przelicza
// sam: porównujemy, co wyszłoby z trasowania po nowym wycinku, z tym, co jest w rejestrze —
// odcinek po odcinku między kolejnymi słupkami wariantu — i wypisujemy, które odcinki wyszłyby
// inaczej i o ile. Nowa geometria trafia tylko do propozycji; do rejestru wchodzi przez
// `--apply`, razem z wersją mapy, która ją spowodowała.
//
// Odcinki bez zmian przenosimy z dotychczasowego przebiegu bez dotykania punktów: inny
// trasownik niż ten, który policzył przebieg, różniłby się drobiazgami na całej długości,
// a takie drobiazgi nie są zmianą mapy.
import { sha256 } from '../lib/hash.mjs';
import { bearingDeg, distanceM, hausdorffM, lengthM, locateOnPolyline, round, slicePolyline } from './geo.mjs';
import { SAME_STOP_M, buildRoadGraph, canonicalRef, placesOf, route, sameExtract, stopsByRef } from './osm.mjs';

/** Odcinek „wyszedłby inaczej”, gdy nowa trasa odchodzi od dotychczasowej o więcej niż tyle metrów… */
export const SEGMENT_DEVIATION_M = 25;
/** …albo jej długość różni się o więcej niż tyle metrów i tyle procent. */
export const SEGMENT_LENGTH_M = 50;
export const SEGMENT_LENGTH_RATIO = 0.1;
/** Słupek dalej od przebiegu nie wyznacza granicy odcinka (pozycja słupka do sprawdzenia, nie trasa). */
export const STOP_OFF_SHAPE_M = 60;
/** Promień dociągania punktów przebiegu do dróg wycinka. */
const SNAP_M = 60;
/** Odległość, na której liczymy kierunek jazdy na początku i końcu odcinka. */
const BEARING_BASE_M = 15;

const EXAMPLES = 20;
const r5 = (x) => Number(x.toFixed(5));
/** Skrót punktów przebiegu — warunek naniesienia: przebieg w rejestrze jest tym, od którego liczono różnice. */
export const pointsHash = (points) => sha256(JSON.stringify(points)).slice(0, 16);

/** Kierunek jazdy na początku (`end: false`) albo końcu łamanej, liczony na kilkunastu metrach. */
function bearingAt(points, { end = false } = {}) {
  if (points.length < 2) return null;
  const list = end ? [...points].reverse() : points;
  const first = list[0];
  let other = list.at(-1);
  for (const p of list) {
    if (distanceM(first, p) >= BEARING_BASE_M) {
      other = p;
      break;
    }
  }
  if (distanceM(first, other) < 1) return null;
  return end ? bearingDeg(other, first) : bearingDeg(first, other);
}

const pad = (pts) => (pts.length >= 2 ? pts : [pts[0], pts[0]]);

/**
 * Porównanie przebiegów z rejestru z trasowaniem po nowym wycinku.
 * @param {object} p
 * @param {object} p.registers        wynik `loadRegisters`
 * @param {Map}    p.stops            słupki po poprawkach (`effectiveStops`)
 * @param {object} p.extract          `readOsmExtract`
 * @param {string} p.today            data propozycji (YYYY-MM-DD)
 * @param {string} p.programVersion
 */
export function compareShapes({ registers, stops, extract, today, programVersion }) {
  const graph = buildRoadGraph(extract);
  const fp = extract.fingerprint;
  const summary = {
    extract: { file: fp.file, date: fp.date, sha256: fp.sha256, bytes: fp.bytes, format: extract.format, date_source: extract.dateSource },
    road_edges: graph.edges.length,
    shapes: registers.shapes.size,
    same_extract: 0,
    compared: 0,
    unchanged: 0,
    changed: 0,
    no_path: 0,
    outside_extract: 0,
    segments: 0,
    segments_changed: 0,
    segments_no_path: 0,
    segments_outside_extract: 0,
    stops_off_shape: 0,
    tolerance: { deviation_m: SEGMENT_DEVIATION_M, length_m: SEGMENT_LENGTH_M, length_ratio: SEGMENT_LENGTH_RATIO },
  };
  const variants = [];
  const proposals = [];
  if (!graph.edges.length) {
    summary.note = 'Wycinek nie ma dróg przejezdnych dla autobusu (np. same obiekty przystankowe) — porównania przebiegów nie da się policzyć; kontrola słupków po numerze działa.';
  }
  const router = `ztm-gtfs ${programVersion}: trasowanie lokalne po wycinku (najszybsza droga, bez sieci)`;

  for (const shape of [...registers.shapes.values()].sort((a, b) => (a.variant < b.variant ? -1 : 1))) {
    const variant = registers.variants.get(shape.variant);
    const old = shape.fingerprint.osm_extract;
    const entry = { variant: shape.variant, shape_id: shape.shape_id, source: shape.source, old_extract: { file: old.file ?? null, date: old.date, sha256: old.sha256 }, status: null };
    if (sameExtract(shape.fingerprint, extract)) {
      summary.same_extract++;
      entry.status = 'ten sam wycinek';
      variants.push(entry);
      continue;
    }
    if (!graph.edges.length || !variant) {
      entry.status = variant ? 'bez porównania' : 'brak wariantu';
      variants.push(entry);
      continue;
    }
    summary.compared++;
    const pts = shape.points;

    // Słupki na przebiegu, po kolei; słupek z dala od przebiegu nie przesuwa szukania dalej.
    const anchors = [];
    const offShape = [];
    let from = { index: 0, t: 0 };
    for (const id of variant.stops) {
      const s = stops.get(id);
      if (!s) continue;
      const loc = locateOnPolyline([s.stop_lat, s.stop_lon], pts, { from: from.index, fromT: from.t });
      if (!loc) continue;
      if (loc.distance > STOP_OFF_SHAPE_M) {
        offShape.push({ stop: id, distance_m: round(loc.distance) });
        continue;
      }
      const prev = anchors.at(-1);
      // Słupek powtórzony pod rząd (postój wyrównawczy) nie tworzy odcinka.
      if (prev && Math.abs(loc.along - prev.along) < 1) continue;
      anchors.push({ stop: id, ...loc });
      from = loc;
    }
    summary.stops_off_shape += offShape.length;

    const segments = [];
    const pieces = [];
    const last = { index: pts.length - 2, t: 1 };
    const keep = (a, b) => {
      const prev = pieces.at(-1);
      if (prev?.keep) prev.to = b;
      else pieces.push({ keep: true, from: a, to: b });
    };
    if (anchors.length) keep({ index: 0, t: 0 }, anchors[0]);
    for (let i = 1; i < anchors.length; i++) {
      const A = anchors[i - 1];
      const B = anchors[i];
      const stored = pad(slicePolyline(pts, A, B));
      const storedLen = lengthM(stored);
      const r = route(graph, stored[0], stored.at(-1), { snapM: SNAP_M, fromBearing: bearingAt(stored), toBearing: bearingAt(stored, { end: true }) });
      const seg = { from: A.stop, to: B.stop, stored_m: round(storedLen) };
      if (r.failed) {
        seg.status = r.failed === 'snap' ? 'poza drogami wycinka' : 'brak przejazdu';
        keep(A, B);
      } else {
        const deviation = hausdorffM(stored, pad(r.points));
        const diff = r.lengthM - storedLen;
        const changed = deviation > SEGMENT_DEVIATION_M || (Math.abs(diff) > SEGMENT_LENGTH_M && Math.abs(diff) > SEGMENT_LENGTH_RATIO * storedLen);
        Object.assign(seg, { routed_m: round(r.lengthM), length_diff_m: round(diff), deviation_m: round(deviation), status: changed ? 'inaczej' : 'bez zmian' });
        if (changed) pieces.push({ keep: false, points: r.points });
        else keep(A, B);
      }
      segments.push(seg);
    }
    if (anchors.length) keep(anchors.at(-1), last);

    const changed = segments.filter((s) => s.status === 'inaczej');
    const noPath = segments.filter((s) => s.status === 'brak przejazdu');
    const outside = segments.filter((s) => s.status === 'poza drogami wycinka');
    summary.segments += segments.length;
    summary.segments_changed += changed.length;
    summary.segments_no_path += noPath.length;
    summary.segments_outside_extract += outside.length;
    entry.status = noPath.length ? 'brak przejazdu' : changed.length ? 'inaczej' : outside.length === segments.length && segments.length ? 'poza wycinkiem' : 'bez zmian';
    if (entry.status === 'brak przejazdu') summary.no_path++;
    else if (entry.status === 'inaczej') summary.changed++;
    else if (entry.status === 'poza wycinkiem') summary.outside_extract++;
    else summary.unchanged++;
    Object.assign(entry, {
      segments: segments.length,
      segments_changed: changed.length,
      segments_no_path: noPath.length,
      segments_outside_extract: outside.length,
      max_deviation_m: segments.reduce((m, s) => Math.max(m, s.deviation_m ?? 0), 0),
      length_change_m: round(changed.reduce((m, s) => m + s.length_diff_m, 0)),
      changed: changed.slice(0, EXAMPLES),
      no_path: noPath.slice(0, EXAMPLES),
      stops_off_shape: offShape.slice(0, EXAMPLES),
    });
    variants.push(entry);

    if (!changed.length && !noPath.length) continue;
    const id = `shapes:${shape.variant}:points`;
    const current = { points: pts.length, points_sha: pointsHash(pts), osm_extract_sha256: old.sha256 };
    const basis = {
      old_extract: entry.old_extract,
      new_extract: summary.extract,
      tolerance: summary.tolerance,
      segments_changed: changed,
      segments_no_path: noPath,
      segments_outside_extract: outside.slice(0, EXAMPLES),
    };
    const describe = (list) => list.slice(0, 5).map((s) => `${s.from}→${s.to}${s.deviation_m !== undefined ? ` (odejście ${s.deviation_m} m, długość ${s.length_diff_m >= 0 ? '+' : ''}${s.length_diff_m} m)` : ''}`).join(', ');
    if (noPath.length || shape.source !== 'routing') {
      proposals.push({
        id,
        register: 'shapes',
        target: shape.variant,
        field: 'points',
        action: 'check',
        current,
        proposed: null,
        change: null,
        confidence: 'tylko-człowiek',
        basis,
        reason: noPath.length
          ? `W wycinku ${fp.file} (${fp.date}) nie ma przejazdu na odcinkach ${describe(noPath)} — zamknięta droga albo niepełny wycinek; przebieg bez zmian, decyzja człowieka.`
          : `Przebieg ze śladów GPS, a trasowanie po wycinku ${fp.file} (${fp.date}) daje inaczej na odcinkach ${describe(changed)} — ślady zastępuje się nowymi śladami albo ręcznie, nie trasowaniem.`,
      });
      continue;
    }
    const points = [];
    for (const piece of pieces) {
      const part = piece.keep ? slicePolyline(pts, piece.from, piece.to) : piece.points;
      for (const p of part) {
        const q = [r5(p[0]), r5(p[1])];
        const prev = points.at(-1);
        if (!prev || prev[0] !== q[0] || prev[1] !== q[1]) points.push(q);
      }
    }
    proposals.push({
      id,
      register: 'shapes',
      target: shape.variant,
      field: 'points',
      action: 'set',
      current,
      proposed: { points: points.length, osm_extract: { file: fp.file, date: fp.date, sha256: fp.sha256 } },
      change: {
        variant: shape.variant,
        points,
        fingerprint: {
          osm_extract: { file: fp.file, date: fp.date, sha256: fp.sha256, bytes: fp.bytes },
          router,
          computed_at: today,
          passes: 0,
        },
        note: `uzgadniacz ${today}: ${changed.length} z ${segments.length} odcinków przeliczonych po wycinku ${fp.file} (${fp.date}); pozostałe bez zmian z przebiegu z wycinka ${old.date}`,
      },
      confidence: 'niska',
      basis,
      reason: `Po wycinku ${fp.file} (${fp.date}) odcinki ${describe(changed)} wyszłyby inaczej niż w rejestrze (wycinek ${old.date}). Trasowanie lokalne nie jest dowodem — zmiana przebiegu wchodzi tylko na wyraźne polecenie, po obejrzeniu (8.2).`,
    });
  }
  return { summary, variants, proposals };
}

/**
 * Słupki rejestru wobec obiektów przystankowych wycinka po numerze (`ref`) — wskazówki do
 * sprawdzenia w terenie albo na ortofotomapie, nie współrzędne do przepisania (8.1, ODbL).
 * Pozycja zatrzymania i peron z tym samym numerem kilka metrów od siebie to jeden słupek;
 * ten sam numer w dwóch miejscach to wpis do sprawdzenia.
 */
export function checkStopRefs({ stops, registers, extract, profile }) {
  const known = new Set(stops.keys());
  const byRef = stopsByRef(extract, profile, known);
  const disputeM = profile.thresholds.stop_dispute_m;
  const used = new Set([...registers.variants.values()].flatMap((v) => v.stops));
  const element = (o) => `${o.type}/${o.id}`;
  const out = { missing: [], far: [], duplicate: [], unknown: [], non_canonical: [], disputed: [] };
  for (const [id, s] of [...stops].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const objects = byRef.get(id) ?? [];
    if (!objects.length) {
      if (used.has(id)) out.missing.push({ stop_id: id, name: s.stop_name, hint: 'w wycinku nie ma obiektu przystankowego z tym numerem — sprawdzić w terenie i oznaczyć słupek w OSM' });
      continue;
    }
    const places = placesOf(objects).map((pl) => ({
      elements: pl.map(element),
      kinds: [...new Set(pl.map((o) => o.kind).filter(Boolean))].sort(),
      distance_m: round(Math.min(...pl.map((o) => distanceM([s.stop_lat, s.stop_lon], o)))),
    })).sort((a, b) => a.distance_m - b.distance_m);
    if (places.length > 1) {
      out.duplicate.push({ stop_id: id, name: s.stop_name, places, spread_m: round(Math.max(...places.map((p) => p.distance_m)) - places[0].distance_m), hint: `numer ${id} w ${places.length} miejscach odległych o więcej niż ${SAME_STOP_M} m — sprawdzić, który obiekt jest słupkiem` });
    }
    if (places[0].distance_m > disputeM) {
      out.far.push({ stop_id: id, name: s.stop_name, status: s.status, distance_m: places[0].distance_m, elements: places[0].elements, hint: `obiekt OSM z tym numerem ${places[0].distance_m} m od pozycji w rejestrze (próg ${disputeM} m) — sprawdzić w terenie, który punkt jest właściwy` });
    }
    if (s.status === 'sporny') {
      out.disputed.push({ stop_id: id, name: s.stop_name, distance_m: places[0].distance_m, elements: places[0].elements, note: s.note, hint: 'pozycja sporna w rejestrze — odległość do obiektu OSM pomaga wybrać miejsce do sprawdzenia, nie rozstrzyga' });
    }
  }
  for (const [ref, objects] of [...byRef].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    if (!known.has(ref)) out.unknown.push({ ref, elements: objects.map(element), hint: 'numer, którego nie ma w rejestrze słupków — słupek zlikwidowany, nowy albo literówka w OSM' });
    for (const o of objects) {
      if (o.tag.includes(';')) out.non_canonical.push({ ref: o.tag, element: element(o), hint: 'kilka numerów w jednym obiekcie — jeden słupek to jeden obiekt z jednym numerem' });
      else if (canonicalRef(o.ref, profile, known) !== o.ref) out.non_canonical.push({ ref: o.tag, element: element(o), hint: `numer w innej postaci niż w rejestrze (${canonicalRef(o.ref, profile, known)})` });
    }
  }
  // Wpis z kilkoma numerami (`a;b`) występuje pod każdym z nich — w raporcie raz.
  const seen = new Set();
  out.non_canonical = out.non_canonical.filter((e) => {
    const k = `${e.element}|${e.ref}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  const section = (list) => ({ count: list.length, examples: list.slice(0, EXAMPLES) });
  return {
    extract: { file: extract.fingerprint.file, date: extract.fingerprint.date, sha256: extract.fingerprint.sha256 },
    osm_refs: byRef.size,
    register_stops: stops.size,
    missing_in_osm: section(out.missing),
    far_from_register: section(out.far),
    same_ref_in_several_places: section(out.duplicate),
    ref_not_in_register: section(out.unknown),
    ref_non_canonical: section(out.non_canonical),
    disputed_stops: section(out.disputed),
    note: 'Wskazówki do sprawdzenia w terenie albo na ortofotomapie. Współrzędnych z rejestru do OpenStreetMap nie przepisujemy (8.1, ODbL i zasady importów).',
  };
}
