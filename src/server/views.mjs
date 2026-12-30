// Treści własnego API (9.2) i dotychczasowych ścieżek (9.4), wyprowadzone z rdzenia:
// bieżącego wydania GTFS, rejestrów i silnika RT. Nic tu nie jest źródłem prawdy — liczby
// kursów idą z wydania, nie z rejestru (zasada 2), a kształty dotychczasowych odpowiedzi
// są nadzbiorem tego, co wydawała pierwsza implementacja.
//
// Wszystko, co zależy tylko od wydania i rejestrów, liczymy raz na wersję stanu
// (`op.memo`), a nie na żądanie (NF7).
import { parseKey, qualify } from '../key.mjs';
import { formatHms, isoLocal, serviceTimeToEpochMs, epochMsToServiceTime, compactDate } from '../lib/time.mjs';
import { PROGRAM } from '../version.mjs';
import { REGISTER_STATUS } from './keys.mjs';

const byLine = (a, b) => String(a).localeCompare(String(b), 'pl', { numeric: true });
const lineKey = (line) => String(line ?? '').replaceAll('-', '');
/** Dotychczasowe wartości były zapisane bez polskich znaków (`zastapiony`, `przewoznik`). */
const legacyWord = (s) => (s === null || s === undefined ? s : String(s).normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/ł/g, 'l').replace(/Ł/g, 'L'));
const round1 = (x) => (x === null || x === undefined ? null : Math.round(x * 10) / 10);

/** Zdanie atrybucji z marki: `{publisher}` i `{operator}` podstawiane z konfiguracji (12). */
export function attribution(brand, profile) {
  return String(brand.texts.attribution)
    .replaceAll('{publisher}', brand.name)
    .replaceAll('{operator}', profile.attribution?.name ?? profile.agency.name);
}

/**
 * Identyfikator słupka w zapisie źródła (np. `00501`) i z powrotem w postaci kanonicznej
 * (`005-01`) — według wzorca z profilu, bez wiedzy o konkretnym przewoźniku. Dotychczasowe
 * `/v1/stops*` i `/v1/trips/*` podawały zapis źródła; GTFS i rejestry mają kanoniczny.
 */
export function stopIdCodec(profile) {
  const spec = Object.values(profile.sources ?? {}).map((s) => s.stop_id).find((s) => s?.pattern && s?.format);
  if (!spec) return { toCanonical: (id) => String(id), toSource: (id) => String(id) };
  const re = new RegExp(spec.pattern, 'u');
  const toCanonical = (id) => (re.test(String(id)) ? String(id).replace(re, spec.format) : String(id));
  const tokens = spec.format.split(/(\$\d+)/).filter(Boolean);
  const groups = tokens.filter((t) => /^\$\d+$/.test(t)).map((t) => Number(t.slice(1)));
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const inverse = new RegExp(`^${tokens.map((t) => (/^\$\d+$/.test(t) ? '(.+?)' : esc(t))).join('')}$`, 'u');
  const toSource = (canonical) => {
    const m = inverse.exec(String(canonical));
    if (!m) return String(canonical);
    const parts = [];
    groups.forEach((n, i) => { parts[n] = m[i + 1]; });
    const candidate = parts.filter((p) => p !== undefined).join('');
    // Odwrotność przyjmujemy tylko wtedy, gdy wraca do tego samego identyfikatora.
    return toCanonical(candidate) === String(canonical) ? candidate : String(canonical);
  };
  return { toCanonical, toSource };
}

