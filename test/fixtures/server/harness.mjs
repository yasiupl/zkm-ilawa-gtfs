// Serwer testowy w procesie testu: instancja z `setup.mjs`, zegar stały, port losowy.
// Żądania przez `node:http` (bez `fetch`): pełna kontrola nad nagłówkami, bez samoczynnego
// rozpakowania gzip i bez podążania za przekierowaniami.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { REPO_ROOT } from '../../../src/config.mjs';
import { createLogger } from '../../../src/lib/log.mjs';
import { startServer, loadDeps } from '../../../src/server/index.mjs';
import { makeInstance, cleanup, NOW_MS } from './setup.mjs';
import { stubDeps } from './stub-engine.mjs';

/** Tryby zależności: zaślepki zawsze, prawdziwe moduły RT i PACZKI — gdy już są w drzewie. */
export const REAL_AVAILABLE = fs.existsSync(path.join(REPO_ROOT, 'src', 'rt', 'engine.mjs'))
  && fs.existsSync(path.join(REPO_ROOT, 'src', 'releases', 'store.mjs'));
export const MODES = REAL_AVAILABLE ? ['stub', 'real'] : ['stub'];
export const ADMIN_TOKEN = 'sekret-testu-administracyjnego';

export function request(port, method, p, headers = {}, body = null) {
  return new Promise((resolve, reject) => {
    // Długość treści jawnie: bez niej DELETE i OPTIONS z treścią nie mają ramki (błąd parsera, nie serwera).
    const h = body ? { 'Content-Length': Buffer.byteLength(body), ...headers } : headers;
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: h, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        resolve({ status: res.statusCode, headers: res.headers, body: buf, text: () => buf.toString('utf8'), json: () => JSON.parse(buf.toString('utf8')) });
      });
    });
    r.on('error', reject);
    if (body) r.write(body);
    r.end();
  });
}

/**
 * @param {object} [o]
 * @param {'stub'|'real'} [o.mode]
 * @param {object} [o.instance]  opcje `makeInstance`
 * @param {string|null} [o.adminToken]
 */
export async function startFixtureServer({ mode = 'stub', instance = {}, adminToken = ADMIN_TOKEN, nowMs = NOW_MS } = {}) {
  const inst = makeInstance(instance);
  const lines = [];
  const log = createLogger('serwer', { sink: (l) => lines.push(l) });
  const deps = mode === 'real' ? await loadDeps() : await stubDeps();
  let now = nowMs;
  const srv = await startServer({ cfg: inst.cfg, log, deps, clock: { now: () => now }, adminToken: () => adminToken, host: '127.0.0.1', port: 0, poll: false });
  const get = (p, headers = {}) => request(srv.port, 'GET', p, headers);
  return {
    inst, srv, deps, lines, get,
    port: srv.port,
    req: (method, p, headers = {}, body = null) => request(srv.port, method, p, headers, body),
    setNow: (ms) => { now = ms; },
    async close({ keepData = false } = {}) {
      await srv.close();
      if (!keepData) cleanup(inst.root);
    },
  };
}
