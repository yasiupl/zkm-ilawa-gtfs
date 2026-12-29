// Klucz kursu (6.3): `Z1-R-3-03-1-2215`.
//
// Pięć pól i wersja schematu, oddzielone myślnikiem: typ dnia przewoźnika, linia (bez
// myślnika), numer wariantu (dwie cyfry), kierunek, minuta startu w dobie obsługi HHMM
// (kurs po północy: `2430`). Klucz liczymy tą samą funkcją po stronie rozkładu i danych
// bieżących (6.4) — dlatego jest tu, a nie w budowie ani w serwerze.
//
// Drugi kurs o tych samych pięciu cechach (np. codzienny i szkolny o tej samej minucie) dostaje
// siódme pole, numer kolejny od 2: `Z1-R-3-02-0-0816-2`. Klucz bez numeru należy do kursu, który
// jeździ częściej, więc dołożenie drugiego nie zmienia dotychczasowego klucza. Pojazd nie mówi,
// którym z dwóch jest, więc z danych bieżących wychodzi klucz bez numeru.
//
// Postać zapisu musi być bajt w bajt taka jak w dotychczasowej implementacji (schemat `Z1`):
// przejście na ten program nie zmienia ani jednego `trip_id`.

export const SEPARATOR = '-';

export class KeyError extends Error {}

const pad2 = (n) => String(n).padStart(2, '0');

/** Minuty doby obsługi → `HHMM` (godziny mogą być ≥ 24). */
export function hhmm(minutes) {
  return `${pad2(Math.floor(minutes / 60))}${pad2(minutes % 60)}`;
}

/**
 * @param {object} p
 * @param {string} p.scheme       wersja schematu z profilu (`Z1`)
 * @param {string} p.dayType      typ dnia przewoźnika (`R`, `S`, `N`)
 * @param {string} p.line         oznaczenie linii, tak jak nazywa ją przewoźnik
 * @param {number} p.variantNo    numer wariantu w linii (1–99)
 * @param {0|1}    p.direction
 * @param {number} p.startSecs    start w czasie doby obsługi, sekundy (sekundy się pomija)
 * @param {number} [p.ordinal]    który to kurs o tych samych cechach; 1 nie trafia do klucza
 */
export function makeKey({ scheme, dayType, line, variantNo, direction, startSecs, ordinal = 1 }) {
  if (!scheme || String(scheme).includes(SEPARATOR)) throw new KeyError(`Zła wersja schematu klucza: ${scheme}`);
  if (!/^[A-Za-z0-9]+$/.test(String(dayType ?? ''))) throw new KeyError(`Zły typ dnia: ${dayType}`);
  const symbol = String(line ?? '').replaceAll(SEPARATOR, '');
  if (!symbol) throw new KeyError('Oznaczenie linii nie może być puste');
  if (!Number.isInteger(variantNo) || variantNo < 1 || variantNo > 99) {
    throw new KeyError(`Numer wariantu poza zakresem 1–99: ${variantNo}`);
  }
  if (direction !== 0 && direction !== 1) throw new KeyError(`Kierunek musi być 0 albo 1: ${direction}`);
  if (!Number.isFinite(startSecs) || startSecs < 0) throw new KeyError(`Zły start kursu: ${startSecs}`);
  if (!Number.isInteger(ordinal) || ordinal < 1) throw new KeyError(`Numer kursu musi być liczbą od 1: ${ordinal}`);
  return [scheme, dayType, symbol, pad2(variantNo), String(direction), hhmm(Math.floor(startSecs / 60)), ...(ordinal > 1 ? [String(ordinal)] : [])].join(SEPARATOR);
}

/** Odwrotność `makeKey` — bez żadnej tabeli (6.3). */
export function parseKey(key, { ownVariantRange = [32, 63] } = {}) {
  const parts = String(key ?? '').split(SEPARATOR);
  if (parts.length !== 6 && parts.length !== 7) throw new KeyError(`Klucz ma sześć albo siedem pól: ${key}`);
  const [scheme, dayType, line, variant, direction, start, ordinal] = parts;
  if (!/^\d{2}$/.test(variant)) throw new KeyError(`Numer wariantu ma dwie cyfry: ${key}`);
  if (direction !== '0' && direction !== '1') throw new KeyError(`Kierunek 0 albo 1: ${key}`);
  if (!/^\d{4,}$/.test(start) || Number(start.slice(-2)) > 59) throw new KeyError(`Start ma postać HHMM: ${key}`);
  if (ordinal !== undefined && !/^([2-9]|[1-9]\d+)$/.test(ordinal)) throw new KeyError(`Numer kursu w kluczu zaczyna się od 2: ${key}`);
  const variantNo = Number(variant);
  return {
    scheme,
    dayType,
    line,
    variantNo,
    direction: Number(direction),
    startMin: Number(start.slice(0, -2)) * 60 + Number(start.slice(-2)),
    ordinal: Number(ordinal ?? 1),
    ownVariant: variantNo >= ownVariantRange[0] && variantNo <= ownVariantRange[1],
  };
}

/** Postać kwalifikowana poza feedem (6.5): `<slug>:Z1-R-3-03-1-2215`. */
export const qualify = (slug, key) => `${slug}:${key}`;

/** Postać lokalna z kwalifikowanej. */
export const localKey = (qualified) => String(qualified ?? '').split(':').at(-1);

/** Identyfikator obiektu NeTEx i SIRI (6.5): `[codespace]:[typ obiektu]:[identyfikator z GTFS]`. */
export const netexId = (slug, type, id) => `${slug}:${type}:${id}`;