/** Liczby kursów wariantów z bieżącego wydania, po kluczach `trip_id` (6.3), nie z rejestru. */
export function variantTripCounts(op) {
  return op.memo('variant-trip-counts', () => {
    const dayTypes = op.profile.day_types ?? [];
    const zero = () => Object.fromEntries([...dayTypes.map((t) => [t, 0]), ['total', 0]]);
    const byFeatures = new Map();
    const counts = new Map();
    for (const v of op.registers?.variants?.values() ?? []) {
      byFeatures.set(`${lineKey(v.line)}|${v.variant_no}|${v.direction}`, v.id);
      counts.set(v.id, zero());
    }
    let unassigned = 0;
    for (const tripId of op.gtfs?.trips.keys() ?? []) {
      let k;
      try {
        k = parseKey(tripId, { ownVariantRange: op.profile.key?.own_variant_range });
      } catch {
        unassigned++;
        continue;
      }
      const id = byFeatures.get(`${k.line}|${k.variantNo}|${k.direction}`);
      if (!id) { unassigned++; continue; }
      const c = counts.get(id);
      c[k.dayType] = (c[k.dayType] ?? 0) + 1;
      c.total++;
    }
    return { counts, unassigned };
  });
}

const byDayType = ({ total, ...dayTypes }) => dayTypes;

/** `v1/variants` (9.2) — rejestr linii i wariantów z liczbą kursów z bieżącego wydania. */
export function variantsView(op, { routeId = null } = {}) {
  const base = op.memo('v1-variants', () => {
    const { counts } = variantTripCounts(op);
    const routeOf = new Map([...(op.registers?.lines?.values() ?? [])].map((l) => [l.line, l.route_id]));
    return {
      operator: op.slug,
      release: op.release?.name ?? null,
      feed_version: op.release?.feedVersion ?? null,
      routes: [...(op.registers?.lines?.values() ?? [])].map((l) => ({
        route_id: l.route_id, route_short_name: l.line, route_long_name: l.name ?? '', route_color: l.color ?? null, route_text_color: l.text_color ?? null,
      })),
      variants: [...(op.registers?.variants?.values() ?? [])].map((v) => ({
        variant_id: v.id,
        route_id: routeOf.get(v.line) ?? null,
        route_short_name: v.line,
        variant_no: v.variant_no,
        direction_id: v.direction,
        trip_headsign: v.destination,
        stop_ids: [...v.stops],
        basic: !!v.basic,
        basic_note: v.basic_note ?? null,
        trip_count: counts.get(v.id).total,
        trips_by_day_type: byDayType(counts.get(v.id)),
      })),
    };
  });
  if (routeId === null) return base;
  return { ...base, routes: base.routes.filter((r) => r.route_id === routeId), variants: base.variants.filter((v) => v.route_id === routeId) };
}

/**
 * `v1/trip-register` (9.2) — migawka kursów. `operator_trip_id` zwraca wyłącznie klucze
 * aktywne (6.6): wpisy zastąpione są w rejestrze po to, żeby czytać historię.
 */
export function tripRegisterView(op, { operatorTripId = null, tripId = null, routeId = null, dayType = null } = {}) {
  if (operatorTripId === null && tripId === null && routeId === null && dayType === null) {
    return op.memo('v1-trip-register', () => tripRegisterOf(op, {}));
  }
  return tripRegisterOf(op, { operatorTripId, tripId, routeId, dayType });
}

function tripRegisterOf(op, { operatorTripId = null, tripId = null, routeId = null, dayType = null }) {
  const all = [...(op.registers?.trips?.values() ?? [])];
  let trips = all;
  if (operatorTripId !== null) trips = trips.filter((t) => t.status === 'aktywny' && String(t.operator_trip_id ?? '') === operatorTripId);
  if (tripId !== null) trips = trips.filter((t) => t.key === tripId);
  if (routeId !== null || dayType !== null) {
    const lines = new Set([...(op.registers?.lines?.values() ?? [])].filter((l) => l.route_id === routeId).map((l) => lineKey(l.line)));
    trips = trips.filter((t) => {
      try {
        const k = parseKey(t.key);
        return (routeId === null || lines.has(k.line)) && (dayType === null || k.dayType === dayType);
      } catch {
        return false;
      }
    });
  }
  const active = all.filter((t) => t.status === 'aktywny');
  return {
    operator: op.slug,
    register_sha256: op.registers?.hashes?.['trips.json'] ?? null,
    summary: {
      trip_count: all.length,
      active_count: active.length,
      with_operator_trip_id_count: active.filter((t) => t.operator_trip_id).length,
      with_block_id_count: active.filter((t) => t.block_id).length,
    },
    trips: trips.map(({ key, status, confirmations, ...t }) => ({ trip_id: key, ...t, confirmation_count: confirmations ?? null, status: REGISTER_STATUS[status] ?? status })),
  };
}

