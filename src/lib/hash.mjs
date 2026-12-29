import crypto from 'node:crypto';

/** SHA-256 jako 64 znaki szesnastkowe. */
export const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');

/** Skrót do nazw (wydania, `feed_version`): pierwsze `n` znaków SHA-256. */
export const shortHash = (data, n = 10) => sha256(data).slice(0, n);

/** Skrót obiektu w postaci kanonicznej (klucze posortowane) — do manifestów. */
export const hashJson = (value) => sha256(canonicalJson(value));

export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  return `{${Object.keys(value).sort().filter((k) => value[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}
