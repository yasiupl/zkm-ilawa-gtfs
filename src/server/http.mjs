// Zasady HTTP serwera (9.3) w jednym miejscu — każda odpowiedź przechodzi przez `send`,
// więc CORS, walidatory pamięci podręcznej, kompresja i postać błędów nie zależą od tego,
// czy autor konkretnej ścieżki o nich pamiętał. W pierwszej implementacji każda ścieżka
// składała nagłówki sama i część odpowiedzi (przekierowania, błędy) była bez CORS.
import http from 'node:http';
import zlib from 'node:zlib';
import { sha256 } from '../lib/hash.mjs';

/** Nagłówki, które przeglądarka ma prawo przeczytać (bez tego nie widzi wycofania ani ETag). */
export const EXPOSED_HEADERS = ['Deprecation', 'Sunset', 'Link', 'ETag', 'Last-Modified', 'Location', 'X-Publisher', 'X-Data-Notice'];

export const CACHE = {
  immutable: 'public, max-age=31536000, immutable',
  realtime: 'public, max-age=5',
  noStore: 'no-store',
  short: 'public, max-age=60',
  medium: 'public, max-age=300',
  long: 'public, max-age=600',
  status: 'public, max-age=1',
  redirect: 'public, max-age=3600',
  departures: 'public, max-age=15',
  assets: 'public, max-age=86400',
};

const TEXT_TYPE = /^(text\/|application\/(json|problem\+json|geo\+json|yaml|xml|javascript))/;
/** Poniżej tej wielkości gzip więcej kosztuje (nagłówek, CPU), niż oszczędza. */
const GZIP_MIN_BYTES = 512;

const etagCache = new WeakMap();

/** ETag silny: skrót treści (9.3). Ten sam bufor (np. ramka RT z pamięci silnika) liczymy raz. */
export function etagOf(buf) {
  let tag = etagCache.get(buf);
  if (!tag) {
    tag = `"${sha256(buf).slice(0, 32)}"`;
    etagCache.set(buf, tag);
  }
  return tag;
}

/** Data HTTP (IMF-fixdate). Z definicji w GMT (RFC 9110), więc nie zależy od strefy procesu. */
export const httpDate = (ms) => new Date(Math.floor(ms / 1000) * 1000).toUTCString();

/**
 * Wartość nagłówka bezpieczna dla HTTP: nazwy wydawców bywają z polskimi znakami, a nagłówek
 * przyjmuje tylko ASCII — wtedy zapis rozszerzony z RFC 8187 (`UTF-8''…`).
 */
export function headerText(text) {
  const s = String(text ?? '').replace(/[\r\n]+/g, ' ');
  // eslint-disable-next-line no-control-regex
  if (/^[\x20-\x7e]*$/.test(s)) return s;
  return `UTF-8''${encodeURIComponent(s).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`;
}

/** Czy klient przyjmuje gzip (z uwzględnieniem `q=0`). */
export function acceptsGzip(header) {
  if (!header) return false;
  let gzip = null;
  let star = null;
  for (const part of String(header).split(',')) {
    const [token, ...params] = part.trim().toLowerCase().split(';');
    const qParam = params.map((p) => p.trim()).find((p) => p.startsWith('q='));
    const q = qParam ? Number(qParam.slice(2)) : 1;
    if (token === 'gzip' || token === 'x-gzip') gzip = q;
    else if (token === '*') star = q;
  }
  if (gzip !== null) return gzip > 0;
  return star !== null && star > 0;
}

