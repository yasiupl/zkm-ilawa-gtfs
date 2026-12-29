// Zaślepka silnika RT o interfejsie z CONTRACTS §10 — do testów serwera, dopóki (i obok tego,
// że) prawdziwy `src/rt/engine.mjs` powstaje w module RT. Odpowiedzi są deterministyczne:
// funkcja migawki, wydania i chwili podanej z zewnątrz. Wiązanie jest celowo naiwne (pierwszy
// kurs tego samego wariantu) — testy serwera sprawdzają przepływ danych, nie reguły 6.7.
import fs from 'node:fs';
import path from 'node:path';
import { encodeBoth } from '../../../src/lib/protobuf.mjs';
import { parseVehicles } from '../../../src/adapters/epasazer/parse.mjs';
import { serviceDayOf, compactDate, isoLocal } from '../../../src/lib/time.mjs';

const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};

export function createStubEngine({ profile, rtDir, log, registry }) {
  const state = {
    schedule: null,
    tripRegister: null,
    carrierCalendar: null,
    snapshot: null,
    calls: { setSchedule: 0, onSnapshot: 0, close: 0, current: 0 },
  };
  // Rodzina wystawiana przez „silnik” — serwer ma ją wziąć stąd i nie dublować.
  const conflicts = registry.counter('gtfs_binding_conflicts_total', 'Dwa pojazdy na jednym wykonaniu kursu (zaślepka)');
  conflicts.inc({}, 0);
  const archiveDir = path.join(rtDir, 'archive');
  let cache = null;

  function compute(nowMs) {
    const snap = state.snapshot;
    const fetchedMs = snap?.vehicles?.t_ms ?? null;
    const parsed = snap?.vehicles ? parseVehicles(snap.vehicles.body, profile) : [];
    const live = parsed.filter((v) => v.inService && v.lat !== null && v.readMs !== null
      && nowMs - v.readMs <= profile.vehicles.frame_ttl_s * 1000);
    const day = serviceDayOf(nowMs, profile.tz, profile.dayStartSecs);
    const trips = state.schedule ? [...state.schedule.trips.values()] : [];
    const vp = [];
    const tu = [];
    const view = [];
    const delays = [];
    let bound = 0;
    for (const v of live) {
      const trip = trips.find((t) => t.key && t.key.line === v.line && t.key.variantNo === v.variantNo && t.key.direction === v.direction) ?? null;
      const routeId = trip?.route_id ?? state.schedule?.routeByLine?.get(v.line) ?? null;
      const descriptor = trip
        ? { trip_id: trip.trip_id, route_id: trip.route_id, direction_id: v.direction, start_date: compactDate(day), schedule_relationship: 'SCHEDULED' }
        : { route_id: routeId ?? undefined, direction_id: v.direction ?? undefined };
      const vehicle = { id: v.side, label: v.side };
      vp.push({
        id: v.side,
        vehicle: { trip: descriptor, vehicle, position: { latitude: v.lat, longitude: v.lon }, timestamp: Math.floor(v.readMs / 1000) },
      });
      if (trip) {
        bound++;
        if (v.delaySec !== null) {
          delays.push(v.delaySec);
          tu.push({
            id: v.side,
            trip_update: {
              trip: descriptor,
              vehicle,
              stop_time_update: [{ stop_id: v.nextStopId ?? undefined, arrival: { delay: v.delaySec }, departure: { delay: v.delaySec } }],
              timestamp: Math.floor(v.readMs / 1000),
            },
          });
        }
      }
      view.push({
        id: v.side,
        line: v.line,
        headsign: v.destination,
        lat: v.lat,
        lon: v.lon,
        delay: trip ? v.delaySec : null,
        trip_id: trip?.trip_id ?? null,
        trip_source: trip ? 'schedule' : null,
        binding_level: trip ? 1 : null,
        next_stop: v.nextStopId ? { id: v.nextStopId, name: state.schedule?.stops.get(v.nextStopId)?.stop_name ?? null } : null,
        start: v.plannedStart,
        end: v.plannedEnd,
        updated: Math.floor(v.readMs / 1000),
        in_service: true,
      });
    }
    const header = { gtfs_realtime_version: '2.0', incrementality: 'FULL_DATASET', timestamp: Math.floor((fetchedMs ?? nowMs) / 1000), feed_version: state.schedule?.feedVersion ?? undefined };
    return {
      vehiclePositions: encodeBoth({ header, entity: vp }),
      tripUpdates: encodeBoth({ header, entity: tu }),
      alerts: encodeBoth({ header, entity: [] }),
      vehicles: { updated: fetchedMs === null ? null : Math.floor(fetchedMs / 1000), count: view.length, vehicles: view },
      header_ms: fetchedMs,
      stats: {
        vehicles: { bound, unbound: live.length - bound },
        levels: { 1: bound, 2: 0, 3: 0, none: live.length - bound },
        conflicts_total: 0,
        calendar_mismatch: 0,
        delay: { median: median(delays), p90: median(delays), min: delays.length ? Math.min(...delays) : null, max: delays.length ? Math.max(...delays) : null },
        snapshot_age_s: fetchedMs === null ? null : (nowMs - fetchedMs) / 1000,
      },
    };
  }

  function current(nowMs) {
    state.calls.current++;
    const second = Math.floor(nowMs / 1000);
    if (!cache || cache.second !== second) cache = { second, value: compute(nowMs) };
    return cache.value;
  }

  function archiveDays() {
    let names = [];
    try {
      names = fs.readdirSync(archiveDir);
    } catch {
      return [];
    }
    const days = new Map();
    for (const n of names) {
      const m = /^(\d{4}-\d{2}-\d{2})\.jsonl(\.gz)?$/.exec(n);
      if (!m) continue;
      const closed = !!m[2];
      const bytes = fs.statSync(path.join(archiveDir, n)).size;
      if (!days.has(m[1]) || closed) days.set(m[1], { date: m[1], closed, bytes });
    }
    return [...days.values()].sort((a, b) => a.date.localeCompare(b.date));
  }

  const closedDays = () => archiveDays().filter((d) => d.closed).map((d) => d.date);

  return {
    state,
    setSchedule(schedule, { tripRegister, carrierCalendar }) {
      state.calls.setSchedule++;
      state.schedule = schedule;
      state.tripRegister = tripRegister;
      state.carrierCalendar = carrierCalendar;
      cache = null;
    },
    onSnapshot(snapshot) {
      state.calls.onSnapshot++;
      state.snapshot = snapshot;
      cache = null;
    },
    current,
    siri(kind, query, nowMs) {
      const delivery = kind === 'vehicle-monitoring'
        ? { VehicleMonitoringDelivery: [{ VehicleActivity: current(nowMs).vehicles.vehicles.map((v) => ({ MonitoredVehicleJourney: { LineRef: v.line, VehicleRef: v.id } })) }] }
        : { StopMonitoringDelivery: [{ MonitoringRef: query.get('MonitoringRef'), MaximumStopVisits: Number(query.get('MaximumStopVisits') ?? 10), MonitoredStopVisit: [] }] };
      return { Siri: { version: '2.0', ServiceDelivery: { ResponseTimestamp: isoLocal(nowMs, profile.tz), ProducerRef: profile.slug, ...delivery } } };
    },
    history: {
      days() {
        const days = closedDays();
        // Kształt jak w silniku RT: pola 1.0.0 i dotychczasowe (`dni`, `od`, `do`).
        return { days, from: days[0] ?? null, to: days.at(-1) ?? null, dni: days.length, od: days[0] ?? null, do: days.at(-1) ?? null };
      },
      day(date) {
        return closedDays().includes(date) ? { dzien: date, razem: { obserwacji: 2, mediana: 30, punktualnosc: 100, punctual_ratio: 1 }, linie: {}, service_date: date, closed: true } : null;
      },
      journeys(date) {
        return closedDays().includes(date) ? { v: 1, operator: profile.slug, service_date: date, closed: true, journeys: [] } : null;
      },
      summary(from, to, opts = {}) {
        const days = closedDays().filter((d) => d >= from && d <= to);
        return { od: from, do: to, dni: days.length, line: opts.line ?? null };
      },
    },
    archiveDays,
    archiveFile(date) {
      const file = path.join(archiveDir, `${date}.jsonl.gz`);
      return fs.existsSync(file) ? file : null;
    },
    stats(nowMs) {
      return current(nowMs).stats;
    },
    close() {
      state.calls.close++;
    },
  };
}

/** Zależności serwera z zaślepką silnika i prawdziwymi modułami pozostałymi (gotowe). */
export async function stubDeps() {
  const [{ loadSchedule }, { openReleases }, { loadRegisters }] = await Promise.all([
    import('../../../src/rt/schedule.mjs'),
    import('../../../src/releases/store.mjs'),
    import('../../../src/registers/load.mjs'),
  ]);
  const engines = new Map();
  return {
    engines,
    createRtEngine: (args) => {
      const e = createStubEngine(args);
      engines.set(args.profile.slug, e);
      return e;
    },
    loadSchedule,
    openReleases,
    loadRegisters,
  };
}

/** Prawdziwe zależności, gdy moduł RT ma już silnik; inaczej `null`. */
export async function realDeps() {
  const engineFile = new URL('../../../src/rt/engine.mjs', import.meta.url);
  if (!fs.existsSync(engineFile)) return null;
  const { loadDeps } = await import('../../../src/server/index.mjs');
  return loadDeps();
}
