# Kontrakty modułów zkm-ilawa-gtfs 1.0.0

Dokument dla implementujących. **Reguły są w `SPEC.md` i tylko tam** — ten plik ustala
interfejsy między modułami, formaty plików i podział pracy, tak żeby moduły pisane równolegle
dało się złożyć bez zgadywania. Gdy ten plik jest sprzeczny ze `SPEC.md`, wygrywa `SPEC.md`,
a sprzeczność trafia do pytań (niżej).

## 0. Zasady pracy

- `SPEC.md` jest nietykalny. Odchylenie od reguły albo niejasność → wpis w
  `.praca/pytania-<moduł>.md` (katalog poza gitem): *co*, *dlaczego*, *co zrobiłem do czasu
  decyzji*. Nie zmieniamy kodu wbrew regule.
- Żadnych poleceń git (commit, checkout, stash, push). Pracujemy w drzewie roboczym.
- Node ≥ 22, moduły ES (`.mjs`), **bez zależności w czasie działania**. W testach wolno użyć
  `protobufjs` (niezależny dekoder GTFS-RT) i `yaml` (parsowanie `openapi.yaml`, NF6).
- Testy: `node --test "test/**/*.test.mjs"`, plik `test/<moduł>-*.test.mjs`. Testy jednostkowe
  na małych fiksturach w `test/fixtures/<moduł>/` (tablice rejestracyjne w fiksturach zastąpione
  `TEST 00000`). Testy odbiorcze na kopii archiwum czytają `GTFS_TEST_DATA` (sekcja 12)
  i są pomijane (`t.skip`), gdy zmiennej nie ma. Liczby referencyjne — Załącznik C specyfikacji.
- Biała marka (zasada 13): w `src/` nie ma nazwy ani adresu wydawcy ani przewoźnika (także
  `ilawa`, `ILAWA`, `14-200`, `epasazer.pl`, `rozklad.com` w wartościach). Wszystko z profilu
  i z `brand.json`. Pilnuje tego `test/white-label.test.mjs`.
- Czas: wyłącznie `src/lib/time.mjs` ze strefą z profilu. Zakaz `Date#getHours()`,
  `new Date(rok, mies, dzień)`, `toLocaleString()` bez `timeZone`.
- Błędy: `log.error(kind, err)` liczy `gtfs_errors_total{component,kind}` (NF5). Żadnego pustego `catch`
  bez licznika albo wpisu do raportu.
- Nic nie kasuje plików w klasach A–C (NF8). Zmiana `.jsonl` → `.jsonl.gz` przy zamknięciu doby
  jest dozwolona (liczba plików ta sama).
- Kod: identyfikatory po angielsku, komentarze i komunikaty po polsku. Komentarz mówi
  *dlaczego* (reguła, pomiar), nie *co*.

## 1. Układ repozytorium i właściciele

| Ścieżka | Właściciel |
| --- | --- |
| `bin/zkm.mjs`, `src/config.mjs`, `src/version.mjs`, `src/key.mjs`, `src/lib/{time,hash,atomic,csv,zip,jsonschema,log,metrics,nonet}.mjs`, `src/adapters/http.mjs`, `src/archive/{raw,snapshot}.mjs`, `src/fetchers/follow.mjs`, `schemas/{operator,brand,instance}.schema.json`, `operators/zkm-ilawa/operator.json`, `examples/`, `test/core-*.test.mjs`, `test/white-label.test.mjs` | rdzeń (gotowe) |
| `src/adapters/epasazer/*`, `src/fetchers/stream.mjs`, `src/carrier-calendar.mjs`, `test/sources-*.test.mjs` | **ŹRÓDŁA** |
| `src/adapters/rozklad7xp/*`, `src/fetchers/pages.mjs`, `src/build/assemble.mjs`, `src/gate/external-control.mjs`, `test/assemble-*.test.mjs` | **SKŁADANIE** |
| `src/registers/*`, `schemas/registers/*`, `operators/zkm-ilawa/registers/*`, `src/build/{index,calendar,gtfs,netex,geojson,report}.mjs`, `src/gate/{index,validate,regression}.mjs`, `src/releases/*`, `src/nightly.mjs`, `test/package-*.test.mjs` | **PACZKA** |
| `src/lib/protobuf.mjs`, `proto/gtfs-realtime.proto`, `src/rt/*`, `src/tides/*`, `src/replay/*`, `schemas/{rt-archive,observation-log}.schema.json`, `schemas/tides/*`, `test/rt-*.test.mjs` | **RT** |
| `src/server/*`, `test/server-*.test.mjs` | **SERWER** |
| `src/reconcile/*`, `test/reconcile-*.test.mjs` | **UZGADNIACZ** |