/* ——— dotychczasowe kształty (9.4) ——————————————————————————————————— */

/** `/v1/warianty` — dotychczasowy kształt (`warianty[]` z `linia`, `wariant`, `kierunek`, …). */
export function legacyVariants(op, { line = null } = {}) {
  const base = op.memo('v1-warianty', () => {
    const { counts } = variantTripCounts(op);
    const stops = op.registers?.stops ?? new Map();
    // Najdłuższy wariant linii w kierunku (pole dotychczasowe `najdluzszy`).
    const longest = new Map();
    for (const v of op.registers?.variants?.values() ?? []) {
      const k = `${v.line}|${v.direction}`;
      if (!longest.has(k) || v.stops.length > longest.get(k).stops.length) longest.set(k, v);
    }
    return {
      zrodlo: {
        rejestr: 'lines.json',
        sha256: op.registers?.hashes?.['lines.json'] ?? null,
        wydanie: op.release?.name ?? null,
        feed_version: op.release?.feedVersion ?? null,
        uwaga: 'Liczba kursów policzona z bieżącego wydania, nie z rejestru.',
      },
      linie: [...(op.registers?.lines?.values() ?? [])].map((l) => ({
        id: l.line,
        symbol: l.line,
        nazwa: l.name || l.carrier_name || null,
        zrodlo: l.source ?? null,
        route_id: l.route_id,
        color: l.color ?? null,
        text_color: l.text_color ?? null,
      })),
      warianty: [...(op.registers?.variants?.values() ?? [])].map((v) => ({
        id: v.id,
        linia: v.line,
        wariant: v.variant_no,
        kierunek: v.direction,
        kierunek_opis: v.carrier_destination ?? v.destination ?? null,
        podstawowy: !!v.basic,
        zrodlo_podstawowego: v.basic_note ?? null,
        kursow: counts.get(v.id)?.total ?? 0,
        najdluzszy: longest.get(`${v.line}|${v.direction}`) === v,
        status: legacyWord(v.status ?? null),
        przystanki: v.stops.map((id) => {
          const s = stops.get(id);
          return { id, nazwa: s?.stop_name ?? id, lat: s?.stop_lat ?? null, lon: s?.stop_lon ?? null };
        }),
        // nadzbiór: pola 1.0.0
        destination: v.destination ?? null,
        trips: counts.get(v.id),
      })),
    };
  });
  if (line === null) return base;
  return { ...base, warianty: base.warianty.filter((w) => String(w.linia) === line) };
}

/**
 * `/v1/kursy` — dotychczasowy kształt rejestru kursów. Pole numeru kursu przewoźnika nazywało
 * się w pierwszej implementacji `numer` + nazwa przewoźnika; nazw przewoźników w kodzie nie
 * ma (zasada 13), więc nazwę pola składamy z profilu (pytanie w `.praca/pytania-SERWER.md`).
 */
