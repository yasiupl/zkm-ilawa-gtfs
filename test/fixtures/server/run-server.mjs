// Serwer w procesie potomnym (test bez połączeń wychodzących i zatrzymania sygnałem).
// Każda próba połączenia wychodzącego albo zapytania DNS jest zapisywana na stderr jako
// `NETWORK-ATTEMPT …` i kończy się błędem — test sprawdza, że nie było żadnej.
// Zmienne: GTFS_CONFIG (instancja), GTFS_TEST_NOW_MS (zegar stały), GTFS_TEST_DEPS=stub|real.
import net from 'node:net';
import dns from 'node:dns';
import { loadInstance } from '../../../src/config.mjs';
import { createLogger } from '../../../src/lib/log.mjs';

const attempt = (what, detail) => {
  process.stderr.write(`NETWORK-ATTEMPT ${what} ${detail ?? ''}\n`);
  throw new Error(`połączenie wychodzące zabronione (${what})`);
};
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function patchedConnect(...args) {
  const o = args[0];
  // Gniazda IPC (ścieżka) nie są połączeniem sieciowym; każdy host i port — jest.
  if (o && typeof o === 'object' && o.path) return connect.apply(this, args);
  return attempt('connect', JSON.stringify(typeof o === 'object' ? { host: o?.host, port: o?.port } : args.slice(0, 2)));
};
// `listen(port, host)` rozwiązuje adres nasłuchu przez dns.lookup — dla literału IP to nie jest
// zapytanie do sieci, więc go przepuszczamy; każda nazwa hosta jest próbą.
const lookup = dns.lookup;
dns.lookup = function patchedLookup(h, ...rest) {
  if (net.isIP(String(h))) return lookup.call(this, h, ...rest);
  return attempt('dns.lookup', h);
};
for (const name of ['resolve', 'resolve4', 'resolve6']) dns[name] = (h) => attempt(`dns.${name}`, h);
dns.promises.lookup = async (h) => attempt('dns.promises.lookup', h);
globalThis.fetch = async (u) => attempt('fetch', String(u));

const cfg = loadInstance(process.env.GTFS_CONFIG);
const log = createLogger('serwer');
let deps = null;
if (process.env.GTFS_TEST_DEPS === 'stub') deps = await (await import('./stub-engine.mjs')).stubDeps();
const nowMs = Number(process.env.GTFS_TEST_NOW_MS) || null;
const { main } = await import('../../../src/server/index.mjs');
const code = await main([], { cfg, log, deps, listen: { host: '127.0.0.1', port: 0 }, clock: nowMs ? { now: () => nowMs } : null });
process.exit(code);