Moduł może czytać kod innych, ale zmienia tylko swoje pliki. Potrzebna zmiana w cudzym pliku →
pytanie w `.praca/pytania-<moduł>.md` z proponowaną łatką.

## 2. Biblioteki wspólne (gotowe)

- `src/lib/time.mjs` — `localParts(ms, tz)`, `localToEpochMs(date, secOfDay, tz)`,
  `parseLocalDateTime('YYYY-MM-DD HH:MM:SS', tz)`, `serviceDayReferenceMs(date, tz)` („południe
  minus 12 h”), `serviceTimeToEpochMs(date, secs, tz)`, `epochMsToServiceTime(date, ms, tz)`,
  `serviceDayOf(ms, tz, dayStartSecs)`, `serviceDayForPlannedStart(readMs, 'HH:MM:SS', tz,
  dayStartSecs)` → `{serviceDate, startSecs}` (6.7), `addDays`, `weekday` (1 = pn … 7 = nd),
  `daysBetween`, `dateRange`, `parseHms`, `formatHms`, `formatHm`, `compactDate`, `expandDate`,
  `isoLocal(ms, tz)`, `isoDuration(secs)`.
- `src/key.mjs` — `makeKey({scheme, dayType, line, variantNo, direction, startSecs})`,
  `parseKey(key, {ownVariantRange})`, `qualify(slug, key)`, `localKey`, `netexId(slug, type, id)`,
  `KeyError`.
- `src/config.mjs` — `loadInstance(file = GTFS_CONFIG)` → `{file, instance, brand, operators:
  Map<slug, profile>, dirs: {raw, releases, rt, out}, operatorsDir}`; `operatorDirs(cfg, slug)` →
  `{raw, releases, rt, out, registers}` (już z `/<slug>`); `loadOperator(slug, dir)`;
  `adminToken()`. Profil ma dodatkowo `tz`, `dayStartSecs`, `dir`, `registersDir`.
- `src/lib/hash.mjs` — `sha256`, `shortHash(x, n=10)`, `hashJson`, `canonicalJson`.
- `src/lib/atomic.mjs` — `writeFileAtomic`, `writeJsonAtomic`, `readJson(file, fallback)`,
  `acquireLock(file, {what, staleMs})` → `{touch(), release()}` / `LockError`.
- `src/lib/csv.mjs` — `toCsv(rows, columns)`, `parseCsv(text)`.
- `src/lib/zip.mjs` — `writeZip([{name, data}], {date: 'YYYY-MM-DD'})` (deterministyczny),
  `readZip(buf)` → `Map(name → Buffer)`.
- `src/lib/jsonschema.mjs` — `validate(schema, value)` → lista błędów (podzbiór 2020-12,
  nieobsługiwane słowo = wyjątek).
- `src/lib/log.mjs` — `createLogger(component)` → `{info, warn, error(kind, err, data), child}`.
- `src/lib/metrics.mjs` — `Registry` (`counter`, `gauge`, `render`, `toFamilies`),
  `renderFamilies`, `processRegistry`, `writeState(file, {families, ...})`.
- `src/lib/nonet.mjs` — `forbidNetwork(what)`: każda próba połączenia rzuca `NetworkForbidden`.
- `src/adapters/http.mjs` — `fetchWithRetry(url, {timeoutMs, retries, backoffMs, userAgent,
  onAttempt})`, `userAgent(brand)`.