export function legacyTripRegister(op, { line = null, number = null, key = null } = {}) {
  const numberField = legacyNumberField(op.profile);
  const base = op.memo('v1-kursy', () => {
    const variantsByFeatures = new Map([...(op.registers?.variants?.values() ?? [])].map((v) => [`${lineKey(v.line)}|${v.variant_no}|${v.direction}`, v]));
    const all = [...(op.registers?.trips?.values() ?? [])].map((t) => {
      let k = null;
      try { k = parseKey(t.key, { ownVariantRange: op.profile.key?.own_variant_range }); } catch { /* klucz spoza schematu zostaje bez cech */ }
      const variant = k ? variantsByFeatures.get(`${k.line}|${k.variantNo}|${k.direction}`) : null;
      const inRelease = op.gtfs?.trips.get(t.key);
      return {
        klucz: t.key,
        wariant: variant?.id ?? null,
        linia: variant?.line ?? k?.line ?? null,
        typDnia: k?.dayType ?? null,
        start: k ? k.startMin : null,
        slupkow: inRelease ? inRelease.stops.length : (variant ? variant.stops.length : null),
        [numberField]: t.operator_trip_id ?? null,
        brygada: t.block_id ?? null,
        status: legacyWord(t.status),
        zrodloNumeru: t.operator_trip_id ? (t.source ?? null) : null,
        potwierdzono: t.operator_trip_id ? (t.checked_at ?? null) : null,
        // nadzbiór: pola 1.0.0
        operator_trip_id: t.operator_trip_id ?? null,
        block_id: t.block_id ?? null,
        successor: t.successor ?? null,
        replaced_on: t.replaced_on ?? null,
      };
    });
    const active = all.filter((t) => t.status === 'aktywny');
    return {
      zrodlo: { rejestr: 'trips.json', sha256: op.registers?.hashes?.['trips.json'] ?? null },
      podsumowanie: {
        kursow: all.length,
        aktywnych: active.length,
        zNumerem: active.filter((t) => t.operator_trip_id).length,
        zBrygada: active.filter((t) => t.block_id).length,
      },
      kursy: all,
    };
  });
  let kursy = base.kursy;
  if (line !== null) kursy = kursy.filter((k) => String(k.linia) === line);
  // Numer przewoźnika → wpis aktywny (dokumentacja dotychczasowej ścieżki i 6.6).
  if (number !== null) kursy = kursy.filter((k) => k.status === 'aktywny' && String(k.operator_trip_id ?? '') === number);
  if (key !== null) kursy = kursy.filter((k) => k.klucz === key);
  return kursy === base.kursy ? base : { ...base, kursy };
}

/** Nazwa pola numeru kursu w dotychczasowym `/v1/kursy`: `numer` + pierwszy człon nazwy przewoźnika. */
export function legacyNumberField(profile) {
  const word = String(profile.agency?.name ?? '').split(/\s+/)[0] || 'Operator';
  return `numer${word.charAt(0).toUpperCase()}${word.slice(1).toLowerCase()}`;
}

/** `/v1/lines` — linie z celami i liczbą wariantów (z rejestru; wycofywana → GTFS). */
export function legacyLines(op) {
  return op.memo('v1-lines', () => {
    const variants = [...(op.registers?.variants?.values() ?? [])];
    const routes = [...(op.gtfs?.routes.values() ?? [])];
    const lines = op.registers?.lines?.size
      ? [...op.registers.lines.values()].map((l) => ({ id: l.line, name: l.name || l.carrier_name || null, route_id: l.route_id }))
      : routes.map((r) => ({ id: r.route_short_name, name: r.route_long_name || null, route_id: r.route_id }));
    return {
      lines: lines.sort((a, b) => byLine(a.id, b.id)).map((l) => {
        const mine = variants.filter((v) => v.line === l.id);
        const basic = mine.filter((v) => v.basic);
        const uniq = (list) => [...new Set(list.map((v) => v.destination).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'pl'));
        return {
          id: l.id,
          name: l.name,
          termini: uniq(basic.length ? basic : mine),
          directions: uniq(mine),
          variants: mine.length,
          route_id: l.route_id,
        };
      }),
    };
  });
}

