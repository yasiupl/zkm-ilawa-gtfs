// Kanały GTFS Realtime (11.3–11.6): VehiclePositions, TripUpdates, Alerts.
//
// Kanały są funkcją migawki, wydania i chwili (11.1) — nic tu nie czyta zegara ani dysku,
// więc test i odtwarzacz sprawdzają je na archiwum z chwilą podaną z zewnątrz. Wiązanie od
// chwili nie zależy; chwila decyduje tylko o czasie życia ramki (11.2): pojazd jest w kanale,
// dopóki od **jego** odczytu minęło najwyżej `frame_ttl_s`. Gdy pobieracz stoi, kanały same
// pustoszeją — zostaje rozkład, a nie pojazdy-widma.
//
// Wynik to obiekty w postaci pól `gtfs-realtime.proto` (snake_case, wyliczenia nazwami);
// `encodeBoth` daje z nich protobuf i zapis JSON protokołu tej samej wiadomości (11.6).
import { encodeBoth } from '../lib/protobuf.mjs';
import { compactDate } from '../lib/time.mjs';
import { bindVehicles, nextStopOf } from './bind.mjs';
import { keyLine } from './schedule.mjs';
import { parseSnapshot } from './source.mjs';
import { describe } from './stats.mjs';

export const GTFS_RT_VERSION = '2.0';

const seconds = (ms) => Math.floor(ms / 1000);

/** Nagłówek (11.6): `timestamp` to czas pobrania migawki, nie żądania. */
export function feedHeader(fetchedMs, schedule) {
  return {
    gtfs_realtime_version: GTFS_RT_VERSION,
    incrementality: 'FULL_DATASET',
    timestamp: Number.isFinite(fetchedMs) ? seconds(fetchedMs) : null,
    feed_version: schedule?.feedVersion ?? null,
  };
}

/** Opis pojazdu (11.3): numer boczny kanoniczny; tablica tylko za zgodą profilu. */
export function vehicleDescriptor(vehicle, profile) {
  const d = { id: vehicle.side, label: vehicle.side };
  if (profile.vehicles?.publish_plates === true && vehicle.plate) d.license_plate = vehicle.plate;
  return d;
}

/**
 * Opis kursu: przy wiązaniu pełny (start w czasie doby obsługi, data obsługi); bez wiązania
 * tylko linia i kierunek, gdy linia jest w wydaniu — żadnego `UNSCHEDULED` (6.7).
 */
export function tripDescriptor({ vehicle, binding }, schedule) {
  if (binding.level !== null) {
    return {
      trip_id: binding.tripId,
      route_id: binding.trip.route_id,
      direction_id: binding.trip.direction_id,
      start_time: binding.startTime,
      start_date: compactDate(binding.serviceDate),
      schedule_relationship: 'SCHEDULED',
    };
  }
  const routeId = vehicle.line === null || vehicle.line === undefined ? null : schedule?.routeByLine.get(keyLine(vehicle.line));
  if (!routeId) return null;
  return { route_id: routeId, direction_id: vehicle.direction === 0 || vehicle.direction === 1 ? vehicle.direction : null };
}

/** Pojazd w czasie życia ramki w chwili `nowMs` (11.2). */
export const isLive = (vehicle, nowMs, profile) => nowMs - vehicle.readMs <= profile.vehicles.frame_ttl_s * 1000;

function vehiclePositionEntity(r, schedule, profile) {
  const { vehicle, next } = r;
  const vp = { trip: tripDescriptor(r, schedule), vehicle: vehicleDescriptor(vehicle, profile) };
  // Bez azymutu i prędkości (4.2): źródło ich nie podaje wiarygodnie.
  if (Number.isFinite(vehicle.lat) && Number.isFinite(vehicle.lon)) vp.position = { latitude: vehicle.lat, longitude: vehicle.lon };
  if (next) {
    vp.current_stop_sequence = next.seq;
    vp.stop_id = next.stop_id;
    vp.current_status = 'IN_TRANSIT_TO';
  }
  vp.timestamp = seconds(vehicle.readMs);
  return { id: vehicle.side, vehicle: vp };
}

/**
 * TripUpdate (11.4): jeden na wykonanie związane z pojazdem, z co najmniej jednym
 * `StopTimeUpdate` — dla następnego słupka, z odchyłką pojazdu jako `delay`. Bez słupka
 * na kursie albo bez odchyłki nie ma czego podać, więc pojazd ma tylko pozycję.
 */
function tripUpdateEntity(r, schedule, profile) {
  const { vehicle, next } = r;
  return {
    id: vehicle.side,
    trip_update: {
      trip: tripDescriptor(r, schedule),
      vehicle: vehicleDescriptor(vehicle, profile),
      stop_time_update: [{
        stop_sequence: next.seq,
        stop_id: next.stop_id,
        arrival: { delay: vehicle.delaySec },
        departure: { delay: vehicle.delaySec },
        schedule_relationship: 'SCHEDULED',
      }],
      timestamp: seconds(vehicle.readMs),
    },
  };
}

const firstLine = (s) => String(s ?? '').split(/\r?\n/).map((x) => x.trim()).find(Boolean) ?? '';

/**
 * Alerty (11.5) z komunikatów przewoźnika. Adresat: linie i słupki wskazane w komunikacie,
 * o ile są w wydaniu, a w pozostałych przypadkach przewoźnik (`agency_id` z wydania).
 */