- `src/archive/raw.mjs`, `src/archive/snapshot.mjs` — sekcja 4.

## 3. Konfiguracja

Schematy: `schemas/{operator,brand,instance}.schema.json`. Przykład: `examples/przyklad/`.
Polecenia czytają wyłącznie `GTFS_CONFIG` i `GTFS_ADMIN_TOKEN`. Każde polecenie to moduł
z `export async function main(args, {cfg, log}) → kod wyjścia` (wywołuje go `bin/zkm.mjs`).

| Polecenie | Moduł | Opcje |
| --- | --- | --- |
| `serwer` | `src/server/index.mjs` | — |
| `pobieracz` | `src/fetchers/stream.mjs` | `--operator <slug>` (domyślnie wszyscy z instancji), `--interval <s>` (najwyżej rzadziej niż profil; podgląd: 15), `--once` |
| `podazanie` | `src/fetchers/follow.mjs` | `--operator`, `--from <surowe-zywe dotychczasowego pobieracza>`, `--interval`, `--once` — równoległy przebieg (13.1), bez sieci |
| `pobierz-rozklad` | `src/fetchers/pages.mjs` | `--operator`, `--max-pages <n>` |
| `budowa` | `src/build/index.mjs` | `--operator`, `--day YYYY-MM-DD` (doba archiwum stron; domyślnie ostatnia), `--today YYYY-MM-DD` (data bramki; domyślnie dziś), `--no-publish` |
| `nocne` | `src/nightly.mjs` | `--operator`, `--skip-fetch`, `--day` |
| `wydania-import` | `src/releases/import.mjs` | `--operator`, `--from <katalog z releases.json>` |
| `odtworz` | `src/replay/index.mjs` | `--operator`, `--day`, `--out <katalog>` |
| `uzgadniacz` | `src/reconcile/index.mjs` | `--operator`, `--osm <wycinek>`; `--apply <propozycje.json> --registers <katalog>` |

## 4. Katalogi danych (10.4, 13.2)

Każda klasa w osobnym katalogu z `instance.json`; w każdym podkatalog przewoźnika `<slug>/`.

```
A  <raw>/<slug>/surowe-rozklad/dni/RRRR-MM-DD.jsonl        spis dokumentów (strony Rozkładu7xp, dobowe zapytania systemu tablic)
A  <raw>/<slug>/surowe-rozklad/tresci/ab/<sha256>.gz       treść adresowana zawartością
A  <raw>/<slug>/surowe-zywe/RRRR-MM-DD.jsonl[.gz]          strumień (pojazdy, komunikaty), doba samowystarczalna
A  <raw>/<slug>/migawka.json                               migawka pobieracza (src/archive/snapshot.mjs)
A  <raw>/<slug>/stan/pobieracz-<źródło>.json               stan pobieracza dla metryk (writeState)
A  <raw>/<slug>/.blokada-<źródło>                          blokada jednego pisarza
B  <releases>/<slug>/releases.json                         indeks wydań = wskaźnik bieżącego wydania (pole `aktualne`)
B  <releases>/<slug>/releases/<początek>-<skrót>.zip       wydanie, niezmienne
C  <rt>/<slug>/archive/<doba>.jsonl[.gz]                   archiwum RT (pisze serwer; .gz po zamknięciu doby)
C  <rt>/<slug>/observations/<doba>.json                    dziennik obserwacji doby (pisze serwer, atomowo)
C  <rt>/<slug>/punctuality/<doba>.json                     zestawienie punktualności zamkniętej doby (pisze serwer)
C  <rt>/<slug>/{archive,observations,punctuality}-v1/      oryginały dób przeliczonych z poprzedniego kształtu
D  <out>/<slug>/reports/build.json                         raport budowy (zawsze, także po odrzuceniu)
D  <out>/<slug>/reports/reconciliation.json, proposals.json  uzgadniacz
D  <out>/<slug>/derived/<wydanie>/{netex.zip,stops.geojson,routes.geojson}   pliki pochodne wydania
D  <out>/<slug>/rejected/<RRRRMMDDTHHMMSSZ>-<skrót>.{zip,json}   paczki odrzucone z powodem
D  <out>/<slug>/history/<doba>/{tides.zip,punctuality.json}      zamknięte doby (zadanie nocne)
D  <out>/<slug>/carrier-calendar.json                      kalendarz przewoźnika (8.3)
D  <out>/<slug>/state/nightly.json                         stan zadania nocnego dla metryk
```

