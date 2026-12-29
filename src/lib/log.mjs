// Dziennik procesu: jeden wiersz JSON na zdarzenie, na stderr. Bez adresów odwiedzających.
// Każdy błąd przechwycony przez `error()` jest liczony w `gtfs_errors_total` (NF5) —
// wyjątek połknięty bez śladu zostawił w pierwszej implementacji pusty rejestr słupków.
import { processRegistry } from './metrics.mjs';

const errors = processRegistry.counter('gtfs_errors_total', 'Przechwycone błędy przetwarzania');

export function createLogger(component, { sink = (line) => process.stderr.write(`${line}\n`), quiet = false } = {}) {
  const emit = (level, msg, data) => {
    if (quiet && level === 'info') return;
    sink(JSON.stringify({ t: new Date().toISOString(), level, component, msg, ...(data || {}) }));
  };
  return {
    info: (msg, data) => emit('info', msg, data),
    warn: (msg, data) => emit('warn', msg, data),
    /** `kind` — krótka, stała nazwa rodzaju błędu (etykieta metryki). */
    error(kind, err, data) {
      errors.inc({ component, kind });
      emit('error', err instanceof Error ? err.message : String(err), { kind, ...(data || {}) });
    },
    child: (sub) => createLogger(`${component}/${sub}`, { sink, quiet }),
  };
}