/** `/v1/stops` — słupki bieżącego wydania (wycofywana → `gtfs/static.zip`). */
export function legacyStops(op) {
  return op.memo('v1-stops', () => {
    const codec = stopIdCodec(op.profile);
    const stops = [...(op.gtfs?.stops.values() ?? [])].filter((s) => s.lat !== null && s.lon !== null);
    return {
      stops: stops
        .sort((a, b) => a.stop_name.localeCompare(b.stop_name, 'pl') || a.stop_id.localeCompare(b.stop_id))
        .map((s) => ({
          id: codec.toSource(s.stop_id),
          name: s.stop_name,
          base_name: s.stop_name,
          post: null,
          lat: s.lat,
          lon: s.lon,
          lines: op.gtfs.linesAtStop.get(s.stop_id) ?? [],
          stop_id: s.stop_id,
        })),
    };
  });
}

/** Odchyłki kursów związanych z pojazdami: `trip_id|start_date` → sekundy (z `trip-updates`). */
function delaysFromTripUpdates(feedJson) {
  const out = new Map();
  for (const e of feedJson?.entity ?? []) {
    const tu = e.trip_update;
    if (!tu?.trip?.trip_id) continue;
    const stu = tu.stop_time_update?.[0];
    const delay = stu?.departure?.delay ?? stu?.arrival?.delay ?? tu.delay ?? null;
    if (delay === null || delay === undefined) continue;
    out.set(`${tu.trip.trip_id}|${tu.trip.start_date ?? ''}`, Number(delay));
  }
  return out;
}

/**
 * `/v1/stops/{id}/departures` — najbliższe odjazdy słupka z bieżącego wydania (usługi aktywne
 * w dobie obsługi), z odchyłką związanego pojazdu z `trip-updates`. Bez zapytań do źródła —
 * pierwsza implementacja odpytywała tu system tablic przy każdym żądaniu.
 */
export function legacyDepartures(op, rawId, { limit = 10, nowMs, rt }) {
  const codec = stopIdCodec(op.profile);
  const stopId = op.gtfs?.stops.has(rawId) ? rawId : codec.toCanonical(rawId);
  const stop = op.gtfs?.stops.get(stopId);
  if (!stop) return null;
  const tz = op.profile.tz;
  const day = op.serviceDay(nowMs);
  const active = op.gtfs.servicesOn(day);
  const nowSecs = epochMsToServiceTime(day, nowMs, tz);
  const delays = delaysFromTripUpdates(rt?.tripUpdates?.json);
  const list = (op.gtfs.departures.get(stopId) ?? [])
    .filter((d) => active.has(d.trip.service_id) && d.dep >= nowSecs - 60)
    .slice(0, limit)
    .map((d) => {
      const scheduledMs = serviceTimeToEpochMs(day, d.dep, tz);
      const delay = delays.get(`${d.trip.trip_id}|${compactDate(day)}`) ?? null;
      const estimatedMs = delay === null ? null : scheduledMs + delay * 1000;
      return {
        line: op.gtfs.lineOf(d.trip),
        headsign: d.trip.trip_headsign || null,
        scheduled: formatHms(d.dep),
        scheduled_at: Math.round(scheduledMs / 1000),
        estimated: estimatedMs === null ? null : Math.round(estimatedMs / 1000),
        delay,
        realtime: delay !== null,
        trip_id: d.trip.trip_id,
        trip_source: 'schedule',
        // nadzbiór: czasy w ISO 8601 ze strefą przewoźnika (9.3)
        scheduled_time: isoLocal(scheduledMs, tz),
        estimated_time: estimatedMs === null ? null : isoLocal(estimatedMs, tz),
        service_date: day,
      };
    });
  const lastOk = op.snapshot?.last_ok_ms ?? null;
  return {
    stop: { id: codec.toSource(stopId), name: stop.stop_name, lat: stop.lat, lon: stop.lon, lines: op.gtfs.linesAtStop.get(stopId) ?? [], stop_id: stopId },
    age_seconds: lastOk === null ? null : Math.max(0, Math.round((nowMs - lastOk) / 1000)),
    departures: list,
  };
}