Uwaga do pytań: 10.4 zalicza TIDES i punktualność do klasy C, a 13.1 mówi, że zadanie nocne
pisze A, B i D — dlatego paczki zamkniętych dób leżą w D (da się je odtworzyć z C i B).

## 5. Archiwum surowe i migawka (gotowe: `src/archive/raw.mjs`, `snapshot.mjs`)

`archiveFor(<raw>/<slug>, profile)` (albo `openRawArchive(dir, {tz, operator, aliases})`) → `{documents, stream}`; aliasy nazw źródeł starego archiwum pochodzą z profilu (`legacy.archive_source_aliases`).

- `documents.put({source, url, params, type, status, body, error, headers, durationMs, tMs})` →
  skrót. Wpis spisu: `{t, t_ms, zrodlo, przewoznik, url, parametry, typ, status, bajtow, sha,
  czas_ms, blad?, naglowki?, poczatek?}`. Nieudana odpowiedź zawsze w spisie (z `poczatek` —
  pierwsze 512 B), udana — raz na dobę dla tej samej treści pod tym adresem.
- `documents.days()`, `records(day)` → `{records, broken}`, `content(sha)` → Buffer,
  `documentsOfDay(day, {source})` → `Map(url → {record, text})` (ostatni udany wygrywa).
- `stream.append({source, path, url, status, body, error, durationMs, tMs, head})` — pierwszy
  wpis ścieżki w dobie z pełną `tresc`, kolejne identyczne jako `bezZmian: <sha>`; błąd jako
  `{blad, poczatek}`.
- `stream.read(day, {paths, stats})` — `for await` po obiektach `{tMs, source, path, status, ok,
  body, sha, error, unchanged}`; rozwija `bezZmian` (także stary format z poprzedniej doby).
- `stream.closeDays(beforeDay)`, `stream.days()`, `stats()` → `{bytes, lastWriteMs, days}`.
- Źródła: `rozklad7xp`, `epasazer` (stare nazwy z archiwum pierwszej implementacji tłumaczy alias z profilu).
  Ścieżki strumienia: `moving_vehicles/<c>`, `msgs/<c>`; dokumenty systemu tablic idą do
  magazynu dokumentów z `url` pełnym adresem.

Migawka (`<raw>/<slug>/migawka.json`, zapis atomowy po każdej próbie):

```json
{ "v": 1, "operator": "zkm-ilawa",
  "attempt":  { "t_ms": 0, "result": "ok|error|timeout", "status": 200, "error": null },
  "vehicles": { "t_ms": 0, "sha": "…", "body": [] },
  "messages": { "t_ms": 0, "sha": "…", "body": [] },
  "last_ok_ms": 0 }
```

`vehicles` i `messages` pochodzą wyłącznie z udanych pobrań i niosą ich czas — nieudana próba
zmienia tylko `attempt`. `vehicles.t_ms` to `header.timestamp` kanałów (11.6).

## 6. Adapter systemu tablic (ŹRÓDŁA) — `src/adapters/epasazer/parse.mjs`

Wszystkie funkcje czyste, z profilem w argumencie:

