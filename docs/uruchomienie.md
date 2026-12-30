# Uruchomienie zkm-ilawa-gtfs na infrastrukturze — projekt

**Status: przyjęty 29.12.2026, przed wdrożeniem.** Decyzje Marcina: obraz z submodułu budowany na
hoście, równoległy przebieg przez kilka dni, historia przeliczona z obecnej instancji. Dokument przekłada wymagania z sekcji 13 `SPEC.md` na
hosty, na których dziś działa pierwsza implementacja (blade12, stos `zkm`). Nie wprowadza żadnych
zmian na hostach; te idą osobnym PR-em w repozytorium infrastruktury. Fakty o hostach (zasoby, okna timerów, ścieżki, reguły monitoringu) pochodzą
z notatki „ztm-gtfs na blade12: strategia uruchomienia” (wersja 1, 8.12.2026) i wymagają
potwierdzenia przy uzgodnieniu.

Kolejność kroków jest celowa: serwer danych przed stroną, przełączenie serwera i silnika tras
razem, odwrót możliwy przez całą dobę przełączenia (`SPEC.md` 13.6, 15).

## 1. Co dostarcza zkm-ilawa-gtfs

| Element | Postać |
| --- | --- |
| Program | jeden obraz z `Dockerfile` w repozytorium, `USER 1000:1000`, port 8742 (konfigurowalny), polecenia `serwer`, `pobieracz`, `podazanie`, `nocne`, `budowa`, `pobierz-rozklad`, `wydania-import`, `odtworz`, `uzgadniacz`, `konfiguracja` |
| Konfiguracja | trzy pliki: `instance.json` i `brand.json` (w repozytorium 14-200.pl), profil przewoźnika `operators/zkm-ilawa/operator.json` (w obrazie); zmienne `GTFS_CONFIG` i `GTFS_ADMIN_TOKEN` — nic więcej (`SPEC.md` 12) |
| Błąd konfiguracji | proces kończy się kodem 78 z komunikatem, bez wartości domyślnych |
| Zależności w czasie działania | brak (Node 24, biblioteka standardowa); `npm ci --omit=dev` nic nie instaluje |
| Dziennik | jeden wiersz JSON na zdarzenie na stderr, bez adresów odwiedzających |

### Jak obraz trafia na hosta — wybrany wariant A

| Wariant | Za | Przeciw |
| --- | --- | --- |
| **A. Submoduł `zkm-ilawa-gtfs` w repozytorium `infrastruktura`, obraz budowany na hoście** (wzorzec z innych prywatnych usług) | wersja = commit submodułu, podbicie = PR z merge'em Marcina; brak tokenu do rejestru na hoście; obraz niezmienny, odwrót = poprzedni tag | budowa obrazu na hoście przy każdym wdrożeniu |
| **B. Obraz w GHCR budowany w CI na tag** | wdrożenie = pobranie obrazu | koszt CI, token do GHCR na hoście, zmiana workflow GitHub Actions (wymaga osobnej zgody) |

Definicja usługi w 14-200.pl bierze obraz z `ZKM_ILAWA_GTFS_IMAGE` (domyślnie `zkm-ilawa-gtfs:local`), więc
obsługuje oba warianty bez zmiany pliku.

Montowanie kodu `:ro` (jak dziś w stosie `zkm`) odpada: synchronizacja podmienia pliki pod
działającym procesem, a zadania startujące później brałyby nowy kod — mieszanie wersji.

## 2. Procesy