/** `/v1/trips/{id}` — przebieg kursu z godzinami z bieżącego wydania. */
export function legacyTrip(op, tripId) {
  const trip = op.gtfs?.trips.get(tripId);
  if (!trip) return null;
  const codec = stopIdCodec(op.profile);
  return {
    trip_id: trip.trip_id,
    line: op.gtfs.lineOf(trip),
    headsign: trip.trip_headsign || null,
    service: trip.service_id,
    source: 'schedule',
    stops: trip.stops.map((s) => ({
      id: codec.toSource(s.stop_id),
      name: op.gtfs.stops.get(s.stop_id)?.stop_name ?? s.stop_id,
      time: formatHms(s.dep ?? s.arr),
      stop_id: s.stop_id,
    })),
    route_id: trip.route_id,
    direction_id: trip.direction_id === '' ? null : Number(trip.direction_id),
    block_id: trip.block_id || null,
    trip: qualify(op.slug, trip.trip_id),
  };
}

/** Statystyki silnika RT bez wyjątku na zewnątrz (diagnostyka nie może położyć `status`). */
export function engineStats(op, nowMs, log) {
  try {
    const s = op.engine.stats?.(nowMs) ?? null;
    return s && typeof s.then !== 'function' ? s : null;
  } catch (e) {
    log?.error('rt-stats', e);
    return null;
  }
}

function validRange(op) {
  const fi = op.gtfs?.feedInfo;
  return fi?.feed_start_date && fi?.feed_end_date ? `${fi.feed_start_date}–${fi.feed_end_date}` : null;
}

/** Stan jednego przewoźnika w `status` (CONTRACTS 11) — bez ścieżek na dysku. */
export function operatorStatus(op, nowMs, { log, modules } = {}) {
  const stats = engineStats(op, nowMs, log);
  const nightly = op.nightly();
  const age = op.snapshotAgeS(nowMs);
  return {
    ready: op.ready(nowMs),
    name: op.profile.agency.name,
    release: op.release?.name ?? null,
    feed_version: op.release?.feedVersion ?? null,
    release_loaded_at: op.release ? isoLocal(op.release.loadedMs, op.profile.tz) : null,
    snapshot_age_s: age === null ? null : round1(age),
    snapshot_attempt: op.snapshot?.attempt ? {
      result: op.snapshot.attempt.result ?? null,
      at: Number.isFinite(op.snapshot.attempt.t_ms) ? isoLocal(op.snapshot.attempt.t_ms, op.profile.tz) : null,
    } : null,
    bound_count: stats?.vehicles?.bound ?? null,
    unbound_count: stats?.vehicles?.unbound ?? null,
    binding_levels: stats?.levels ?? null,
    binding_conflict_count: stats?.conflicts_total ?? null,
    calendar_mismatch: Number.isFinite(stats?.calendar_mismatch) ? stats.calendar_mismatch > 0 : null,
    delay_s: stats?.delay ?? null,
    service_date: op.serviceDay(nowMs),
    day_type: op.dayTypeOf(op.serviceDay(nowMs)),
    gate: nightly ? {
      passed: nightly.gate_passed ?? null,
      finding_counts: nightly.findings ?? null,
      ended_at: Number.isFinite(nightly.build_end_ms) ? isoLocal(nightly.build_end_ms, op.profile.tz) : null,
      feed_version: nightly.feed_version ?? null,
      release: nightly.release ?? null,
    } : null,
    modules,
  };
}

/** Liczba pojazdów w surowej odpowiedzi migawki. */
function rawVehicleCount(op) {
  const body = op.snapshot?.vehicles?.body;
  return Array.isArray(body) ? body.length : 0;
}

/**
 * `status` instancji (13.4, CONTRACTS 11) z polami dotychczasowej odpowiedzi dla przewoźnika
 * `focus` (z prefiksu adresu albo domyślnego).
 */