```js
parseVehicles(body, profile) → Vehicle[]
Vehicle = {
  side: '15', sideRaw: '015',            // postać kanoniczna według profile.vehicles.side_number
  plate: string|null,                    // tylko gdy profile.vehicles.publish_plates
  line: '3'|null,                        // z identyfikatora wariantu (grupa `line`), inaczej z line_number przed „ - ”
  variantId: '3_1_1'|null, variantNo: 1|null, direction: 0|1|null,
  task: '1974'|null, brigade: '2BA'|null,
  plannedStart: '15:40:00'|null, plannedEnd: '16:03:00'|null,
  delaySec: 802|null,                    // dodatnia = spóźnienie; |x| > max_delay_s → null i delayRejected=true
  delayRejected: boolean,
  lat: number|null, lon: number|null,
  nextStopId: '083-01'|null,             // postać kanoniczna słupka
  destination: string|null,              // pole `direction` źródła = cel kursu (nie azymut)
  readMs: number|null,                   // last_time w strefie przewoźnika
  inService: boolean                     // ma linię, wariant i numer zadania (6.7)
}
parseMessages(body, profile) → [{id, text, lang, start_ms|null, end_ms|null, lines: [], stops: []}]
parseDeparturesDate(body, profile) → {dayType: 'R'|null, departures: [{stopId, line, variantId, operatorTripId, time: 'HH:MM:SS'}]}
parseStopPoints / parseLines / parseVariants / parseDayTypes (rejestry systemu tablic, dla uzgadniacza)
canonicalStopId('00501', profile) → '005-01'
```

Pusta wartość to `profile.sources.epasazer.empty_value` („ - ”). Prędkości i `direction` nie
publikujemy jako ruchu (4.2).

`src/carrier-calendar.mjs` (ŹRÓDŁA): `carrierCalendar(documents, {from, to}, profile)` →
`{days: {'RRRR-MM-DD': 'R'}, sources: [{day, url, sha}]}` z odpowiedzi `departures/date` w archiwum;
zadanie nocne zapisuje to do `<out>/<slug>/carrier-calendar.json`.

## 7. Rejestry 1.0.0 (PACZKA) — `operators/<slug>/registers/`

Każdy plik ma schemat w `schemas/registers/`. Wartości wyliczone są zabronione (schemat ich nie
dopuszcza). Kolumny pochodzenia: `source`, `confirmations`, `checked_at`, `note`.

- `stops.csv` — `stop_id,stop_code,stop_name,stop_lat,stop_lon,location_type,parent_station,status,source,confirmations,checked_at,note`;
  `status`: `ok` | `sporny`.
- `lines.json` — `{ "lines": [{ "line": "3", "route_id": "L3", "name": "…", "color": "1E7A46", "text_color": "FFFFFF", … }],
  "variants": [{ "id": "3_4_0", "line": "3", "variant_no": 4, "direction": 0, "destination": "Dworcowa", "stops": ["…"], "basic": true, "basic_note": "…", … }] }`
  — `destination` to napis na czole pojazdu bez numeru słupka (7.2 reguła 7).
- `shapes.json` — `{ "shapes": [{ "variant": "3_4_0", "shape_id": "S000", "points": [[lat, lon], …], "source": "routing|gps", "fingerprint": { "osm_extract": {"date", "sha256"}, "router": "…", "computed_at": "…", "passes": 0 } }] }`.
- `calendar.json` — okno (stałe), usługi `{id, day_type, weekdays: [1..7], school_only}`,
  święta `{date, name, timetable: 'N'|'S'|'R'|null, from?, until?, source}` (`null` — nic nie jeździ;
  `from`/`until` — jeżdżą tylko kursy, które ruszają w tych godzinach), przerwy w nauce, ferie
  zimowe ze źródłem, wyjątki
  `{date, service, type: 'add'|'remove', reason}`.
- `trips.json` — `{ "trips": [{ "key": "Z1-R-3-03-1-2215", "operator_trip_id": "2075"|null, "block_id": "B31AR/01/2"|null, "status": "aktywny"|"zastąpiony", "successor": null, "replaced_on": null, "source": "…", "confirmations": 0, "checked_at": "…", "note": "" }] }`.
  Drugi kurs o tych samych cechach (codzienny i szkolny o tej samej minucie) ma na końcu klucza numer
  od 2: `Z1-R-3-02-0-0816-2`; pierwszy, codzienny, zostaje bez numeru.
  Usługi z godzinami świąt paczka dzieli na pory: `NIEDZIELA_PRZED_1400`, `NIEDZIELA_OD_1900`,
  `SOBOTA_OD_1900` (`packageServices` w `src/build/calendar.mjs`).