| Proces | Kontener (propozycja) | Polecenie | Uruchamia | Limit pamięci | Sieć wychodząca |
| --- | --- | --- | --- | --- | --- |
| serwer | `zkm-ilawa-gtfs` | `serwer` | `restart: unless-stopped` | 1 GiB | **żadna** |
| pobieracz systemu tablic | `zkm-ilawa-gtfs-pobieracz` | `pobieracz --operator zkm-ilawa` | `restart: unless-stopped`, `stop_grace_period: 30s` (domyślny SIGTERM domyka zapis) | 256 MiB | tylko adres systemu tablic z profilu |
| podążanie (tylko równoległy przebieg) | `zkm-ilawa-gtfs-podazanie` | `podazanie --operator zkm-ilawa --from <stare surowe-zywe>` | `restart: unless-stopped` | 256 MiB | **żadna** |
| zadanie nocne | `zkm-ilawa-gtfs-nocne` (profil `jobs`) | `nocne --operator zkm-ilawa` | timer 03:00 (+10 min losowo); twardy limit 20 min | 2 GiB | tylko Rozkład7xp, i to wyłącznie w kroku pobrania |
| odtwarzacz | jednorazowo | `odtworz --day … --out …` | ręcznie | 2 GiB | żadna |
| uzgadniacz | jednorazowo | `uzgadniacz` | ręcznie (człowiek) | 2 GiB | OpenStreetMap, trasownik |

- **Jeden pytający** (zasada 9): pobieracz systemu tablic jest jedynym procesem, który go odpytuje,
  także w równoległym przebiegu (pkt 6). Rejestry i odjazdy raz na dobę oraz pakowanie zamkniętych
  dób robi sam — osobny kontener z timerem byłby drugim pisarzem.
- **Blokada jednego pisarza:** plik `.blokada-epasazer` w katalogu przewoźnika w klasie A (pid,
  host, odświeżany co cykl); drugi pobieracz kończy się kodem ≠ 0. Między kontenerami blokada jest
  martwa po 60 s bez odświeżenia.
- **Budowa bez sieci:** zadanie nocne ma dwa kroki — pobranie stron (sieć) i budowa (bez sieci,
  wymuszone w programie). Infrastruktura może dodatkowo uruchamiać krok budowy w kontenerze bez sieci
  (`budowa` zamiast `nocne`, po osobnym `pobierz-rozklad`). Porażka pobrania nie blokuje budowy
  z ostatniej doby archiwum.
- **Przed 03:30:** zadanie nocne kończy się przed odświeżeniem MOTIS-a; gdy nie zdąży, MOTIS bierze
  poprzednie wydanie z tego samego serwera — wydanie zmienia się atomowo, więc nic się nie rozjeżdża.
  Budowa i import MOTIS-a nie mogą się nakładać (2 GiB + 4 GiB, host bez swapu).
- **Sygnały:** pobieracz kończy bieżący zapis i zwalnia blokadę, serwer domyka pliki doby;
  restart niczego nie traci i nie dubluje.

## 3. Katalogi i kopie zapasowe

Cztery klasy w czterech katalogach (`SPEC.md` 10.4, 13.2), w każdym podkatalog przewoźnika:

| Klasa | Ścieżka na hoście (propozycja) | Zawartość | Kopia | Montowanie |
| --- | --- | --- | --- | --- |
| A | `/var/lib/docker-data/zkm-ilawa-gtfs/surowe/zkm-ilawa/` | `surowe-zywe/`, `surowe-rozklad/{dni,tresci}`, `migawka.json`, `stan/` | **tak** | pobieracz i zadanie nocne: zapis; serwer: odczyt |
| B | `/var/lib/docker-data/zkm-ilawa-gtfs/wydania/zkm-ilawa/` | `releases.json`, `releases/*.zip` | **tak** | zadanie nocne: zapis; serwer: odczyt |
| C | `/var/lib/docker-data/zkm-ilawa-gtfs/rt/zkm-ilawa/` | archiwum RT, dziennik obserwacji | nie (`- …/rt`) | serwer: zapis |
| D | `/var/lib/docker-data/zkm-ilawa-gtfs/wyniki/zkm-ilawa/` | raporty, pliki pochodne, paczki odrzucone, historia dób, kalendarz przewoźnika, stan zadania nocnego | nie (`- …/wyniki`) | zadanie nocne: zapis; serwer: odczyt |

- Nic nie kasuje się samo (zasada 7, NF8). Przyrost z 8.12.2026: strumień ~1 MB/dobę po spakowaniu,
  strony Rozkładu7xp przechowywane treściowo (5,2 MB na 1381 treści), archiwum RT ~12 MB/dobę przed
  spakowaniem (klasa C, poza kopią). Retencja `ZKM_SUROWE_ZYWE_DNI=180` z pierwszej implementacji
  **nie jest przenoszona** — ewentualne archiwizowanie danych nieodtwarzalnych to osobna decyzja
  Marcina.