export function statusView({ cfg, operators, focus, nowMs, log }) {
  const enabled = { siri: !!cfg.instance.modules.siri, netex: !!cfg.instance.modules.netex };
  const modules = Object.keys(enabled).filter((name) => enabled[name]);
  const ops = {};
  for (const op of operators.values()) ops[op.slug] = operatorStatus(op, nowMs, { log, modules });
  const ready = Object.values(ops).every((o) => o.ready);
  const f = focus;
  const fs = ops[f.slug];
  const bound = fs.bound_count ?? 0;
  const unbound = fs.unbound_count ?? 0;
  const releasesIndex = f.releasesIndex?.() ?? null;
  return {
    ready,
    publisher: cfg.brand.name,
    official: !!cfg.brand.official,
    program: PROGRAM,
    now: isoLocal(nowMs, f.profile.tz),
    operators: ops,
    // ——— szczegóły przewoźnika `operator` ———
    operator: f.slug,
    ok: true,
    brand: { publisher: cfg.brand.name, official: !!cfg.brand.official, attribution: attribution(cfg.brand, f.profile) },
    realtime: { vehicle_count: rawVehicleCount(f), in_service_count: bound + unbound, bound_count: bound, unbound_count: unbound, snapshot_age_s: fs.snapshot_age_s },
    schedule: {
      loaded: !!f.release,
      release: f.release?.name ?? null,
      feed_publisher_name: f.gtfs?.feedInfo?.feed_publisher_name ?? null,
      feed_version: f.release?.feedVersion ?? null,
      feed_start_date: f.gtfs?.feedInfo?.feed_start_date || null,
      feed_end_date: f.gtfs?.feedInfo?.feed_end_date || null,
      stop_count: f.gtfs?.stops.size ?? 0,
      route_count: f.gtfs?.routes.size ?? 0,
      trip_count: f.gtfs?.trips.size ?? 0,
      service_ids: f.gtfs ? [...f.gtfs.services.keys()] : [],
      service_ids_today: f.gtfs ? [...f.gtfs.servicesOn(fs.service_date)] : [],
      release_loaded_at: fs.release_loaded_at,
    },
    day_type: fs.day_type,
    release_index: releasesIndex ? { count: releasesIndex.wydan ?? releasesIndex.wydania?.length ?? null, current: releasesIndex.aktualne ?? null } : null,
    siri: { enabled: enabled.siri, profile: 'SIRI-Lite (CEN/TS 15531)', paths: [`/${f.slug}/siri/vehicle-monitoring`, `/${f.slug}/siri/stop-monitoring`], own_state: false },
    netex: { enabled: enabled.netex, profile: 'NeTEx (CEN/TS 16614), profil minimalny', path: `/${f.slug}/netex.zip` },
  };
}

/** `/v1/summary` — krótki stan (wycofywana → `status`). */
export function legacySummary(op, nowMs, log) {
  const stats = engineStats(op, nowMs, log);
  const bound = stats?.vehicles?.bound ?? 0;
  const unbound = stats?.vehicles?.unbound ?? 0;
  const age = op.snapshotAgeS(nowMs);
  const day = op.serviceDay(nowMs);
  return {
    updated: isoLocal(nowMs, op.profile.tz),
    vehicles: {
      in_service: bound + unbound,
      age_seconds: age === null ? null : Math.round(age),
      matched: { inService: bound + unbound, schedule: bound, live: 0, none: unbound },
    },
    network: {
      stops: op.gtfs?.stops.size ?? 0,
      lines: op.gtfs?.routes.size ?? 0,
      variants: op.registers?.variants?.size ?? 0,
    },
    schedule: {
      source: op.release ? 'schedule' : null,
      feed_version: op.release?.feedVersion ?? null,
      valid: validRange(op),
      trips: op.gtfs?.trips.size ?? 0,
      services_today: op.gtfs ? [...op.gtfs.servicesOn(day)] : [],
    },
    day_type_today: op.dayTypeOf(day),
  };
}
