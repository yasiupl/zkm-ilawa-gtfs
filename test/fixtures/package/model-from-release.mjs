// Model (kształt CONTRACTS §8) odtworzony z gotowej paczki — do odbioru PACZKI na wydaniu
// referencyjnym niezależnie od składania: z tych samych kursów rejestry mają dać te same pliki.
import { readZip } from '../../../src/lib/zip.mjs';
import { parseCsv } from '../../../src/lib/csv.mjs';
import { parseKey } from '../../../src/key.mjs';
import { parseHms } from '../../../src/lib/time.mjs';
import { loadRegisters } from '../../../src/registers/load.mjs';

export function modelFromRelease(zipBuf, profile, registers = loadRegisters(profile.registersDir)) {
  const files = readZip(zipBuf);
  const trips = parseCsv(files.get('trips.txt').toString('utf8'));
  const st = parseCsv(files.get('stop_times.txt').toString('utf8'));
  const schoolServices = new Set(registers.calendar.services.filter((s) => s.school_only).map((s) => s.id));
  const byTrip = new Map();
  for (const r of st) {
    if (!byTrip.has(r.trip_id)) byTrip.set(r.trip_id, []);
    byTrip.get(r.trip_id).push(r);
  }
  for (const l of byTrip.values()) l.sort((a, b) => Number(a.stop_sequence) - Number(b.stop_sequence));
  return {
    operator: profile.slug,
    day: null,
    inputs: [],
    trips: trips.map((t) => {
      const k = parseKey(t.trip_id, { ownVariantRange: profile.key.own_variant_range });
      const school = schoolServices.has(t.service_id);
      return {
        key: t.trip_id,
        dayType: k.dayType,
        line: k.line,
        variantId: `${k.line}_${k.variantNo}_${k.direction}`,
        variantNo: k.variantNo,
        direction: k.direction,
        school,
        letters: school ? ['s'] : [],
        headsign: t.trip_headsign,
        ownVariant: k.ownVariant,
        stops: byTrip.get(t.trip_id).map((r) => ({ stopId: r.stop_id, arr: parseHms(r.arrival_time), dep: parseHms(r.departure_time), timepoint: r.timepoint === '0' ? 0 : 1, how: 'source' })),
      };
    }).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)),
    findings: [],
  };
}
