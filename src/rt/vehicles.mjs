// `v1/vehicles` — widok z rdzenia (9.4, CONTRACTS 10): każde pole pochodzi z kanału
// VehiclePositions, TripUpdates albo z bieżącego wydania, więc odpowiedź nie może powiedzieć
// czegoś innego niż kanały (pierwsza implementacja liczyła ją osobno, z danych przewoźnika).
//
// Nazwy pól są z GTFS i GTFS-RT, te same co w paczce i w archiwum; `stop_id` to następny słupek
// (jak w VehiclePositions przy `IN_TRANSIT_TO`). Tylko pojazdy z pozycją, posortowane po linii.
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
      vehicle_id: id,
      route_id: trip?.route_id ?? null,
      route_short_name: route?.route_short_name ?? null,
      trip_id: trip?.trip_id ?? null,
      trip_headsign: scheduled?.headsign ?? null,
      direction_id: trip?.direction_id ?? null,
      start_date: trip?.start_date ?? null,
      start_time: trip?.start_time ?? null,
      end_time: scheduled && scheduled.end !== null ? formatHms(scheduled.end) : null,
      latitude: vp.position.latitude,
      longitude: vp.position.longitude,
      delay: delays.get(id) ?? null,
      // „schedule” — kurs z opublikowanego rozkładu; kursów „live” 1.0.0 nie tworzy (6.7).
      trip_source: trip?.trip_id ? 'schedule' : null,
      in_service: true,
      stop_id: vp.stop_id ?? null,
      stop_name: vp.stop_id ? schedule?.stops.get(vp.stop_id)?.stop_name ?? null : null,
      timestamp: vp.timestamp ?? null,
    });
  }
  vehicles.sort((a, b) => byText(a.route_short_name, b.route_short_name) || byText(a.vehicle_id, b.vehicle_id));
  return { timestamp: vehiclePositions?.header?.timestamp ?? null, count: vehicles.length, vehicles };
}
