// Statystyki opisowe używane w metrykach, punktualności i zestawieniach historii.
//
// Jedna definicja dla wszystkich miejsc: mediana przy parzystej liczbie to średnia dwóch
// środkowych, p90 — najbliższy rząd (wartość, która faktycznie wystąpiła). Zestawienie zakresu
// liczy się z wszystkich wartości (albo z ich histogramu), nigdy ze średniej median (11.8).

/** Wartości posortowane rosnąco (kopia). */
export const sorted = (values) => [...values].sort((a, b) => a - b);

/** Mediana posortowanej tablicy albo `null`. */
export function medianOf(sortedValues) {
  const n = sortedValues.length;
  if (!n) return null;
  const mid = Math.floor(n / 2);
  return n % 2 ? sortedValues[mid] : (sortedValues[mid - 1] + sortedValues[mid]) / 2;
}

/** Percentyl metodą najbliższego rzędu z posortowanej tablicy albo `null`. */
export function percentileOf(sortedValues, p) {
  const n = sortedValues.length;
  if (!n) return null;
  return sortedValues[Math.min(n - 1, Math.max(0, Math.ceil((p / 100) * n) - 1))];
}

/** `{median, p90, min, max}` — puste wejście daje same `null`. */
export function describe(values) {
  const s = sorted(values);
  return {
    median: medianOf(s),
    p90: percentileOf(s, 90),
    min: s.length ? s[0] : null,
    max: s.length ? s[s.length - 1] : null,
  };
}

/**
 * Histogram wartości całkowitych (`Map wartość → liczba`) → ta sama statystyka co z listy.
 * Pozwala liczyć medianę zakresu dób z zapisanych histogramów bez czytania archiwów.
 */
export function describeHistogram(hist) {
  const entries = [...hist].filter(([, n]) => n > 0).sort((a, b) => a[0] - b[0]);
  const total = entries.reduce((s, [, n]) => s + n, 0);
  if (!total) return { count: 0, median: null, p90: null, min: null, max: null, mean: null };
  const at = (rank) => { // wartość o rzędzie `rank` (od 0)
    let seen = 0;
    for (const [v, n] of entries) {
      seen += n;
      if (rank < seen) return v;
    }
    return entries[entries.length - 1][0];
  };
  const mid = Math.floor(total / 2);
  const median = total % 2 ? at(mid) : (at(mid - 1) + at(mid)) / 2;
  const p90 = at(Math.min(total - 1, Math.max(0, Math.ceil(0.9 * total) - 1)));
  const sum = entries.reduce((s, [v, n]) => s + v * n, 0);
  return { count: total, median, p90, min: entries[0][0], max: entries[entries.length - 1][0], mean: sum / total };
}