- `corrections.json` — `{ "corrections": [{ "target": "stop", "id": "090-01", "set": {"stop_lat": …}, "reason": "…", "source": "…", "date": "…" }] }`.

Odczyt: `src/registers/load.mjs` → `loadRegisters(dir)` →

```js
Registers = {
  stops: Map(stop_id → row), lines: Map(line → {...}), variants: Map(id → {...}),
  shapes: Map(variant → {...}), calendar: {...}, trips: Map(key → {...}), corrections: [...],
  hashes: { 'stops.csv': sha256, … }      // do manifestu wejść
}
```

## 8. Składanie (SKŁADANIE) — `src/build/assemble.mjs`

```js
assemble({ documents: Map(url → {record, text}), registers: Registers, profile }) → Model
Model = {
  operator, day,                                   // doba archiwum stron
  inputs: [{ url, sha }],                          // posortowane po url — strony użyte w budowie
  trips: [Trip],                                   // posortowane po key
  findings: [{ rule: '7.2/5', severity: 'info'|'warning'|'error', message, data }]
}
Trip = {
  key, dayType, line, variantId, variantNo, direction,
  school: boolean,                                 // reguły 8 i 13
  letters: ['s'],                                  // oznaczenia przy odjeździe z pierwszego słupka
  headsign,                                        // z rejestru wariantu
  ownVariant: boolean,                             // zakres 32–63
  stops: [{ stopId, arr, dep, timepoint: 0|1, how: 'source'|'interpolated'|'terminal' }]  // sekundy doby obsługi
}
```

`src/gate/external-control.mjs`:
`externalControl({ documents, files: Map(name → Buffer), profile, registers })` →
`{ pages, departures, matched, offByOne: [...], onTwin: [...], broken: [...], unrecognized: [...] }`
— każdy odjazd ze stron `r7xp` (rozkłady przystankowe) z archiwum tej budowy ma odpowiednik w paczce.

`src/fetchers/pages.mjs` (SKŁADANIE): `fetchPages({ archive, profile, brand, registers, log })` —
pełna lista stron z wykazu słupków, wzorców i rejestru wariantów, nie z potrzeb algorytmu.

## 9. Paczka, bramka, wydania (PACZKA)

- `buildGtfs({ model, registers, profile, brand, programVersion })` →
  `{ files: [{name, data}], counts, feedVersion, manifest, findings }`. Pliki: `agency.txt`,
  `stops.txt`, `routes.txt`, `trips.txt` (z `block_id`, `operator_trip_id`), `stop_times.txt`
  (z `timepoint`, `pickup_type`, `drop_off_type`), `calendar.txt`, `calendar_dates.txt`,
  `shapes.txt`, `feed_info.txt`, `attributions.txt`. `feed_version` = skrót manifestu wejść
  (rejestry, strony, wersja programu). Paczka: `writeZip(files, {date: początek ważności})`.
- Wydanie: nazwa `<początek ważności>-<shortHash(zip)>`. `releases.json` zachowuje kształt
  dotychczasowy (`aktualne`, `wydan`, `wydania[]: {wersja, plik, bajtow, skrotTresci,
  opublikowane, liczby, manifest, bramka}`) na dysku; ścieżka `gtfs/releases.json` wydaje go
  z angielskimi nazwami pól (`src/server/keys.mjs`).
- `src/releases/store.mjs`: `openReleases(dir)` → `{ index(), current() → {name, file, feedVersion}|null,
  add(zipBuf, meta) → {name, created}, setCurrent(name) }` — dopisanie i zmiana `aktualne` jednym
  atomowym zapisem indeksu; istniejąca nazwa z inną treścią → wyjątek (N21).
- Bramka: `runGate({ files, zip, previous, documents, registers, profile, today })` →
  `{ passed, findings: [{check, severity, message, data}], counts, external }`.
- Raport budowy `<out>/<slug>/reports/build.json` — zawsze; stan dla metryk
  `<out>/<slug>/state/nightly.json`: `{ build_end_ms, gate_passed, findings: {error, warning},
  feed_version, release }`.