- Format archiwum surowego jest nadzbiorem formatu pierwszej implementacji (te same katalogi
  `surowe-zywe`, `surowe-rozklad/{dni,tresci}` i pola `t`, `zrodlo`, `url`/`sciezka`, `sha`, `tresc`,
  `bezZmian`). zkm-ilawa-gtfs czyta archiwum od 8.12 bez konwersji; stary czytnik czyta nowe pliki
  (warunek odwrotu). Jedyna zmiana reguły: plik doby strumienia jest samowystarczalny.
- **Zmiana nazw pól w archiwum RT (v1 → v2).** Serwer przy starcie sam przelicza doby zapisane
  w poprzednim kształcie: archiwum, dziennik obserwacji i punktualność. Trwa to kilka sekund na dwa
  tygodnie danych. Zmieniają się nazwy, nie treść; oryginały zostają w `rt/<slug>/*-v1/`.
  - Po wdrożeniu: wyczyścić w Cloudflare `/gtfs-rt/archive/*` (doby zamknięte mają `immutable`)
    i uruchomić `nocne --skip-fetch`, bo `stops.geojson` i `routes.geojson` zapisuje budowa.
  - Odwrót: starsza wersja nie czyta nowego kształtu. Przed jej uruchomieniem skopiować pliki
    z `archive-v1/`, `observations-v1/` i `punctuality-v1/` na miejsce. Doby zapisane już
    w nowym kształcie odtwarza `odtworz`.
- **Archiwum RT** nie ma w kopii, bo odtwarza je `odtworz` z klasy A (`SPEC.md` 10.3, krok 13).

## 4. Konfiguracja instancji 14-200.pl

W repozytorium 14-200.pl, `infra/zkm-ilawa-gtfs/`:

- `instance.json` — adres publiczny `https://dane.14-200.pl`, przewoźnicy `["zkm-ilawa"]`, przewoźnik
  domyślny `zkm-ilawa` (ścieżki bez prefiksu — warstwa zgodności), katalogi klas z pkt 3 (ścieżki
  w kontenerze), nakładki SIRI-Lite i NeTEx włączone, `sunset` `2027-06-30`, nasłuch `0.0.0.0:8742`;
- `brand.json` — wydawca 14-200.pl, licencja CC BY 4.0, `official: false`, wygląd portalu;
- `docker-compose.yml` — stan docelowy: serwer, pobieracz, zadanie nocne (profil `jobs`); obraz
  z pkt 1, montowania z pkt 3 (każdy proces pisze tylko do swoich klas), sieć `web`, bez `ports:`;
- `docker-compose.rownolegly.yml` — równoległy przebieg (pkt 6) przez `extends` z pliku docelowego:
  serwer, podążanie i zadanie nocne z `--skip-fetch`, **bez pobieracza**; znika w PR-ze sprzątającym;
- `GTFS_ADMIN_TOKEN` — sekret sops w pliku `/run/secrets/zkm-ilawa-gtfs/admin-token`, czytany przez
  `entrypoint` usługi (wzorzec ze stosu GoToSocial; zasada 14-200.pl: sekret nie trafia do zmiennej
  w repozytorium ani do `.env`). Bez niego `/admin/*` odpowiadają 403, co jest stanem domyślnym.

## 5. Sieć, adresy, MOTIS

- Jeden host publiczny dla wszystkich przewoźników; rozróżnia ich prefiks w serwerze
  (`/zkm-ilawa/…`), nie reguła pośrednika. Po przełączeniu reguła `Host(dane.14-200.pl)` wskazuje
  na serwer zkm-ilawa-gtfs w całości — portal `/`, `status`, `metrics` i ścieżki bez prefiksu obsługuje
  ten sam serwer (warstwa zgodności, `SPEC.md` 9.4).