/** Porównanie słabe (RFC 9110 13.1.2): `W/` i odmiana skompresowana nie zmieniają treści. */
const opaque = (tag) => String(tag).trim().replace(/^W\//, '').replace(/-gz"$/, '"');

export function matchesEtag(ifNoneMatch, etag) {
  if (!ifNoneMatch || !etag) return false;
  if (ifNoneMatch.trim() === '*') return true;
  const mine = opaque(etag);
  return ifNoneMatch.split(',').some((t) => opaque(t) === mine);
}

/**
 * Bufor odpowiedzi skompresowanej — pamiętany po ETag, żeby duży, rzadko zmieniany plik
 * (NeTEx, GeoJSON) nie był pakowany przy każdym żądaniu (NF7). Granica w bajtach (13.4).
 */
class GzipCache {
  constructor(maxBytes = 32 * 1024 * 1024) {
    this.maxBytes = maxBytes;
    this.bytes = 0;
    this.map = new Map();
  }

  get(etag, raw) {
    const hit = this.map.get(etag);
    if (hit) {
      this.map.delete(etag);
      this.map.set(etag, hit);
      return hit;
    }
    const gz = zlib.gzipSync(raw, { level: 6 });
    if (gz.length < this.maxBytes / 4) {
      this.map.set(etag, gz);
      this.bytes += gz.length;
      while (this.bytes > this.maxBytes && this.map.size) {
        const [k, v] = this.map.entries().next().value;
        this.map.delete(k);
        this.bytes -= v.length;
      }
    }
    return gz;
  }
}

export const gzipCache = new GzipCache();

/**
 * Problem Details (RFC 9457). Treść błędu mówi, co jest nie tak z żądaniem, a nigdy nie
 * niesie komunikatu wyjątku ani ścieżki na dysku (9.3).
 */
export function problem(status, detail, extra = {}) {
  return {
    status,
    problem: { type: 'about:blank', title: http.STATUS_CODES[status] ?? 'Error', status, detail, ...extra },
  };
}

/**
 * Wysyła wynik ścieżki. `result`:
 *   { status, body?, type?, cache?, etag?, lastModified?, headers?, location?, problem? }
 * `ctx`: { req, res, method, baseHeaders }.
 */
export function send(ctx, result) {
  const { req, res } = ctx;
  const status = result.status ?? 200;
  const headers = { ...ctx.baseHeaders, ...(result.headers || {}) };
  let body = result.body ?? null;
  let type = result.type ?? null;

  if (result.problem) {
    body = Buffer.from(JSON.stringify(result.problem));
    type = 'application/problem+json; charset=utf-8';
  }
  if (status >= 400) headers['Cache-Control'] = CACHE.noStore;
  else if (result.cache) headers['Cache-Control'] = result.cache;
  if (result.location) headers.Location = result.location;

  if (status === 204 || status === 304 || (status >= 300 && status < 400 && body === null)) {
    if (status >= 300 && status < 400 && status !== 304 && !headers['Cache-Control']) headers['Cache-Control'] = CACHE.redirect;
    res.writeHead(status, headers);
    res.end();
    return status;
  }

  if (body !== null && !Buffer.isBuffer(body)) body = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  if (type) headers['Content-Type'] = type;

  if (body !== null && status === 200) {
    const etag = result.etag ?? etagOf(body);
    if (result.lastModified) headers['Last-Modified'] = httpDate(result.lastModified);
    const inm = req.headers['if-none-match'];
    const ims = req.headers['if-modified-since'];
    let notModified = false;
    if (inm) notModified = matchesEtag(inm, etag);
    else if (ims && result.lastModified) {
      const since = Date.parse(ims);
      notModified = Number.isFinite(since) && Math.floor(result.lastModified / 1000) * 1000 <= since;
    }
    const compressible = type && TEXT_TYPE.test(type);
    if (compressible) headers.Vary = 'Accept-Encoding';
    const gzip = compressible && body.length >= GZIP_MIN_BYTES && acceptsGzip(req.headers['accept-encoding']);
    headers.ETag = gzip ? etag.replace(/"$/, '-gz"') : etag;
    if (notModified) {
      delete headers['Content-Type'];
      res.writeHead(304, headers);
      res.end();
      return 304;
    }
    if (gzip) {
      body = gzipCache.get(etag, body);
      headers['Content-Encoding'] = 'gzip';
    }
  }

  if (body !== null) headers['Content-Length'] = body.length;
  res.writeHead(status, headers);
  if (ctx.method === 'HEAD' || body === null) res.end();
  else res.end(body);
  return status;
}

/** Odpowiedź JSON (zwarta — to API, nie strona do czytania). */
export const json = (value, { cache = CACHE.short, status = 200, headers, lastModified, type = 'application/json; charset=utf-8' } = {}) => ({
  status, body: Buffer.from(JSON.stringify(value)), type, cache, headers, lastModified,
});
