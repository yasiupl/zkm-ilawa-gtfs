// Jedyne miejsce, w którym czas rzeczywisty zna adapter strumienia pojazdów (CONTRACTS 6).
// RT nie ma własnego parsera: migawkę czyta parser adaptera, tak samo jak uzgadniacz,
// więc pojazd w kanale i pojazd w dzienniku obserwacji to ta sama interpretacja źródła.
import { parseVehicles, parseMessages, canonicalStopId, legacyErrorOf } from '../adapters/epasazer/parse.mjs';
import { epasazerPaths } from '../adapters/epasazer/fetch.mjs';

/** Ścieżki strumienia w archiwum surowym (pojazdy, komunikaty) — dla odtwarzacza. */
function streamPaths(profile) {
  const p = epasazerPaths(profile);
  return { vehicles: p.vehicles(), messages: p.messages() };
}

export const defaultAdapter = Object.freeze({ parseVehicles, parseMessages, canonicalStopId, legacyErrorOf, streamPaths });

/**
 * Migawka pobieracza → pojazdy i komunikaty. Treść pochodzi wyłącznie z udanych pobrań
 * (CONTRACTS 5), więc nieudana próba niczego tu nie zmienia.
 */
export function parseSnapshot(snapshot, profile, adapter = defaultAdapter) {
  return {
    vehicles: snapshot?.vehicles ? adapter.parseVehicles(snapshot.vehicles.body, profile) : [],
    messages: snapshot?.messages ? adapter.parseMessages(snapshot.messages.body, profile) : [],
    fetchedMs: snapshot?.vehicles?.t_ms ?? null,
  };
}