- Kolejność publikacji (10.1 pkt 5): pliki pochodne do `derived/<wydanie>/` → dopisanie wydania
  i zmiana `aktualne` (jeden zapis) → raport. Serwer obserwuje `releases.json`.

## 10. Czas rzeczywisty (RT)

- `src/rt/schedule.mjs`: `loadSchedule(zipBuf, profile)` → indeks wydania: `{ feedVersion,
  agencyId, routes, trips: Map(trip_id → {route_id, service_id, direction_id, headsign,
  block_id, operator_trip_id, stops: [{stop_id, seq, arr, dep}]}), stops, servicesOn(date) →
  Set, dayTypeOf(date) }`.
- `src/rt/bind.mjs`: `bindVehicles({ vehicles, schedule, tripRegister, carrierCalendar, nowMs,
  profile })` → `[{ vehicle, binding: {level: 1|2|3|null, tripId, serviceDate, startTime,
  reason} }]` + `conflicts` — reguły 6.7.
- `src/rt/feeds.mjs`: `buildFeeds({ snapshot, schedule, tripRegister, carrierCalendar, nowMs,
  profile })` → `{ vehiclePositions, tripUpdates, alerts, bound, stats }` — obiekty w postaci
  pól z `gtfs-realtime.proto` (snake_case, wyliczenia nazwami); `encodeFeed(obj)` → Buffer
  (`src/lib/protobuf.mjs`). Ta sama migawka + wydanie + chwila → ta sama odpowiedź.
- Archiwum RT, dziennik obserwacji, punktualność, SIRI-Lite, TIDES, `v1/vehicles` — sekcje 11.7–11.10.
  Ścieżki, które istniały w dotychczasowym serwerze (`gtfs-rt/archive/*`, `v1/vehicles`,
  `v1/history/*`, `siri/*`), mają angielskie nazwy pól (N17); dawny kształt zostaje tylko na
  ścieżkach wycofywanych (9.4).
- **Jedna rzecz ma jedną nazwę**, tę samą w paczce, w archiwum, w dzienniku i w API: z GTFS, potem
  z GTFS-RT, potem z TIDES; własną tylko wtedy, gdy żaden z nich jej nie ma (`variant_id`,
  `operator_trip_id`). **Ta sama nazwa ma wszędzie ten sam typ, jednostkę i format** (SPEC 9.2):
  lista w liczbie mnogiej, liczba rzeczy `…_count`, `count` to długość listy obok, podział
  `…_by_…`, chwila `…_at`. Pilnuje tego `test/server-keys.test.mjs`. `trip_id` ma postać lokalną
  (jak w `trips.txt`), linia ma `route_id` (`L1`) i `route_short_name` (`1`). Indeks wydań
  i raport uzgadniacza mają na dysku nazwy wewnętrzne; na odpowiedź zamienia je `src/server/keys.mjs`.
- Zmiana kształtu wiersza archiwum albo dziennika podnosi jego `v`; doby w poprzednim kształcie
  przelicza `src/rt/upgrade.mjs` przy starcie serwera, przed silnikiem, z kopią oryginału w `*-v1/`.
- `src/replay/index.mjs`: odtwarza archiwum RT i dziennik obserwacji doby z archiwum surowego do
  własnego katalogu; wynik równy zapisanemu przez serwer.

**Silnik RT — interfejs między RT a SERWEREM** (`src/rt/engine.mjs`, właściciel RT):

