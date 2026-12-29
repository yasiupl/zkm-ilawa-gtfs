// Metryki w formacie ekspozycji Prometheusa (13.5): prefiks `gtfs_`, etykieta `operator`,
// liczniki z sufiksem `_total`, jednostki podstawowe.
//
// Procesy inne niż serwer (pobieracze, zadanie nocne) zapisują swój stan do pliku
// (`writeState`), a serwer wystawia wszystko pod `/metrics` — jeden cel zbierania.
import { writeJsonAtomic } from './atomic.mjs';

const escapeLabel = (v) => String(v).replaceAll('\\', '\\\\').replaceAll('\n', '\\n').replaceAll('"', '\\"');

export const labelKey = (labels = {}) => Object.keys(labels).sort().map((k) => `${k}=${labels[k]}`).join('|');

function formatLabels(labels = {}) {
  const keys = Object.keys(labels).sort();
  if (!keys.length) return '';
  return `{${keys.map((k) => `${k}="${escapeLabel(labels[k])}"`).join(',')}}`;
}

const formatValue = (v) => (Number.isFinite(v) ? String(v) : v > 0 ? '+Inf' : v < 0 ? '-Inf' : 'NaN');

/**
 * @param {{name: string, help: string, type: 'counter'|'gauge', samples: {labels?: object, value: number}[]}[]} families
 */
export function renderFamilies(families) {
  const out = [];
  for (const f of [...families].sort((a, b) => a.name.localeCompare(b.name))) {
    out.push(`# HELP ${f.name} ${f.help}`, `# TYPE ${f.name} ${f.type}`);
    for (const s of f.samples) out.push(`${f.name}${formatLabels(s.labels)} ${formatValue(s.value)}`);
  }
  return `${out.join('\n')}\n`;
}

/** Rejestr metryk jednego procesu. */
export class Registry {
  constructor() {
    this.families = new Map();
  }

  #family(name, help, type) {
    let f = this.families.get(name);
    if (!f) {
      f = { name, help, type, values: new Map() };
      this.families.set(name, f);
    }
    return f;
  }

  counter(name, help) {
    const f = this.#family(name, help, 'counter');
    return {
      inc: (labels = {}, n = 1) => {
        const k = labelKey(labels);
        const cur = f.values.get(k) ?? { labels, value: 0 };
        cur.value += n;
        f.values.set(k, cur);
      },
    };
  }

  gauge(name, help) {
    const f = this.#family(name, help, 'gauge');
    return {
      set: (labels = {}, value) => f.values.set(labelKey(labels), { labels, value }),
      clear: () => f.values.clear(),
    };
  }

  /** Rodziny w postaci do `renderFamilies` i do zapisu w pliku stanu. */
  toFamilies() {
    return [...this.families.values()].map((f) => ({
      name: f.name, help: f.help, type: f.type, samples: [...f.values.values()],
    }));
  }

  render() {
    return renderFamilies(this.toFamilies());
  }
}

/** Wspólny rejestr procesu — tu trafia m.in. `gtfs_errors_total` (NF5). */
export const processRegistry = new Registry();

/** Plik stanu procesu dla serwera: rodziny metryk + pola opisowe. */
export function writeState(file, { families = processRegistry.toFamilies(), ...rest } = {}) {
  writeJsonAtomic(file, { updated_ms: Date.now(), families, ...rest });
}