- `metrics` — instancja może ograniczyć do sieci wewnętrznej (osobna reguła pośrednika).
- **MOTIS** (14-200.pl, `infra/motis/feedy.json`): rozkład `${ZKM_API}/zkm-ilawa/gtfs/static.zip`
  i trzy kanały `${ZKM_API}/zkm-ilawa/gtfs-rt/*.pb`, adresem wewnętrznym, **bez zapasowego pliku
  rozkładu** (N6). Rozkład i kanały z jednego serwera — w MOTIS-ie nie ma chwili, w której `trip_id`
  z kanału nie pasuje do rozkładu. Ścieżki z prefiksem obsługuje też dotychczasowy serwer, więc do
  przełączenia `ZKM_API` zostaje `http://zkm:8742`, a przy przełączeniu zmienia się na
  `http://zkm-ilawa-gtfs:8742`. Nazwa zmiennej zostaje: zmiana nazwy w `feedy.json` zadziałałaby od razu
  po synchronizacji, a założony wcześniej kontener `motis-pobieranie` ma w środowisku starą — import
  po cichu straciłby kanały RT do czasu ponownego założenia kontenera.

## 6. Równoległy przebieg

Cel: porównanie nowej instancji z produkcją bez drugiego pytającego (`SPEC.md` 13.1, 13.6).
Trwa kilka dni, w tym co najmniej jeden dzień roboczy, jedną sobotę i jeden dzień świąteczny.
Każda zamknięta doba jest porównywana odczyt po odczycie; o przełączeniu decyduje Marcin.

1. Archiwum wydań: `wydania-import --from <stary katalog wydań>` **przed pierwszą budową** — inaczej
   próg regresji nie ma bazy. Wpis indeksu niezgodny z plikiem (`2026-09-01-62b38ce967`) przejmujemy
   z adnotacją.
2. Nowa instancja montuje stare katalogi `surowe-zywe` i `surowe-rozklad` **tylko do odczytu**,
   w miejscu własnego archiwum (`docker-compose.rownolegly.yml`). Jej pobieracz systemu tablic nie
   działa; migawkę dla serwera składa `podazanie` z ogona bieżącej doby archiwum dotychczasowego
   pobieracza (adapter zgodności, bez sieci, pod tą samą blokadą co pobieracz). Zadanie nocne buduje
   z dotychczasowego `surowe-rozklad` (`nocne --skip-fetch`), bez drugiego pobierania stron — więc po
   starej budowie i po imporcie MOTIS-a (np. 04:15), a nie razem z nimi (2 + 2 + 4 GiB).
3. Adres porównawczy: `dane-next.14-200.pl` (publiczny, nielinkowany; dopisany do `ZAREZERWOWANE`
   w `middleware.js`). Reguła nowego serwera dla
   `dane.14-200.pl` istnieje od początku, ale z priorytetem niższym niż reguła starego (Traefik liczy
   ją z długości reguły: 22), więc dopóki stary stos działa, publiczny adres obsługuje on.
4. Definicja usługi (`infra/zkm-ilawa-gtfs/` w 14-200.pl) musi być na hoście przed równoległym przebiegiem,
   a `SPEC.md` 15 każe wdrażać zmiany strony z kroku 14 dopiero po przełączeniu serwera — jeden PR
   w 14-200.pl nie spełni obu warunków naraz. Przyjęte: PR w 14-200.pl przed równoległym
   przebiegiem. Do przełączenia PR niczego na produkcji nie zmienia — MOTIS dalej pyta
   stary serwer (ścieżki z prefiksem obsługuje), a strona pyta o `/v1/variants` i przy odpowiedzi 404
   starego serwera bierze `/v1/warianty`, więc błąd z pierwszej implementacji (strona przed serwerem,
   404) się nie powtarza.
5. Porównanie przed przełączeniem (13.6): zbiór `trip_id` nowej paczki równy zbiorowi w bieżącym
   wydaniu produkcji (347 kursów; produkcja musi mieć najpierw poprawki z 14-200.pl #60 i #61, bez
   nich różnica to dwa kursy linii 3 i podział usług w święta); kanały RT policzone z tej samej migawki przez obie instancje (odsetek
   pojazdów związanych, liczba `TripUpdate`); sprawdzenia gotowości do zgłoszenia 11 z 11; bramka
   w `metrics` przepuszcza wydanie; budowa < 20 min i < 2 GiB; serwer < 1 GiB, pobieracz < 256 MiB.
