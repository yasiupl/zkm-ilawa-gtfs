// Narzędzia do czytania stron Rozkładu7xp bez parsera DOM.
//
// Strony są regularne, ale mają pułapki, każda zmierzona w pierwszej implementacji:
// - elementy wycinamy z liczeniem zagnieżdżeń tego samego znacznika — komórka minut ma
//   w środku własne `<span>` na minutach z oznaczeniem, a cięcie na pierwszym `</span>`
//   gubiło co trzeci odjazd (SPEC 4.2, Załącznik B);
// - komentarze HTML zawierają zakomentowane `<div>` i `<button>`, a skrypty — znaczniki
//   w napisach; przed liczeniem zagnieżdżeń usuwamy jedne i drugie;
// - polskie litery są encjami (`&#x0142;`), a źródło potrafi uciąć nazwę w środku encji
//   (`…(obok ko&#x01`) albo zgubić z niej wszystko poza `&` (`Wie&ś`).

const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function codePoint(n, raw) {
  return Number.isInteger(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : raw;
}

/** Dekoduje encje HTML (liczbowe i podstawowe nazwane) jednym przejściem — bez podwójnego dekodowania. */
export function decodeEntities(text) {
  return String(text ?? '').replace(/&(#[xX][0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (raw, body) => {
    if (body[0] === '#') {
      return body[1] === 'x' || body[1] === 'X' ? codePoint(parseInt(body.slice(2), 16), raw) : codePoint(Number(body.slice(1)), raw);
    }
    return NAMED[body.toLowerCase()] ?? raw;
  });
}

/** Encja urwana na końcu napisu (bez średnika) — znany defekt źródła. */
export const TRUNCATED_ENTITY_RE = /&(#[xX]?[0-9a-fA-F]*|[a-zA-Z]*)$/;

/**
 * Tekst nazwy ze strony: encje zdekodowane, `&` przed literą spoza ASCII usunięte (ślad po
 * zepsutej encji w danych źródła), białe znaki sklejone. Urwana encja na końcu jest
 * odcinana, a `truncated` mówi, że nazwy nie wolno brać ze strony (SPEC 4.2).
 * @returns {{text: string, truncated: boolean}}
 */
export function cleanText(raw) {
  let s = String(raw ?? '');
  let truncated = false;
  const t = TRUNCATED_ENTITY_RE.exec(s.trimEnd());
  if (t) {
    truncated = true;
    s = s.trimEnd().slice(0, -t[0].length);
  }
  s = decodeEntities(s).replace(/&(?=[^\x00-\x7f])/g, '').replace(/\s+/g, ' ').trim();
  return { text: s, truncated };
}

/** Usuwa komentarze, skrypty i style — inaczej zakomentowane znaczniki psują liczenie zagnieżdżeń. */
export function stripNoise(html) {
  return String(html ?? '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<script\b[\s\S]*?<\/script\s*>/gi, '')
    .replace(/<style\b[\s\S]*?<\/style\s*>/gi, '');
}

/** Tekst fragmentu: bez znaczników, z encjami zdekodowanymi, białe znaki sklejone. */
export function textOf(html) {
  return cleanText(String(html ?? '').replace(/<[^>]*>/g, ' ')).text;
}

/**
 * Wycina element `tag` zaczynający się w `from` lub dalej, licząc zagnieżdżenia tego
 * samego znacznika (nigdy do pierwszego znacznika zamykającego).
 * @returns {{start: number, end: number, outer: string, inner: string, open: string}|null}
 *   `end` — pozycja za znacznikiem zamykającym; brak zamknięcia = element do końca tekstu.
 */
export function cutElement(html, tag, from = 0) {
  const open = new RegExp(`<${tag}\\b[^>]*>`, 'gi');
  const close = new RegExp(`</${tag}\\s*>`, 'gi');
  open.lastIndex = from;
  const first = open.exec(html);
  if (!first) return null;
  const innerStart = open.lastIndex;
  let depth = 1;
  let pos = innerStart;
  let innerEnd = html.length;
  let end = html.length;
  while (depth > 0) {
    open.lastIndex = pos;
    close.lastIndex = pos;
    const o = open.exec(html);
    const c = close.exec(html);
    if (!c) break;
    if (o && o.index < c.index) {
      depth++;
      pos = open.lastIndex;
    } else {
      depth--;
      pos = close.lastIndex;
      if (depth === 0) {
        innerEnd = c.index;
        end = close.lastIndex;
      }
    }
  }
  return { start: first.index, end, outer: html.slice(first.index, end), inner: html.slice(innerStart, innerEnd), open: first[0] };
}

/** Wszystkie elementy `tag` najwyższego poziomu w fragmencie (rodzeństwo, bez zagnieżdżonych). */
export function childElements(html, tag) {
  const out = [];
  let pos = 0;
  for (;;) {
    const el = cutElement(html, tag, pos);
    if (!el) break;
    out.push(el);
    pos = el.end > el.start ? el.end : el.start + 1;
  }
  return out;
}

/** Element, który zawiera pozycję `index`: najbliższy otwierający `tag` przed nią, którego zakres ją obejmuje. */
export function enclosingElement(html, tag, index) {
  let from = index;
  for (;;) {
    const at = html.lastIndexOf(`<${tag}`, from);
    if (at < 0) return null;
    const el = cutElement(html, tag, at);
    if (el && el.start === at && el.end > index) return el;
    from = at - 1;
    if (from < 0) return null;
  }
}

/** Element o danym `id` (atrybut w znaczniku otwierającym). */
export function elementById(html, tag, id) {
  const re = new RegExp(`<${tag}\\b[^>]*\\bid\\s*=\\s*"${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`, 'i');
  const m = re.exec(html);
  return m ? cutElement(html, tag, m.index) : null;
}

/** Wartość atrybutu `class` znacznika otwierającego. */
export const classOf = (openTag) => (/\bclass\s*=\s*"([^"]*)"/i.exec(openTag)?.[1] ?? '');