function alertEntities(messages, schedule, profile) {
  const out = [];
  const skipped = [];
  if (!schedule) return { entities: out, skipped: messages.map((m) => m.id) };
  const seen = new Set();
  for (const m of messages) {
    const id = `alert-${m.id}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const informed = [];
    const routes = new Set();
    for (const line of m.lines ?? []) {
      const routeId = schedule.routeByLine.get(keyLine(line));
      if (routeId && !routes.has(routeId)) {
        routes.add(routeId);
        informed.push({ route_id: routeId });
      }
    }
    for (const stop of m.stops ?? []) if (schedule.stops.has(stop)) informed.push({ stop_id: stop });
    if (!informed.length && schedule.agencyId) informed.push({ agency_id: schedule.agencyId });
    if (!informed.length) {
      skipped.push(m.id); // wydanie bez agency_id i komunikat bez znanej linii — nie ma adresata
      continue;
    }
    const language = m.lang ?? profile.agency?.lang ?? null;
    const translated = (text) => ({ translation: [{ text, language }] });
    const period = m.start_ms !== null || m.end_ms !== null
      ? { start: m.start_ms === null ? null : seconds(m.start_ms), end: m.end_ms === null ? null : seconds(m.end_ms) }
      : null;
    out.push({
      id,
      alert: {
        // `active_period` jest w proto oznaczone jako przestarzałe, ale starsi odbiorcy czytają
        // tylko je — podajemy ten sam okres w obu polach.
        active_period: period ? [period] : null,
        communication_period: period ? [period] : null,
        informed_entity: informed,
        cause: 'UNKNOWN_CAUSE',
        effect: 'UNKNOWN_EFFECT',
        header_text: translated(m.title ?? firstLine(m.text)),
        description_text: translated(m.text),
      },
    });
  }
  return { entities: out, skipped };
}

/**
 * Kanały z gotowego wyniku wiązania (silnik wiąże raz na migawkę).
 * @param {object} p
 * @param {{vehicles: object[], conflicts: object[], calendar: object}} p.binding  wynik `bindVehicles`
 * @param {object[]} p.messages komunikaty z parsera adaptera
 * @param {object|null} p.snapshot migawka pobieracza (czasy pobrania do nagłówków)
 */
export function feedsFromBinding({ binding, messages = [], snapshot, schedule, nowMs, profile }) {
  const vehiclesMs = snapshot?.vehicles?.t_ms ?? null;
  const messagesMs = snapshot?.messages?.t_ms ?? null;
  const vpHeader = feedHeader(vehiclesMs ?? messagesMs, schedule);
  // Komunikaty mają własny czas pobrania (co 60 s) — nagłówek alertów podaje właśnie jego.
  const alertHeader = feedHeader(messagesMs ?? vehiclesMs, schedule);

  const live = [];
  let stale = 0;
  for (const r of binding.vehicles) {
    if (!isLive(r.vehicle, nowMs, profile)) {
      stale++;
      continue;
    }
    live.push({ ...r, next: nextStopOf(r, profile) });
  }

  const vpEntities = live.map((r) => vehiclePositionEntity(r, schedule, profile));
  const withUpdate = live.filter((r) => r.binding.level !== null && r.next && Number.isInteger(r.vehicle.delaySec));
  const tuEntities = withUpdate.map((r) => tripUpdateEntity(r, schedule, profile));
  const alerts = alertEntities(messages, schedule, profile);

  const levels = { 1: 0, 2: 0, 3: 0, none: 0 };
  for (const r of live) levels[r.binding.level ?? 'none']++;
  const bound = live.length - levels.none;
  return {
    vehiclePositions: { header: vpHeader, entity: vpEntities },
    tripUpdates: { header: vpHeader, entity: tuEntities },
    alerts: { header: alertHeader, entity: alerts.entities },
    bound: live,
    stats: {
      vehicles: { bound, unbound: levels.none },
      levels: { 1: levels[1], 2: levels[2], 3: levels[3], none: levels.none },
      stale,
      conflicts: binding.conflicts.length,
      calendar: binding.calendar,
      calendar_mismatch: binding.calendar?.mismatch ? 1 : 0,
      delay: describe(withUpdate.map((r) => r.vehicle.delaySec)),
      trip_updates: tuEntities.length,
      alerts: alerts.entities.length,
      alerts_skipped: alerts.skipped.length,
      header_ms: vehiclesMs,
    },
  };
}

/**
 * CONTRACTS 10: `buildFeeds({snapshot, schedule, tripRegister, carrierCalendar, nowMs, profile})`
 * → `{vehiclePositions, tripUpdates, alerts, bound, stats}`. `bound` — pojazdy w czasie życia
 * ramki z wiązaniem i następnym słupkiem (także te bez wiązania, z `binding.level === null`).
 */
export function buildFeeds({ snapshot, schedule, tripRegister, carrierCalendar, nowMs, profile, adapter }) {
  const parsed = parseSnapshot(snapshot, profile, adapter);
  const binding = bindVehicles({ vehicles: parsed.vehicles, schedule, tripRegister, carrierCalendar, nowMs, profile });
  return feedsFromBinding({ binding, messages: parsed.messages, snapshot, schedule, nowMs, profile });
}

/** Trzy kanały jako protobuf + JSON protokołu (11.6). */
export function encodeFeeds(feeds) {
  return {
    vehiclePositions: encodeBoth(feeds.vehiclePositions),
    tripUpdates: encodeBoth(feeds.tripUpdates),
    alerts: encodeBoth(feeds.alerts),
  };
}
