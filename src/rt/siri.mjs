// SIRI-Lite (11.10): vehicle-monitoring i stop-monitoring — nakładka na rdzeń, bez własnego
// stanu. Liczy wszystko z tego samego wyniku co kanały GTFS-RT (wiązanie, czas życia ramki,
// odchyłka z TripUpdate), więc nie może powiedzieć czegoś innego niż rdzeń.
//
// Identyfikatory według 6.5, w jednej postaci w obu usługach: `<slug>:Line:<route_id>`,
// `<slug>:ServiceJourney:<trip_id>`, `<slug>:ScheduledStopPoint:<stop_id>`,
// `<slug>:Vehicle:<numer boczny>` (pierwsza implementacja wydawała linię raz jako `…:3`,
// raz jako `…:L3`). Filtr `LineRef` porównuje dokładnie z tą postacią. Czasy w ISO 8601
// z przesunięciem strefy przewoźnika, z właściwą datą także po północy (czas doby obsługi).
import { netexId } from '../key.mjs';
import { addDays, isoDuration, isoLocal, serviceDayOf, serviceTimeToEpochMs } from '../lib/time.mjs';
import { defaultAdapter } from './source.mjs';

export const MAX_STOP_VISITS = 50;
export const DEFAULT_STOP_VISITS = 10;
const PAST_MS = 60_000; // odjazd sprzed minuty jeszcze widać na tablicy

export class SiriError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** Obiekt bez pól pustych — SIRI w JSON nie wydaje `null`. */
function compact(o) {
  const out = {};
  for (const [k, v] of Object.entries(o)) if (v !== undefined && v !== null) out[k] = v;
  return out;
}

const frame = (delivery, content, { nowMs, profile }) => ({
  Siri: {
    version: '2.0',
    ServiceDelivery: {
      ResponseTimestamp: isoLocal(nowMs, profile.tz),
      ProducerRef: profile.slug,
      [delivery]: [{ ResponseTimestamp: isoLocal(nowMs, profile.tz), Status: true, ...content }],
    },
  },
});

/** Odchyłka pojazdu z TripUpdate (jedno źródło prawdy z kanałem). */
function delaysOf(tripUpdates) {
  const out = new Map();
  for (const e of tripUpdates?.entity ?? []) {
    const d = e.trip_update.stop_time_update?.[0]?.arrival?.delay;
    if (Number.isInteger(d)) out.set(e.trip_update.vehicle?.id ?? e.id, d);
  }
  return out;
}

function vehicleMonitoring(query, ctx) {
  const { feeds, schedule, profile } = ctx;
  const ref = (type, id) => netexId(profile.slug, type, id);
  const lineRef = query.get('LineRef');
  const legacyLine = query.get('linia'); // dotychczasowy parametr: numer linii, jak na pojeździe
  const delays = delaysOf(feeds.tripUpdates);
  const activity = [];
  for (const r of feeds.bound) {
    if (r.binding.level === null) continue; // 11.10: tylko pojazdy związane z kursem
    const trip = r.binding.trip;
    const route = schedule?.routes.get(trip.route_id) ?? null;
    const lineId = ref('Line', trip.route_id);
    if (lineRef && lineRef !== lineId) continue;
    if (legacyLine && String(route?.route_short_name ?? '') !== String(legacyLine)) continue;
    const delay = delays.get(r.vehicle.side);
    const v = r.vehicle;
    const call = r.next ? compact({
      StopPointRef: ref('ScheduledStopPoint', r.next.stop_id),
      StopPointName: schedule?.stops.get(r.next.stop_id)?.stop_name,
      AimedArrivalTime: isoLocal(serviceTimeToEpochMs(r.binding.serviceDate, r.next.arr, profile.tz), profile.tz),
      ExpectedArrivalTime: delay === undefined ? undefined
        : isoLocal(serviceTimeToEpochMs(r.binding.serviceDate, r.next.arr, profile.tz) + delay * 1000, profile.tz),
    }) : undefined;
    activity.push({
      RecordedAtTime: isoLocal(v.readMs, profile.tz),
      ItemIdentifier: ref('Vehicle', v.side),
      MonitoredVehicleJourney: compact({
        LineRef: lineId,
        DirectionRef: trip.direction_id === null ? undefined : String(trip.direction_id),
        FramedVehicleJourneyRef: { DataFrameRef: r.binding.serviceDate, DatedVehicleJourneyRef: ref('ServiceJourney', trip.trip_id) },
        // Poziom wiązania nie jest polem SIRI — odbiorca ma prawo wiedzieć, skąd kurs (6.7).
        Extensions: { BindingLevel: r.binding.level, BindingMethod: r.binding.reason },
        PublishedLineName: route?.route_short_name,
        DestinationName: trip.headsign,
        VehicleRef: ref('Vehicle', v.side),
        Monitored: true,
        VehicleLocation: Number.isFinite(v.lat) && Number.isFinite(v.lon) ? { Longitude: v.lon, Latitude: v.lat } : undefined,
        Delay: delay === undefined ? undefined : isoDuration(delay),
        MonitoredCall: call,
      }),
    });
  }
  return frame('VehicleMonitoringDelivery', { VehicleActivity: activity }, ctx);
}

