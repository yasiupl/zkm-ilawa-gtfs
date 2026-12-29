// `v1/vehicles` — widok z rdzenia (9.4, CONTRACTS 10): każde pole pochodzi z kanału
// VehiclePositions, TripUpdates albo z bieżącego wydania, więc odpowiedź nie może powiedzieć
// czegoś innego niż kanały (pierwsza implementacja liczyła ją osobno, z danych przewoźnika).
//
// Kształt jest dotychczasowy (strona pasażerska czyta `updated`, `vehicles[].{id, line,
// headsign, lat, lon, delay, trip_id, trip_source, next_stop.name, start, end, in_service,
// updated}`), z dopiskami `route_id`, `direction_id`, `start_date`. Jak dotąd: tylko pojazdy
// z pozycją, posortowane po linii.
import { formatHms } from '../lib/time.mjs';

const byText = (a, b) => String(a ?? '').localeCompare(String(b ?? ''), 'pl', { numeric: true });

/**
 * @param {{vehiclePositions: object, tripUpdates: object, schedule: object|null}} p
 *   kanały w zapisie JSON protokołu (`encodeBoth(...).json`)
 */
export function vehiclesView({ vehiclePositions, tripUpdates, schedule }) {
  const delays = new Map();
  for (const e of tripUpdates?.entity ?? []) {
    const stu = e.trip_update?.stop_time_update?.[0];
    const delay = stu?.departure?.delay ?? stu?.arrival?.delay;
    if (Number.isInteger(delay)) delays.set(e.trip_update.vehicle?.id ?? e.id, delay);
  }
  const vehicles = [];
  for (const e of vehiclePositions?.entity ?? []) {
    const vp = e.vehicle;
    if (!vp?.position) continue;
    const id = vp.vehicle?.id ?? e.id;
    const trip = vp.trip ?? null;
    const scheduled = trip?.trip_id ? schedule?.trips.get(trip.trip_id) ?? null : null;
    const route = trip?.route_id ? schedule?.routes.get(trip.route_id) ?? null : null;
    vehicles.push({
      id,
      line: route?.route_short_name ?? null,
      headsign: scheduled?.headsign ?? null,
      lat: vp.position.latitude,
      lon: vp.position.longitude,
      delay: delays.get(id) ?? null,
      trip_id: trip?.trip_id ?? null,
      // „schedule” — kurs z opublikowanego rozkładu; kursów „live” 1.0.0 nie tworzy (6.7).
      trip_source: trip?.trip_id ? 'schedule' : null,
      next_stop: vp.stop_id ? { id: vp.stop_id, name: schedule?.stops.get(vp.stop_id)?.stop_name ?? null } : null,
      start: trip?.start_time ?? null,
      end: scheduled && scheduled.end !== null ? formatHms(scheduled.end) : null,
      in_service: true,
      updated: vp.timestamp ?? null,
      route_id: trip?.route_id ?? null,
      direction_id: trip?.direction_id ?? null,
      start_date: trip?.start_date ?? null,
    });
  }
  vehicles.sort((a, b) => byText(a.line, b.line) || byText(a.id, b.id));
  return { updated: vehiclePositions?.header?.timestamp ?? null, count: vehicles.length, vehicles };
}