```js
createRtEngine({ profile, rtDir /* <rt>/<slug> */, log, registry /* Registry z src/lib/metrics.mjs */ }) → {
  setSchedule(schedule, { tripRegister, carrierCalendar }), // po zmianie wydania; tripRegister = registers.trips (Map key → wpis),
                                                            // carrierCalendar = {days: {...}} albo null
  onSnapshot(snapshot, nowMs),       // nowa migawka: parsowanie, wiązanie, wiersze archiwum RT (jedyny pisarz: serwer),
                                     // dziennik obserwacji (zapis atomowy, najwyżej co 10 s), zamknięcie minionej doby
  current(nowMs) → {                 // czas życia ramki liczony do nowMs; wynik w pamięci najwyżej 1 s
    vehiclePositions: { pb: Buffer, json: object }, tripUpdates: {...}, alerts: {...},
    vehicles: object,                // odpowiedź v1/vehicles (nazwy pól z GTFS-RT)
    header_ms: number|null },
  siri(kind /* 'vehicle-monitoring'|'stop-monitoring' */, query /* URLSearchParams */, nowMs) → object,
  history: { days(), day(date), journeys(date), summary(from, to, { routeId }) },   // v1/history/* (11.8); doba bieżąca w pamięci ≤ 1/min
  archiveDays() → [{ date, closed, bytes }], archiveFile(date) → ścieżka .jsonl.gz zamkniętej doby albo null,
  stats(nowMs) → { vehicles: {bound, unbound}, levels: {'1','2','3','none'}, conflicts_total,
                   calendar_mismatch: 0|1, delay: {median, p90, min, max}, snapshot_age_s },
  close()                            // SIGTERM: domknięcie plików
}
```

**Dziennik obserwacji** (`<rt>/<slug>/observations/<doba>.json`, schemat `schemas/observation-log.schema.json`):

```json
{ "v": 2, "operator": "zkm-ilawa", "service_date": "2026-12-08", "day_type": "R", "closed": false, "feed_version": "…",
  "journeys": [ { "trip_id": "Z1-R-3-03-1-2215", "route_id": "L3", "route_short_name": "3",
                  "variant_id": "3_3_1", "start_time": "22:15:00",
                  "first_ms": 0, "last_ms": 0, "readings": 0,
                  "vehicle_ids": ["15"], "block_ids": ["2BA"], "operator_trip_ids": ["1974"],
                  "levels": [1], "reported_start_times": ["22:15:00"] } ] }
```

Wykonanie bez wiązania ma `trip_id: null` i jest rozpoznawane po `route_short_name` + `variant_id` +
`start_time` — z tego uzgadniacz wie o kursach jadących, których nie ma w rejestrze (Załącznik D).
Uzgadniacz czyta dzienniki (klasa C) i archiwum surowe, nigdy wyników budowy (8.5).

## 11. Serwer (SERWER)

- Jeden proces, przewoźnicy pod `/<slug>/…`, ścieżki instancji `metrics`, `status`, `/`.
- Czyta: migawkę (A, po zmianie), `releases.json` (B, po zmianie), `derived/` i raporty (D),
  stan pobieraczy i zadania nocnego (pliki stanu). Pisze wyłącznie C. Nie otwiera połączeń.
- Zasady HTTP 9.3, warstwa zgodności 9.4 (lista ścieżek w teście), OpenAPI 3.1 z adresami
  i marką z konfiguracji, portal wydawcy.
- `status`: `{ ready, publisher, operators: { <slug>: { release, feed_version, snapshot_age_s,
  bound_count, unbound_count, binding_levels, gate } } }` — bez ścieżek na dysku.

## 12. Dane testowe (`GTFS_TEST_DATA`)

```
$GTFS_TEST_DATA/surowe/zkm-ilawa/surowe-rozklad/dni/{2026-12-07,2026-12-08}.jsonl   (tylko do odczytu)
$GTFS_TEST_DATA/surowe/zkm-ilawa/surowe-rozklad/tresci/…
$GTFS_TEST_DATA/surowe/zkm-ilawa/surowe-zywe/{2026-12-07.jsonl.gz,2026-12-08.jsonl}
$GTFS_TEST_DATA/wydania-14-200/{releases.json, releases/*.zip}   (wydanie referencyjne 2026-09-01-74ef2fe432)
```

Kod pierwszej implementacji (do przeniesienia sprawdzonych algorytmów, nie do kopiowania
błędów — Załącznik B): `automatyzacje/zkm/` w repozytorium 14-200.pl
(rejestry w `rejestry/`, model rozkładu `src/komunikacja/dane/rozklad.json` w tym samym repozytorium).
