// Ostatni znany adres źródła — zapas na czas awarii DNS.
//
// Adres IP z ostatniej udanej odpowiedzi DNS zostaje w pamięci i w pliku; gdy DNS zawodzi
// albo milczy, łączymy się pod ten adres. Awaria samego DNS nie robi luki w archiwum (4.2).
//
// Pierwszeństwo ma DNS, nie zapamiętany adres: po przeprowadzce źródła stary serwer może
// jeszcze długo odpowiadać zamrożonymi danymi. Nazwa w połączeniu się nie zmienia, więc
// certyfikat jest sprawdzany jak zawsze i cudzy serwer pod dawnym adresem nie przejdzie.
import dns from 'node:dns';
import { readJson, writeJsonAtomic } from '../lib/atomic.mjs';

function readAddresses(file, host) {
  try {
    const saved = readJson(file, null);
    return saved?.host === host && Array.isArray(saved.addresses) && saved.addresses.length ? saved.addresses : null;
  } catch {
    return null; // uszkodzony plik: zapas zbuduje się od nowa
  }
}

/** Funkcja o kształcie `dns.lookup` z zapasem dla jednej nazwy; pozostałe idą prosto do `lookup`. */
export function lookupWithLastKnown({ host, file, log, waitMs = 2000, lookup = dns.lookup }) {
  let known = readAddresses(file, host);
  let pending = null; // jedno pytanie naraz: wolny DNS nie może zająć wszystkich wątków
  let onLastKnown = false;

  function ask() {
    pending ??= new Promise((resolve, reject) => {
      lookup(host, { all: true }, (e, list) => (e ? reject(e) : resolve(list)));
    }).then((list) => {
      if (onLastKnown) {
        onLastKnown = false;
        log.info('DNS znów odpowiada', { host });
      }
      if (JSON.stringify(list) !== JSON.stringify(known)) {
        known = list;
        try {
          writeJsonAtomic(file, { host, addresses: list });
        } catch (e) {
          log.warn('nie zapisano adresu źródła', { host, error: e.message }); // zapas działa do końca procesu
        }
      }
      return list;
    }).finally(() => { pending = null; });
    return pending;
  }

  async function resolveHost() {
    const question = ask();
    if (!known) return question;
    let timer;
    const limit = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`brak odpowiedzi w ${waitMs} ms`)), waitMs);
    });
    try {
      return await Promise.race([question, limit]);
    } catch (e) {
      question.catch(() => {}); // spóźniony błąd nie ma już odbiorcy
      if (!onLastKnown) {
        onLastKnown = true;
        log.warn('DNS nie działa, połączenie pod ostatni znany adres', { host, error: e.code || e.message });
      }
      return known;
    } finally {
      clearTimeout(timer);
    }
  }

  return function lookupHost(name, options, callback) {
    if (name !== host) return lookup(name, options, callback);
    const cb = typeof options === 'function' ? options : callback;
    const o = typeof options === 'number' ? { family: options } : typeof options === 'object' && options ? options : {};
    const family = { IPv4: 4, IPv6: 6 }[o.family] ?? o.family ?? 0;
    resolveHost().then((list) => {
      const matching = family ? list.filter((a) => a.family === family) : list;
      if (!matching.length) {
        throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: 'ENOTFOUND', hostname: host });
      }
      return matching;
    }).then(
      // setImmediate: wyjątek z cudzego wywołania zwrotnego nie może utknąć w obietnicy.
      (l) => setImmediate(() => (o.all ? cb(null, l) : cb(null, l[0].address, l[0].family))),
      (e) => setImmediate(() => cb(e)),
    );
  };
}

/**
 * Włącza zapas w całym procesie i zwraca funkcję, która go wyłącza. Wbudowany `fetch` nie
 * przyjmuje własnego rozwiązywania nazw bez dodatkowej biblioteki, ale przy każdym połączeniu
 * woła `dns.lookup`.
 */
export function useLastKnownAddress({ url, file, log, waitMs }) {
  const previous = dns.lookup;
  dns.lookup = lookupWithLastKnown({ host: new URL(url).hostname, file, log, waitMs, lookup: previous });
  return () => { dns.lookup = previous; };
}