6. Kanały na bieżąco: dla każdej zamkniętej doby ten sam zbiór kursów i ten sam pojazd na kursie;
   każda różnica wyjaśniona. Znana i zamierzona: gdy dwa pojazdy zgłaszają ten sam kurs, zkm-ilawa-gtfs
   nie zgaduje i nie wiąże żadnego z nich.
7. Odbiorcy ścieżek wycofanych (`/ilsip/pass/*`, `/gtfs/compare.json` i pozostałe z 9.4) —
   sprawdzeni w dziennikach dostępu pośrednika; znaleziony odbiorca to pytanie do Marcina.

### Historia z dotychczasowej instancji

Kanały RT, dziennik obserwacji i punktualność nowej instancji zaczynają się od dnia, od którego są
surowe odpowiedzi systemu tablic: 8.12.2026. Każdą zamkniętą dobę liczy od nowa `odtworz`, rozkładem,
który wtedy obowiązywał, i po imporcie wydań. Wynik trafia do klasy C (skrypt `infra/zkm-ilawa-gtfs/historia.sh`
w 14-200.pl); paczki TIDES dorabia najbliższe zadanie nocne.

- Doba 8.12 dostaje wydanie opublikowane w nocy z 8 na 9.12, przed końcem doby obsługi. Dobę bez
  takiego wydania skrypt liczy najstarszym wydaniem, jawnie przez `--release`.
- Gotowych plików dawnej instancji nie przejmujemy: powstały innym programem i nie dałoby się ich
  sprawdzić. Zostają w starym katalogu do porównania.
- Punktualność z tych dni się zmieni, bo dawny serwer liczył każdą próbkę GPS, a zkm-ilawa-gtfs jeden
  przejazd przez słupek (`SPEC.md` 11).
- Sprzed 8.12.2026 surowych danych na serwerze nie ma i tej historii nie da się odtworzyć.
- Retencja surowego strumienia w starym stosie (180 dni) usunie dobę 8.12 dopiero w czerwcu 2027.

## 7. Przełączenie (w nocy, 23:30–02:00)

1. Zatrzymanie dotychczasowego pobieracza (domyka i pakuje dobę) i zestawu równoległego.
2. `wydania-import` jeszcze raz — dochodzą wydania, które stary stos opublikował w czasie przebiegu
   (import pomija wydania już obecne).
3. Przeniesienie `surowe-zywe` i `surowe-rozklad` w obrębie jednego systemu plików (`mv`,
   natychmiastowe) na miejsce, w którym były zamontowane; katalogi pozostałych danych starego stosu
   zostają nietknięte.
4. `docker compose up -d` z pliku docelowego: serwer i pobieracz zkm-ilawa-gtfs — przerwa w archiwum
   surowym nie dłuższa niż jeden cykl pobierania.
5. `docker compose --profile jobs down` starego stosu (razem z zadaniami z timerów; `down`, nie `stop` — zatrzymany kontener to alarm): w tej
   chwili `dane.14-200.pl` przechodzi na regułę nowego serwera.
6. **Zaraz potem** MOTIS: `motis-pobieranie` założony od nowa z `ZKM_API=http://zkm-ilawa-gtfs:8742`,
   pobranie, import, restart (bez czekania do 03:30) — serwer i silnik tras zmieniają wydanie razem.
7. Zmiana hosta: timer zadania nocnego zkm-ilawa-gtfs na 03:00, timer `zkm-budowa` wyłączony.
8. Odbiór: kryteria kroku 15 (pkt 9).

