// Migawka pobieracza strumienia (11.1) — jedyne wejście serwera dla danych bieżących.
//
// Pobieracz zapisuje ją atomowo po każdej próbie pobrania; serwer czyta ją z dysku, gdy się
// zmieni, i sam źródła nie odpytuje. Treść pojazdów i komunikatów pochodzi zawsze
// z **udanego** pobrania i niesie jego czas: nieudana próba zmienia tylko `attempt`,
// nigdy nie podstawia starej treści jako świeżej (4.2). Wiek pojazdów liczy serwer od ich
// własnych odczytów do chwili bieżącej (11.2), więc przy awarii źródła kanały pustoszeją
// po czasie życia ramki.
//
// {
//   "v": 1,
//   "operator": "<slug>",
//   "attempt":  { "t_ms": 1796742630123, "result": "ok" | "error" | "timeout", "status": 200, "error": null },
//   "vehicles": { "t_ms": 1796742630123, "sha": "…", "body": [ …surowa odpowiedź moving_vehicles… ] } | null,
//   "messages": { "t_ms": 1796742600000, "sha": "…", "body": [ …surowa odpowiedź msgs… ] } | null,
//   "last_ok_ms": 1796742630123
// }
import fs from 'node:fs';
import { writeJsonAtomic } from '../lib/atomic.mjs';

export const SNAPSHOT_FILE = 'migawka.json';

export function emptySnapshot(operator) {
  return { v: 1, operator, attempt: null, vehicles: null, messages: null, last_ok_ms: null };
}

export function writeSnapshot(file, snapshot) {
  writeJsonAtomic(file, snapshot);
}

/** Migawka albo `null`, gdy pliku nie ma lub jest nieczytelny. */
export function readSnapshot(file) {
  try {
    const s = JSON.parse(fs.readFileSync(file, 'utf8'));
    return s && s.v === 1 ? s : null;
  } catch {
    return null;
  }
}

/** Czas modyfikacji pliku migawki (ms) — serwer czyta ją ponownie tylko po zmianie. */
export function snapshotMtime(file) {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return null;
  }
}