/** Słupek z `MonitoringRef`: postać z 6.5, identyfikator GTFS albo zapis źródła (`00501`). */
function resolveStop(raw, { schedule, profile, adapter }) {
  const s = String(raw).trim();
  const prefix = `${profile.slug}:ScheduledStopPoint:`;
  const candidates = [s.startsWith(prefix) ? s.slice(prefix.length) : s];
  const canonical = adapter?.canonicalStopId?.(candidates[0], profile);
  if (canonical && canonical !== candidates[0]) candidates.push(canonical);
  return candidates.find((c) => schedule?.stops.has(c)) ?? null;
}

function stopMonitoring(query, ctx) {
  const { feeds, schedule, profile, nowMs } = ctx;
  const ref = (type, id) => netexId(profile.slug, type, id);
  const raw = query.get('MonitoringRef') ?? query.get('slupek');
  if (!raw || !String(raw).trim()) throw new SiriError(400, 'Podaj MonitoringRef — identyfikator słupka');
  if (!schedule) throw new SiriError(503, 'Brak wczytanego wydania rozkładu');
  const stopId = resolveStop(raw, ctx);
  if (!stopId) throw new SiriError(404, `Nieznany słupek: ${raw}`);
  const requested = Number(query.get('MaximumStopVisits'));
  const limit = Number.isFinite(requested) && requested >= 1 ? Math.min(Math.floor(requested), MAX_STOP_VISITS) : DEFAULT_STOP_VISITS;
  const delays = delaysOf(feeds.tripUpdates);
  const byExecution = new Map();
  for (const r of feeds.bound) if (r.binding.level !== null) byExecution.set(`${r.binding.tripId}|${r.binding.serviceDate}`, r);

  const today = serviceDayOf(nowMs, profile.tz, profile.dayStartSecs);
  const visits = [];
  for (const date of [addDays(today, -1), today, addDays(today, 1)]) {
    const active = schedule.servicesOn(date);
    for (const { trip, stop } of schedule.stopDepartures(stopId)) {
      if (!active.has(trip.service_id)) continue;
      const r = byExecution.get(`${trip.trip_id}|${date}`) ?? null;
      if (r?.next && r.next.seq > stop.seq) continue; // związany pojazd minął już ten słupek
      const delay = r ? delays.get(r.vehicle.side) : undefined;
      const aimedDep = serviceTimeToEpochMs(date, stop.dep, profile.tz);
      const aimedArr = serviceTimeToEpochMs(date, stop.arr, profile.tz);
      const expectedDep = delay === undefined ? null : aimedDep + delay * 1000;
      const at = expectedDep ?? aimedDep;
      if (at < nowMs - PAST_MS) continue;
      visits.push({ at, date, trip, stop, r, delay, aimedDep, aimedArr });
    }
  }
  visits.sort((a, b) => a.at - b.at || a.trip.trip_id.localeCompare(b.trip.trip_id));

  const stopRef = ref('ScheduledStopPoint', stopId);
  const stopName = schedule.stops.get(stopId)?.stop_name;
  const tz = profile.tz;
  const out = visits.slice(0, limit).map(({ date, trip, stop, r, delay, aimedDep, aimedArr }) => {
    const route = schedule.routes.get(trip.route_id) ?? null;
    const first = stop.seq === trip.stops[0]?.seq;
    return {
      RecordedAtTime: isoLocal(r ? r.vehicle.readMs : nowMs, tz),
      MonitoringRef: stopRef,
      MonitoredVehicleJourney: compact({
        LineRef: ref('Line', trip.route_id),
        DirectionRef: trip.direction_id === null ? undefined : String(trip.direction_id),
        FramedVehicleJourneyRef: { DataFrameRef: date, DatedVehicleJourneyRef: ref('ServiceJourney', trip.trip_id) },
        Extensions: r ? { BindingLevel: r.binding.level, BindingMethod: r.binding.reason } : undefined,
        PublishedLineName: route?.route_short_name,
        DestinationName: trip.headsign,
        VehicleRef: r ? ref('Vehicle', r.vehicle.side) : undefined,
        Monitored: Boolean(r),
        Delay: delay === undefined ? undefined : isoDuration(delay),
        MonitoredCall: compact({
          StopPointRef: stopRef,
          StopPointName: stopName,
          AimedArrivalTime: first ? undefined : isoLocal(aimedArr, tz),
          ExpectedArrivalTime: first || delay === undefined ? undefined : isoLocal(aimedArr + delay * 1000, tz),
          AimedDepartureTime: isoLocal(aimedDep, tz),
          // Rozkładowy + odchyłka związanego pojazdu, co do sekundy (11.10).
          ExpectedDepartureTime: delay === undefined ? undefined : isoLocal(aimedDep + delay * 1000, tz),
        }),
      }),
    };
  });
  return frame('StopMonitoringDelivery', { MonitoringRef: stopRef, MonitoredStopVisit: out }, ctx);
}

/**
 * Odpowiedź SIRI-Lite.
 * @param {'vehicle-monitoring'|'stop-monitoring'} kind
 * @param {URLSearchParams} query
 * @param {{feeds: object, schedule: object|null, profile: object, nowMs: number, adapter?: object}} ctx
 *   `feeds` — wynik `feedsFromBinding` (pojazdy w czasie życia ramki + TripUpdates)
 */
export function siriResponse(kind, query, ctx) {
  const c = { adapter: defaultAdapter, ...ctx };
  const q = query instanceof URLSearchParams ? query : new URLSearchParams(query ?? '');
  if (kind === 'vehicle-monitoring') return vehicleMonitoring(q, c);
  if (kind === 'stop-monitoring') return stopMonitoring(q, c);
  throw new SiriError(404, `Nieznana usługa SIRI: ${kind}`);
}
