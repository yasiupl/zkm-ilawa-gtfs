// Klient HTTP pobieraczy: limit czasu, ponowienia z odstępem, każda próba widoczna dla
// wywołującego (`onAttempt`), żeby trafiła do archiwum — także nieudana (4.2).
// Wynik nigdy nie podstawia zapamiętanej odpowiedzi w miejsce błędu.
import { PROGRAM } from '../version.mjs';

export const userAgent = (brand) => `${PROGRAM} (+${brand.user_agent_contact})`;

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * @param {string} url
 * @param {object} o
 * @param {number} o.timeoutMs
 * @param {number} o.retries        dodatkowe próby po pierwszej
 * @param {number} o.backoffMs      odstęp przed ponowieniem (rośnie liniowo)
 * @param {string} o.userAgent
 * @param {(a: {url, status, body, headers, error, kind, durationMs, tMs, attempt}) => void} [o.onAttempt]
 * @returns {Promise<{ok: boolean, kind: 'ok'|'error'|'timeout', status: number|null, body: Buffer|null, headers: object, error: string|null, durationMs: number, tMs: number}>}
 */
export async function fetchWithRetry(url, { timeoutMs, retries, backoffMs, userAgent: ua, onAttempt = () => {}, fetchImpl = globalThis.fetch, sleep = sleepMs, now = () => Date.now() }) {
  let last = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt > 0) await sleep(backoffMs * attempt);
    const started = now();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    let result;
    try {
      const res = await fetchImpl(url, { headers: { 'User-Agent': ua, Accept: '*/*' }, signal: ctrl.signal, redirect: 'follow' });
      const body = Buffer.from(await res.arrayBuffer());
      const headers = { 'content-type': res.headers.get('content-type'), 'content-length': res.headers.get('content-length') };
      const ok = res.status === 200;
      result = { ok, kind: ok ? 'ok' : 'error', status: res.status, body, headers, error: ok ? null : `HTTP ${res.status}` };
    } catch (e) {
      const timeout = e?.name === 'AbortError' || e?.name === 'TimeoutError';
      result = { ok: false, kind: timeout ? 'timeout' : 'error', status: null, body: null, headers: {}, error: timeout ? `limit czasu ${timeoutMs} ms` : String(e?.cause?.code || e?.message || e) };
    } finally {
      clearTimeout(timer);
    }
    const tMs = now();
    last = { ...result, durationMs: tMs - started, tMs };
    onAttempt({ url, ...last, attempt });
    if (last.ok) return last;
    // 4xx poza 408/429 nie poprawi się od ponowienia.
    if (last.status && last.status >= 400 && last.status < 500 && last.status !== 408 && last.status !== 429) return last;
  }
  return last;
}