**Odwrót** — przez całą dobę przełączenia i do decyzji o sprzątaniu: `docker compose --profile jobs down` zkm-ilawa-gtfs,
`mv` katalogów z powrotem (format zgodny w obie strony), `up -d` dotychczasowego stosu (jego reguła
znów wygrywa priorytetem), `ZKM_API` w MOTIS-ie z powrotem, przeładowanie MOTIS-a, timery z powrotem.
Po przełączeniu z 14-200.pl znika dawny kod jednym PR-em (`SPEC.md` 2) — dopiero po okresie odwrotu;
ten sam PR usuwa `docker-compose.rownolegly.yml`, gałąź `/v1/warianty` w stronie i zmienia domyślne
`ZKM_API` w MOTIS-ie na `http://zkm-ilawa-gtfs:8742`.

## 8. Metryki i alarmy

Jeden cel zbierania (`/metrics` serwera); pobieracze i zadanie nocne zapisują stan w plikach,
serwer wystawia całość. Nazwy i etykiety według `SPEC.md` 13.5: prefiks `gtfs_`, etykieta
`operator`.

| Dotychczas (`zkm_*`) | zkm-ilawa-gtfs |
| --- | --- |
| `zkm_bramka_publikuj`, `zkm_bramka_bledy` | `gtfs_gate_passed`, `gtfs_gate_findings{severity}` |
| `zkm_budowa_wiek_godziny` | `gtfs_build_age_seconds` |
| `zkm_dane_wiek_sekundy` | `gtfs_snapshot_age_seconds` |
| `zkm_zrodla_surowe_wiek_sekundy` | `gtfs_raw_archive_last_write_age_seconds{source}` |
| `zkm_wiazanie_poziom{poziom}` | `gtfs_binding_vehicles{level}` |
| `zkm_wydanie_info`, `zkm_rozklad_kursy` | `gtfs_release_info{release}`, `gtfs_build_info{feed_version}` |

Alarmy z tabeli 13.5 (źródło milczy, archiwum stoi, bramka odrzuciła, budowa nie przeszła,
wiązanie przybliżone > 20%, kalendarz niezgodny, błędy przetwarzania) wchodzą w PR-ze przełączenia;
reguły grupowane po `instance` i `operator`, więc drugi przewoźnik nie wymaga nowych reguł.
Kontrola zdrowia kontenera pyta `status` (200, dopóki proces żyje); monitoring czyta pole `ready`
(wczytane wydanie i świeża migawka, 13.4).

## 9. Kryteria odbioru kroku 15

Na adresie publicznym: sprawdzenia gotowości do zgłoszenia 11 z 11; bramka w `metrics` przepuszcza
wydanie; `trip_id` w MOTIS-ie i w paczce z tego samego wydania; archiwum surowe ciągłe w dobie
przełączenia; po przełączeniu z 14-200.pl usunięty dawny kod.

## 10. Rozbieżności z notatką o strategii uruchomienia — do uzgodnienia

| Temat | Notatka | `SPEC.md` | W tym projekcie |
| --- | --- | --- | --- |
| etykieta metryk | `przewoznik` | `operator` (13.5) | `operator` |
| nazwy metryk | polskie (`…_bramka_publikuj`…) | angielskie (13.5) | według SPEC, tabela w pkt 8 |
| kontrola zdrowia | 200 dopiero z wczytaną paczką | 200 dopóki proces żyje + pole `ready` (13.4) | według SPEC; kontrola zdrowia może czytać `ready` |
| konfiguracja | zmienne środowiskowe albo jeden plik | trzy pliki + dwie zmienne (12) | według SPEC |
| katalogi | jeden katalog instancji z podkatalogami według klas | cztery katalogi klas z `instance.json` (13.2) | cztery katalogi, układ w pkt 3 |
| blokada | `flock` | jeden pisarz wymuszony (zasada 9) | plik blokady z pid i odświeżaniem (działa także między kontenerami) |
| stan (ślady GPS, poprawki) w kopii | osobny katalog `stan/` | ślady są wyprowadzane ze strumienia (klasa A), poprawki są w rejestrach w repozytorium | brak osobnej klasy |

## Otwarte pytania do Marcina

1. Czy surowe dane mają być kiedykolwiek archiwizowane na tańszy nośnik (decyzja człowieka, nie
   program — zasada 7)?
2. Miejsce na serwerze kopii zapasowych — przed przyrostem nowych archiwów.
