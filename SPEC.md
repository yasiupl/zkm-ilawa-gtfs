# zkm-ilawa-gtfs — specyfikacja

**Wersja 1.0.0 · projekt do akceptacji · 8.12.2026**

> Ten dokument kieruje implementacją. Obowiązuje od chwili, gdy Marcin go zaakceptuje
> (merge PR-a, w którym powstał), i tylko Marcin zmienia jego reguły i wersję.
> Stanu wdrożenia tu nie ma — jest w issue „Stan wdrożenia” w tym repozytorium.

**Skąd się wziął.** Podstawą jest specyfikacja *Otwarte dane komunikacji miejskiej w Iławie
— architektura* w wersji **5.0.0** (repozytorium 14-200.pl, `docs/komunikacja-architektura.md`,
commit `2320fb1`) — wersja zlecona przez Marcina jako wynik raportu rozbieżności opartego
na danych. Dołożone są do niej:

- reguły, które powstały później, w wersjach 5.1.0–7.3.1, w trakcie implementacji
  — każda oceniona osobno w Załączniku A (przyjęta, przyjęta ze zmianą albo odrzucona),
- decyzje Marcina z 8.12.2026 (próg pewności brygady, przebiegi pod uzgadniaczem,
  jednorazowy walidator MobilityData, „ostateczny test” wobec rozkładu na stronie),
- wiedza z kodu w 14-200.pl (`main` @ `e933674`) i z pomiarów z 7–8.12.2026,
- nowy podział: **zkm-ilawa-gtfs jako produkt „white-label”** i instancja z marką 14-200.pl.

Wszystko, co w tym dokumencie jest **nowe** wobec 5.0.0–7.3.1, jest tak oznaczone
w Załączniku A, żeby akceptacja była świadoma, a nie przez przeoczenie.

---

## 0. Jak zmienia się ten dokument

1. **Reguły, liczby i wersję zmienia wyłącznie Marcin.** Implementacja nie edytuje tego
   pliku — ani reguł, ani kryteriów, ani historii wersji.
2. **Pomiar sprzeczny z regułą to pytanie, nie zmiana.** Kto implementuje, zapisuje w issue
   „Stan wdrożenia” *odchylenie*: której reguły dotyczy, pomiar (liczba i polecenie, które
   ją powtarza), skutek i propozycję. Kod zostaje zgodny z regułą, a krok, którego nie da się
   odebrać, zostaje otwarty. Po decyzji Marcina zmiana wchodzi osobnym PR-em z nową wersją.
3. **Kryterium odbioru jest warunkiem.** Liczba w nawiasie to pomiar referencyjny
   z 7–8.12.2026 na danych ZKM Iława (Załącznik C), a nie stała do wpisania w kod.
4. **Odhaczenie kroku wymaga dowodu:** liczby i polecenia, które ją powtarza, bez sieci.
   Każdy raport mówi, *gdzie* zmierzono — podgląd na `canopus` czy produkcja. Zmergowane
   to nie wdrożone, a wdrożone to nie sprawdzone na adresie publicznym.
5. **Wersje:** MAJOR — zmiana reguły, która zmienia wynik (feed, identyfikatory, kontrakt);
   MINOR — nowa reguła lub element bez zmiany istniejących; PATCH — redakcja bez zmiany
   znaczenia.

**Dlaczego tak.** Po zleceniu wersji 5.0.0 dokument w jeden wieczór dostał osiem kolejnych
wersji (do 7.3.1) bez decyzji Marcina, raporty odhaczały kroki, których kryteria nie były
spełnione, a kryteria rozjechały się z regułami (korekta 7.3.1). Ta sekcja zamyka tę drogę.

## 1. Problem i cel

Mały przewoźnik miejski — pierwszym jest Zakład Komunikacji Miejskiej w Iławie — nie publikuje
rozkładu w formacie do odczytu maszynowego. Nie ma go w wyszukiwarkach połączeń ani
w aplikacjach i nie da się na nim nic zbudować. Jednocześnie dane istnieją: rozkład powstaje
w programie Rozkład7xp i jest publikowany jako strony WWW, system tablic przystankowych
pokazuje pozycje pojazdów na żywo, a raz — w grudniu 2025 — przewoźnik wygenerował nawet
poprawny plik GTFS.

**zkm-ilawa-gtfs** składa te rozproszone dane w jeden otwarty zbiór i publikuje go w standardzie,
z którego korzysta każda aplikacja transportowa. Równolegle mierzy, czego w danych przewoźnika
brakuje, i zamienia pomiary w raport — bo docelowo ma przestać być potrzebny: gdy przewoźnik
zacznie publikować własny GTFS, zostaje tylko kanał czasu rzeczywistego, dopóki i tego nie wystawi.

**Biała marka.** Program nie zna żadnych nazw własnych. Kto publikuje (*wydawca*) i czyje dane
publikuje (*przewoźnik*) — pochodzi z konfiguracji. Pierwsza instancja: wydawca **14-200.pl**,
przewoźnik **ZKM Iława**, adres **dane.14-200.pl**. Kolejny przewoźnik na tych samych systemach
(Rozkład7xp, system tablic ePasażer) to nowy profil przewoźnika, nie zmiana w kodzie.

## 2. Podział na repozytoria i pojęcia

| Pojęcie | Znaczenie | Przykład |
| --- | --- | --- |
| **przewoźnik** | czyje dane; ma `slug`, który jest jednocześnie *codespace* identyfikatorów i prefiksem adresu | `zkm-ilawa` |
| **profil przewoźnika** | opis źródeł przewoźnika + jego rejestry (pliki wejściowe budowy) | `operators/zkm-ilawa/` |
| **wydawca** | kto publikuje opracowanie: nazwa, adres, kontakt, licencja, wygląd portalu | 14-200.pl |
| **instancja** | jedno uruchomienie: wydawca + lista przewoźników + adres publiczny + katalogi danych | dane.14-200.pl |

| Repozytorium | Zawiera | Nie zawiera |
| --- | --- | --- |
| **zkm-ilawa-gtfs** (to) | pobieracze, archiwum surowe, profile przewoźników z rejestrami, uzgadniacz, budowę, bramkę jakości, archiwum wydań, serwer (rdzeń GTFS/GTFS-RT i nakładki: SIRI-Lite, NeTEx, TIDES, GeoJSON, własne API), odtwarzacz, raporty, szablon portalu danych, testy, dokumentację uruchomienia | marki konkretnego wydawcy, silnika tras, strony pasażerskiej |
| **14-200.pl** | silnik tras MOTIS (trasy.14-200.pl) z listą feedów, stronę `/komunikacja/`, **instancję zkm-ilawa-gtfs z marką 14-200.pl** (konfiguracja wydawcy, wybór przewoźników, adres dane.14-200.pl, definicja usługi), stronę opisu danych `/komunikacja/dane/` | kodu pobierania, składania i publikacji danych |
| **infrastruktura** | wdrożenie na blade'ach: wersja kodu, jednostki i timery, wolumeny, kopie zapasowe, monitoring, routing | logiki |

Granice między nimi to wyłącznie **adresy HTTP i pliki konfiguracji** — 14-200.pl nie importuje
kodu zkm-ilawa-gtfs, a zkm-ilawa-gtfs nie wie, że istnieje MOTIS ani strona `/komunikacja/`.

**Profile przewoźników leżą w zkm-ilawa-gtfs**, a nie w instancji: rejestry opisują dane przewoźnika,
nie wydawcy, i każdy wydawca publikujący tego przewoźnika potrzebuje tych samych. Dodatkowo
zmiana rejestru w 14-200.pl uruchamiałaby budowę strony na Vercelu. *(Do potwierdzenia przy
akceptacji — Załącznik A, poz. N4.)*

Po przełączeniu produkcji na zkm-ilawa-gtfs z 14-200.pl znikają jednym PR-em: `automatyzacje/zkm/`,
`infra/zkm/`, `infra/zkm-metryki/`, testy `tests/zkm-*`, `.github/workflows/zkm.yml`
i pliki danych komunikacji w `src/komunikacja/dane/` poza tymi, których używa wyłącznie strona.

**Poza zakresem 1.0.0:** linie powiatowe (dziś statyczny plik z PDF-ów w BIP starostwa,
budowany poza repozytorium) — kandydat na drugi profil przewoźnika ze źródłem „rejestr ręczny”;
raport „stan na dzień” (#47 w 14-200.pl) — analiza po stronie strony, nie danych.

## 3. Zasady

Zasady 1–8 są z 5.0.0 bez zmian w treści. 9–13 doszły później albo są nowe — pochodzenie
w Załączniku A.

1. **Jedno minimalne źródło prawdy w standardzie.** Rdzeniem jest para **GTFS Schedule +
   GTFS Realtime**. Wszystko, co publikujemy, ma dać się z niej wyprowadzić. Czego nie da się
   wyprowadzić, tego brakuje w rdzeniu — i tam trzeba je dołożyć, zamiast budować obok kolejny
   interfejs.
2. **Rejestry są plikami wejściowymi.** Przystanki, linie i warianty nie przesuwają się same,
   więc nie są wynikiem obliczeń przy każdej budowie, tylko wersjonowanymi plikami, które ktoś
   świadomie zmienia. Rejestr trzyma **fakty z pochodzeniem, nie wartości wyliczone** — licznik
   kursów zapisany w rejestrze wariantów dał fałszywy wniosek, że wariant `3_4_0` nie ma kursów
   (ma 20, w tym 11 w dni robocze).
3. **Uzgadnianie jest osobnym krokiem.** Porównywanie źródeł nie należy do ścieżki budowy
   — zaśmieca ją i uzależnia od cudzych usług. Jest narzędziem uruchamianym na żądanie, które
   **proponuje** zmiany w rejestrach i wypisuje raport.
4. **Nie zgadujemy.** Gdy źródła są sprzeczne, dane zostają bez zmian, a rozbieżność trafia
   do raportu.
5. **Dane surowe są niezmienne i zachowywane.** Każda odpowiedź źródła ląduje w archiwum, zanim
   cokolwiek z nią zrobimy. Każdą poprawkę algorytmu da się zastosować wstecz.
6. **Dane bieżące nie przepisują rozkładu.** Obserwacje ruchu produkują dowody; awans dowodu
   do rozkładu jest osobną, jawną decyzją. Ślady GPS **nigdy** nie wyznaczają godzin, ciągu
   słupków ani pozycji słupka w feedzie — służą do kontroli, do przebiegów tras i do dziennika
   obserwacji kursów.
7. **Nic nie kasuje się samo.** Żaden element systemu nie usuwa danych automatycznie — ani
   surowych odpowiedzi, ani śladów, ani archiwum punktualności, ani wydań. Decyzje o archiwizacji
   i przenoszeniu na tańszy nośnik podejmuje człowiek, osobno.
8. **Każde wejście ma wersję.** Nie tylko dane przewoźnika — także mapa. Wynik, który zależy
   od cudzego zbioru zmieniającego się w czasie, niesie przy sobie informację, z której jego
   wersji powstał.
9. **Jeden pisarz, jeden pytający.** Każde archiwum ma dokładnie jeden proces, który do niego
   pisze, a każde źródło zewnętrzne — dokładnie jeden proces, który je odpytuje. Łączne obciążenie
   źródła jest wielkością projektową, nie skutkiem ubocznym liczby uruchomionych procesów.
10. **Złożenie to nie publikacja.** Między złożeniem paczki a jej wydaniem stoi bramka jakości;
    paczka, która jej nie przejdzie, nie zastępuje poprzedniego wydania, a odrzucenie widać
    w metrykach.
11. **Wynik sprawdzamy z zewnątrz.** Odbiór rozkładu to porównanie opublikowanej paczki z tym,
    co przewoźnik pokazuje pasażerom (rozkłady przystankowe na jego stronie), odjazd po odjeździe,
    w obie strony. Raport pokrycia budowy mierzy własną robotę i nie jest dowodem.
12. **Słupek jest jednostką.** Nic nie scalamy: każdy słupek ma własny identyfikator, własną
    pozycję i własne odjazdy — w feedzie, w API i w nakładkach. Numeracja słupków przewoźnika
    istnieje po to, żeby rozróżnić strony ulicy.
13. **Biała marka.** W kodzie nie ma nazw wydawcy ani przewoźnika; wszystko, co specyficzne,
    pochodzi z profilu przewoźnika i konfiguracji wydawcy. Pilnuje tego test.

## 4. Źródła

| Źródło | Co z niego bierzemy | Czego w nim nie ma |
| --- | --- | --- |
| **Rozkład7xp** (strony `rozklad.com`, klient przewoźnika z profilu — dla Iławy `ILAWA_ZKM`) | godziny odjazdów, typy dni, oznaczenia kursów (litery przy minutach i legenda), wzorce tras z `KierAB` — jako kontrola | numerów kursów, brygad, ciągów słupków zgodnych z wariantami, przystanków krańcowych w rozkładach przystankowych, poprawnych współrzędnych części słupków |
| **System tablic przystankowych** (ePasażer/ILSIP, adres z profilu) | rejestr słupków, linie, warianty z uporządkowanym ciągiem słupków i kierunkiem, typy dni; strumień pojazdów co ~8 s z wariantem, godziną startu, brygadą i numerem zadania; numery kursów z odjazdów | rozkładu — odjazdy obejmują 3,7% doby |
| **Oficjalny GTFS przewoźnika** (jednorazowy, 5.12.2025) | zasiew rejestru przystanków | aktualności (linia 5 powstała później), `shapes.txt`, `feed_info.txt`, kolorów, kanału RT |
| **OpenStreetMap** (+ trasownik) | sieć ulic do przebiegów, kontrola pozycji słupków **po numerze** | kompletu słupków — dziewięciu w ogóle nie ma |
| **Obserwacje ruchu** (nasze, z archiwum strumienia) | dziennik obserwacji kursów (który kurs wyjechał, czym, z jaką brygadą i numerem zadania), ślady do przebiegów i do kontroli pozycji | kursów, które akurat nie jechały |

Wszystkie trzy systemy przewoźnika dzielą jeden rejestr słupków — **nie są niezależnymi
pomiarami**, więc głosowanie między nimi byłoby złudzeniem. Niezależne są tylko ślady GPS.

### 4.1. Co wiemy o jakości źródeł (pomiary z 7–8.12.2026, ZKM Iława)

| Pomiar | Wynik |
| --- | --- |
| odjazdy znane systemowi tablic, obecne w rozkładzie z Rozkładu7xp | **100%** (2055 z 2055, co do minuty) |
| odjazdy w API systemu tablic wobec rozkładu doby, przy odpytaniu wszystkich 102 słupków | **201 z 5433 = 3,7%** — po jednym przykładowym kursie na wariant i słupek |
| wzorce tras w Rozkładzie7xp wobec wariantów przewoźnika | **12 na 27** |
| zgodność pozycji słupków: oficjalny GTFS ↔ system tablic | mediana **0 m** na 101 słupkach |
| zgodność pozycji słupków: oficjalny GTFS ↔ Rozkład7xp | mediana 0 m na 88, **3 różnice powyżej 100 m** |
| numery kursów z obserwacji ruchu obecne w oficjalnym GTFS sprzed roku | **177 z 202** |
| zgodność numeru zadania pojazdu z numerem kursu | **55 z 56**, przy zgodnym wariancie i czasie startu |
| najbliższe podejście pojazdu do pozycji słupka z rejestru (1434 przejazdy) | mediana **3 m**, 91 słupków z pomiarem, 1 podejrzany przy jednym przejeździe |
| doba 8.12 w strumieniu (36 182 odczyty): różne kursy / z brygadą i numerem zadania | **149 / 149** |
| kursy obserwowane, które trafiają w klucz z rejestru (typ dnia `R`) | **146 z 202** (72%) |
| kurs z więcej niż jedną brygadą w ciągu doby | **0** |

Wnioski, z których wynika podział pracy między źródłami: **godziny z Rozkładu7xp**;
**tożsamość, ciąg słupków i ruch z systemu tablic**; **brygada i numer kursu z obserwacji
ruchu** (strumień niesie je dla każdego jadącego kursu), a odjazdy z API tylko je uzupełniają.

### 4.2. Adaptery źródeł

Adapter to para: **pobieracz** (co i jak pobrać) + **parser** (jak czytać zapisaną odpowiedź).
Adres, identyfikator klienta, typy dni i formaty identyfikatorów pochodzą z profilu przewoźnika;
w kodzie adaptera nie ma wartości przewoźnika — także jako wartości domyślnych.

**Rozkład7xp** (dla ZKM Iława: `https://rozklad.com/maps/…?IDKlienta=ILAWA_ZKM`):

| Strona | Co zawiera | Do czego |
| --- | --- | --- |
| `data2json.php?co=stopsLatLng` | słupki z nazwą, współrzędnymi i wykazem linii (zapis dowolny: „2”, „5.,7”, „2 3”) | wykaz par słupek–linia; współrzędne **tylko** do kontroli (rodzina `050` jest w niej przestawiona) |
| `data2json.php?co=linie` | wzorce tras (12 dla ZKM Iława) z `KierAB` i kierunkiem, słupek po słupku | kontrola kierunku i ciągów; nie źródło ciągu słupków |
| `rozQR.php?nrStop&LpDay&Time` | najbliższe odjazdy ze słupka (6 na stronę) z rozwijanym przebiegiem kursu: godzina przy każdym przystanku, **sama nazwa, bez numeru słupka** | godziny kursu przystanek po przystanku |
| `r7xp.php?cmd=rozID&ID&IDLinii` | rozkład jednej linii na słupku dla wszystkich typów dni, z oznaczeniami literowymi przy minutach i **legendą** | odjazdy słupka — podstawa kontroli zewnętrznej; godziny przyjazdu na kraniec |

Reguły parsera, każda z testem na zapisanej stronie:

- **Elementy wycinamy z liczeniem zagnieżdżeń**, nigdy wyrażeniem do pierwszego znacznika
  zamykającego — komórka minut ma w środku własne `<span>` na minutach z oznaczeniem, a cięcie
  na pierwszym `</span>` gubiło co trzeci odjazd.
- **Oznaczenia przy minutach** to pojedyncze litery (`05s`, `20k`, `45ks` = `k` + `s`);
  znaczenie każdej litery jest **inne na każdej linii** i pochodzi z legendy strony
  („s- kursuje w dni nauki szkolnej”, „k- do Księżnej Dobrawy”). Znaczenie liter rozpoznaje
  profil przewoźnika (wzorce tekstu legendy → usługa szkolna, cel skrócony, przez ulicę…);
  litera bez rozpoznanego znaczenia to wpis w raporcie, nie cicha utrata.
- **Encje HTML** dekodujemy; nazwa urwana w środku encji (`041-02`: „…(obok kościo&#x01”) to
  znany defekt źródła — nazwa pochodzi z rejestru przystanków, nie ze strony.
- **Typy dni** rozpoznajemy po etykietach z profilu (dla ZKM: Roboczy, Sobota, Niedziela
  → `R`, `S`, `N`); etykieta nieznana to błąd w raporcie, nie pominięcie.
- **Kurs przez północ** ma godziny ≥ 24:00 w dobie obsługi; parser ich nie ucina.
- Strona krańca ma godziny przyjazdu, pusty „Kierunek” i bywa uszkodzona; części krańców
  nie ma wcale (`023-00`) — brak strony to wpis w raporcie, nie przerwanie budowy.

**System tablic przystankowych** (dla ZKM Iława: `https://ilawa.epasazer.pl:8446/ilsip/pass`,
przewoźnik `1`, bez logowania):

| Ścieżka | Co zawiera | Do czego |
| --- | --- | --- |
| `stop_points/{c}`, `stop_points/{c}/by_variant/{wariant}` | słupki (id pięciocyfrowe `00501` ↔ `005-01`), nazwy, pozycje, linie | zasiew i kontrola rejestru przystanków; ciągi słupków wariantów |
| `lines/{c}`, `variants/{c}/line_id/{linia}` | linie, warianty `linia_wariant_kierunek` (`3_5_0`) z celem („Długa 04”); flagi `main`/`longest` wyzerowane | rejestr linii i wariantów |
| `day_types/{c}` | typy dni (`R`, `S`, `N`) | kontrola kalendarza |
| `departures/date/{c}/{słupek}/{RRRRMMDD}` | próbka odjazdów doby z numerem kursu przewoźnika (3,7% doby) i typem dnia | numery kursów, kontrola godzin; typ dnia przewoźnika na kolejne doby (8.3) |
| `moving_vehicles/{c}` | pojazdy: pozycja, wariant, planowy start kursu, brygada, numer zadania, odchyłka w sekundach, następny słupek, czas odczytu (lokalny, bez strefy) | strumień: RT, dziennik obserwacji, ślady |
| `msgs/{c}` | komunikaty przewoźnika (kształt nieustalony) | `alerts.pb` |

Właściwości źródła, które adapter musi obsłużyć: pusta wartość to napis „ - ”; numery boczne
„015” i „15” to ten sam pojazd; odjazd zrealizowany („<<<”) ma w polu czasu rzeczywistego czas
bieżący (stąd dawne fałszywe „13 h opóźnienia”), a odchyłka powyżej 2 h jest odrzucana;
nazwy słupków mają literę „O” zamiast zera w numerze („O2”); w strumieniu pole `direction`
to cel kursu, nie kierunek ruchu, a `speed` ma nieustaloną jednostkę (wartości 0–0,03,
w połowie odczytów 0) — żadnego z nich nie publikujemy jako azymutu ani prędkości.

**Pobieracze — wspólne reguły:**

- jeden proces na źródło; zapytania sekwencyjne z odstępem z profilu (Rozkład7xp ≥ 300 ms,
  system tablic: strumień co 8 s), z limitem czasu i **ponowieniami z odstępem** — jeden
  błąd sieci nie przerywa pobierania;
- system tablic ma **jednego** pytającego: pobieracz ciągły, który oprócz strumienia pojazdów
  (co 8 s) pobiera komunikaty (co 60 s), a raz na dobę rejestry i odjazdy (N20);
  Rozkład7xp — pobieracz w zadaniu nocnym;
- nieudane pobranie jest nieudanym pobraniem: pobieracz **nigdy nie podstawia** zapamiętanej
  odpowiedzi w miejsce błędu (w pierwszej implementacji stara odpowiedź udawała świeżą, więc
  przy awarii źródła w kanałach jeździły pojazdy-widma, a alarm milczał);
- **każda odpowiedź trafia do archiwum, także nieudana** (status, nagłówki, pierwsze bajty
  treści) — z tego wynika potem raport, czego brakowało;
- archiwizujemy **wszystkie** ścieżki, których używamy — w pierwszej implementacji odjazdy,
  warianty i rejestry systemu tablic omijały archiwum, więc kalendarza i aktualizacji kursów
  nie dało się przeliczyć wstecz;
- rekord archiwum niesie źródło, przewoźnika, pełny adres, czas odczytu i skrót treści —
  plik doby jest samowystarczalny (bez odwołań do treści z poprzedniej doby);
- pobieracz rozkładu ma pełną listę stron do pobrania wyliczoną z wykazu słupków, wzorców
  **i rejestru wariantów** (krańce są tylko w nim), a nie z tego, czego akurat szukał algorytm
  składania — inaczej budowa z archiwum nie ma stron, o które nie pytano;
- adres zwrotny w nagłówku `User-Agent` pochodzi z konfiguracji wydawcy.

**OpenStreetMap i trasownik** są wejściem uzgadniacza, nie budowy: wycinek OSM (z datą i skrótem)
do kontroli słupków po tagu `ref` i trasownik do dorównania śladów GPS i do odcinków bez śladów.
Budowa nie odpytuje Overpassa ani trasownika — w pierwszej implementacji nocna budowa wołała
publiczny serwer demonstracyjny OSRM.

### 4.3. Znane błędy w danych źródłowych

Lista dla ZKM Iława jest w Załączniku D i w profilu przewoźnika. Każdy z tych błędów jest
**obsłużony regułą**, nie wyjątkiem w kodzie: zła pozycja → rozstrzyga kolejność źródeł
i próg 100 m (sekcja 7), powtórzony słupek → postój wyrównawczy, sprzeczny kierunek → kierunek
z identyfikatora wariantu, nazwa wspólna dla wielu słupków → zostaje, idzie do raportu.

## 5. Elementy systemu

```mermaid
flowchart TB
  subgraph ZR["Źródła przewoźnika"]
    S1["Rozkład7xp<br/>strony rozkładowe"]
    S2["system tablic<br/>rejestry i odjazdy"]
    S3["system tablic<br/>strumień pojazdów ~8 s"]
    S4["OpenStreetMap<br/>wycinek + trasownik"]
  end

  subgraph ZG["zkm-ilawa-gtfs"]
    P1["pobieracz Rozkładu7xp<br/>zadanie nocne"]
    P2["pobieracz systemu tablic<br/>ciągły, jedyny pytający:<br/>pojazdy ~8 s, komunikaty 60 s,<br/>rejestry i odjazdy raz na dobę"]
    AR["archiwum surowe<br/>niezmienne, nigdy publikowane"]
    RE["rejestry w profilu przewoźnika<br/>przystanki, warianty, przebiegi,<br/>kalendarz, kursy, poprawki"]
    UZ["uzgadniacz<br/>proponuje zmiany rejestrów"]
    BU["budowa<br/>bez sieci, deterministyczna"]
    BR["bramka jakości<br/>walidator, regresja, kontrola zewnętrzna"]
    WY["archiwum wydań"]
    SE["serwer<br/>rdzeń + nakładki + RT"]
    OP["dziennik obserwacji kursów<br/>archiwum RT — odtwarzalne"]
    OD["odtwarzacz historii"]
  end

  subgraph KO["Odbiorcy"]
    M["MOTIS → strona /komunikacja/<br/>(14-200.pl)"]
    K["katalogi feedów, aplikacje"]
    PR["przewoźnik — raport niezgodności"]
    OSM["OpenStreetMap — wskazówki do sprawdzenia"]
  end

  S1 --> P1 --> AR
  S2 & S3 --> P2 --> AR
  S4 --> UZ
  AR --> BU
  RE --> BU
  BU --> BR -->|przeszła| WY --> SE
  BR -->|odrzucona| WY
  AR --> SE
  SE --> OP
  AR --> UZ
  OP --> UZ
  UZ -->|propozycja, przez commit| RE
  AR --> OD --> OP
  SE --> M & K
  UZ --> PR & OSM
```

| Element | Odpowiada za | Czego nie robi |
| --- | --- | --- |
| **Pobieracze** (po jednym na źródło) | odpytanie źródła z odstępem i zapis surowej odpowiedzi — także nieudanej — do archiwum | nie interpretują danych, nie dotykają rejestrów ani stanu serwera |
| **Archiwum surowe** | niezmienne przechowanie każdej odpowiedzi | nie jest publikowane — to cudze dane |
| **Rejestry** | przystanki, linie i warianty z przebiegami, kalendarz, kursy, poprawki — pliki w profilu przewoźnika | nie zmieniają się same; nie przechowują wartości wyliczonych |
| **Uzgadniacz** | porównanie źródeł, propozycje zmian w rejestrach z podstawą i pewnością, raport niezgodności | nie zapisuje nic bez wyraźnego polecenia |
| **Budowa** | złożenie paczki GTFS i plików pochodnych (NeTEx, GeoJSON) z archiwum i rejestrów | nie wychodzi do sieci, nie uzgadnia, nie zgaduje, nie publikuje |
| **Bramka jakości** | decyzja: wydanie albo odrzucenie, z powodem | nie poprawia paczki |
| **Archiwum wydań** | zapis tego, co odbiorca naprawdę pobierał; baza progu regresji | nie jest wynikiem budowy — nie wolno go skasować razem z nim |
| **Serwer** | publikacja rdzenia i nakładek, kanał czasu rzeczywistego z migawki pobieracza, wiązanie pojazdów z kursami, zapis archiwum RT i dziennika obserwacji | nie odpytuje źródeł, nie jest właścicielem żadnego rejestru |
| **Odtwarzacz historii** | przeliczenie dowolnego dnia z archiwum surowego, dzisiejszym algorytmem, bez sieci | nie zmienia rejestrów ani bieżących wyników |

### Dwa tempa

| | Rozkład | Ruch na żywo |
| --- | --- | --- |
| Źródło | Rozkład7xp (+ rejestry systemu tablic) | strumień systemu tablic |
| Jak często | raz na dobę, w nocy | co ~8 sekund |
| Produkt | GTFS Schedule i pliki pochodne | GTFS Realtime, archiwum RT, dziennik obserwacji, punktualność |
| Gdy padnie | działa ostatnie wydanie | znikają opóźnienia, rozkład zostaje |

**Strumień ma jednego pytającego i jednego pisarza.** Pobieracz systemu tablic jest jedynym
procesem, który odpytuje ten system, i jedynym, który dopisuje do archiwum strumienia. Ostatnią migawkę zapisuje dodatkowo atomowo (plik tymczasowy + zmiana nazwy),
a serwer czyta ją z dysku — sam źródła nie odpytuje. Dwa powody, oba zmierzone w pierwszej
implementacji: dopisanie wiersza dłuższego niż 4 KiB (a taki jest odczyt pozycji wszystkich
pojazdów) nie jest atomowe, więc dwóch pisarzy przeplata wiersze, a odczyt pomija zepsute
wiersze bez słowa; a dwa procesy pytające co 8 s podwajały ruch do systemu gminnego.

## 6. Tożsamość

To jest sedno systemu: bez wspólnych, trwałych identyfikatorów danych bieżących nie da się
zestawić z rozkładem inaczej niż przez zgadywanie.

### 6.1. Identyfikatory kursu

| Pole | Wartość | Źródło |
| --- | --- | --- |
| `trip_id` | **nasz klucz kursu**, np. `Z1-R-3-03-1-2215` | wyliczany z cech kursu; istnieje dla **każdego** kursu |
| `operator_trip_id` | numer kursu przewoźnika, np. `2075`, albo puste | dziennik obserwacji (numer zadania pojazdu) i odjazdy z systemu tablic, przez migawkę rejestru kursów |
| `direction_id` | `0` / `1` | ostatnia cyfra identyfikatora wariantu; `KierAB` z Rozkładu7xp tylko jako kontrola |
| `block_id` | brygada, np. `B31AR/01/2` | dziennik obserwacji, przez migawkę rejestru kursów; standardowe pole GTFS, tak jak w oficjalnym feedzie przewoźnika |

`operator_trip_id` to kolumna rozszerzająca `trips.txt` (odbiorcy ją pomijają). W 5.0.0 nazywała
się `zkm_course_id` — nazwa zmieniona, bo produkt nie zna nazw przewoźników.

### 6.2. Dlaczego nasz klucz jest główny, a numer przewoźnika obok

Numer przewoźnika to arbitralna liczba: nic z niej nie wynika i nie zawsze go znamy. Nasz klucz
niesie komplet cech kursu i **da się go policzyć dla 100% kursów**, także tych, których numeru
jeszcze nie poznaliśmy. Jest też odporny na zmianę źródła: gdy przewoźnik zacznie publikować
własny GTFS, ten sam klucz wyliczymy z jego feedu, więc identyfikatory w naszym feedzie
**nie zmienią się ani wtedy, ani nigdy potem**.

Numer przewoźnika jest **zawsze widoczny**, gdy go znamy: to on łączy nasz feed z dokumentami
i systemami przewoźnika i on przeżywa zmiany rozkładu (177 z 202 numerów przetrwało rok).

**Zakazane:** identyfikatory zależne od kolejności sortowania (np. `T0040`). Numer nadawany
„po kolei” przenumerowuje się przy każdej zmianie rozkładu i po cichu rozrywa wiązanie danych
bieżących ze statycznym feedem u odbiorcy, który ma starsze wydanie.

### 6.3. Klucz kursu

Czytelny, odwracalny zapis pięciu pól oddzielonych myślnikami, z wersją schematu w przedrostku:

```
Z1-R-3-03-1-2215
│  │ │ │  │ └── minuta startu w dobie obsługi, HHMM (kurs po północy: 2430)
│  │ │ │  └───── kierunek: 0 albo 1
│  │ │ └──────── numer wariantu w linii, dwie cyfry
│  │ └────────── linia, tak jak nazywa ją przewoźnik (bez myślnika)
│  └──────────── typ dnia przewoźnika (dla ZKM Iława: R, S, N)
└─────────────── wersja schematu klucza
```

Własności, które są częścią kontraktu:

- **odwracalność bez tabeli** — z klucza odczytuje się wprost typ dnia, linię, wariant,
  kierunek i start,
- **brak kolizji** — każdy kurs ma inny klucz (345 kursów, 345 kluczy),
- **stabilność** — zależy wyłącznie od cech kursu; dołożenie innego kursu go nie zmienia,
- **wersja schematu w przedrostku** — zmiana układu pól jest widoczna gołym okiem i jest
  ogłaszana w `feed_version`,
- **zgodność wstecz z 14-200.pl** — schemat `Z1` jest tym samym schematem, który publikuje
  dotychczasowa implementacja; przejście na zkm-ilawa-gtfs nie zmienia ani jednego `trip_id`.

Upakowanie binarne w base32 (`Z-K3F7Q2`) zostało **odrzucone** w 4.3.0: w paczce ważącej ~70 kB
nie oszczędza niczego mierzalnego, a kosztuje czytelność i dokłada do kontraktu specyfikację
układu bitów. Postać tekstowa nie ma sufitów: linia nie musi być liczbą (`1A`, `C1`, `N1`),
a typów dnia może być dowolnie wiele.

### 6.4. Klucz spina GTFS z GTFS Realtime

Wszystkie składniki są dostępne po obu stronach i liczone **niezależnie**:

| Składnik | W rozkładzie | W danych bieżących |
| --- | --- | --- |
| typ dnia | typ dnia przewoźnika zapisany przy kursie | typ dnia z systemu tablic |
| linia | linia kursu | linia pojazdu |
| wariant i kierunek | wariant z rejestru | identyfikator wariantu pojazdu |
| minuta startu | pierwszy odjazd kursu | planowa godzina rozpoczęcia kursu podawana przez pojazd |

**Typ dnia w kluczu to typ dnia przewoźnika, nie nasza usługa GTFS.** W GTFS rozbijamy dzień
roboczy na dwie usługi — zwykłą i szkolną — bo część kursów jeździ tylko w dni nauki szkolnej.
System tablic tego podziału nie zna. Gdyby klucz niósł naszą usługę, strona danych bieżących nie
umiałaby go policzyć. Sprawdzone, że to wystarcza: po zwinięciu do typów przewoźnika 345 kursów
nadal daje 345 różnych kluczy.

Warunki, bez których to nie działa, i dlatego są częścią kontraktu:

- **godzina startu jest planowa**, nie rzeczywista (sprawdzone: `22:15:00` z pojazdu zgadza się
  co do sekundy z rozkładem) — inaczej minuta opóźnienia zmieniałaby klucz,
- **doba obsługi zaczyna się o 03:00 czasu lokalnego** (wartość z profilu przewoźnika) — kurs
  opóźniony za północ należy do doby, w której wyruszył,
- **zakładamy brak kursów bisowych** (dwa pojazdy na tej samej linii, wariancie, kierunku
  i minucie startu). Gdyby się pojawiły, budowa zgłasza kolizję kluczy i bramka odrzuca paczkę.

**Zakres wariantów 32–63 jest bezpiecznikiem.** Kurs, którego rejestr wariantów przewoźnika nie
zna, dostaje numer z tego zakresu, status „wariant nieustalony” i wpis w raporcie; dane bieżące
wiążą się z nim wyłącznie przez numer zadania (poziom 1), bo pojazd raportuje numerację
przewoźnika (1–31). Dziś zakres jest pusty i to jest stan pożądany — każdy wpis w nim jest
sygnałem do sprawdzenia, nie trybem pracy.

### 6.5. Tożsamość poza naszym feedem

Globalnego standardu numerowania kursów nie ma; najbliżej jest schemat *codespace* z NeTEx
i Transmodelu (`[codespace]:[typ obiektu]:[identyfikacja]`). Stąd dwie postaci klucza:

| Postać | Zapis | Gdzie obowiązuje |
| --- | --- | --- |
| lokalna | `Z1-R-3-03-1-2215` | wewnątrz feedu, jako `trip_id` |
| kwalifikowana | `zkm-ilawa:Z1-R-3-03-1-2215` | poza feedem: rejestr kursów, dziennik obserwacji, archiwum RT, raporty, własne API |
| obiekt NeTEx i SIRI | `zkm-ilawa:ServiceJourney:Z1-R-3-03-1-2215` | NeTEx i SIRI-Lite — konwencja `[codespace]:[typ obiektu]:[identyfikator]`; tak samo linie (`Line`), słupki (`ScheduledStopPoint`) i pozostałe obiekty, zawsze z identyfikatorem z GTFS |

*Codespace* to `slug` przewoźnika — ten sam identyfikator w adresie usługi, w konfiguracji
silnika tras i w kluczach kwalifikowanych.

**Kurs a jego wykonanie.** Klucz wskazuje kurs w rozkładzie. Konkretne wykonanie wskazuje para
**klucz + data obsługi** — tak jak w GTFS-RT (`trip_id` + `start_date` + `start_time`). Tą parą
są kluczowane archiwum RT, dziennik obserwacji, punktualność i TIDES.

### 6.6. Zmiana rozkładu a ciągłość klucza

Przesunięcie startu kursu o minutę tworzy **nowy klucz**. W rejestrze kursów:

- stary klucz dostaje status **`zastąpiony`**, z datą i wskazaniem następcy,
- nowy klucz jest **`aktywny`** i to on odpowiada numerowi kursu przewoźnika,
- przejście `numer przewoźnika → klucz` zawsze zwraca klucz aktywny; stare wpisy zostają
  po to, żeby dało się czytać dane historyczne.

### 6.7. Wiązanie pojazdu z kursem

W tej kolejności, z zapisem, który poziom zadziałał — poziom jest publikowany (metryka, archiwum RT,
rozszerzenie SIRI):

1. numer zadania pojazdu → numer kursu w rejestrze kursów → klucz,
2. typ dnia, linia, wariant, kierunek i planowy start pojazdu → klucz policzony tą samą funkcją,
3. dopasowanie przybliżone po linii, kierunku i godzinie.

Poziom 3 to sygnał problemu, nie tryb pracy (alarm, gdy przekracza 20% pojazdów przez 15 min).

Szczegóły, które są częścią kontraktu — w pierwszej implementacji każdy z nich był źródłem
błędu (N19):

- **Doba obsługi i start w jej czasie.** Planową godzinę startu podaną przez pojazd zamieniamy
  na czas doby obsługi tak, jak liczy go GTFS (od „południa minus 12 h”), więc start przed
  początkiem doby z profilu (03:00) należy do doby poprzedniej: `00:30` → `24:30`, w kluczu
  `2430`. Dobę wybieramy z dwóch kandydatów — doby kalendarzowej odczytu i poprzedniej — tę,
  w której planowy start leży bliżej chwili odczytu. Pierwsza implementacja brała „wczoraj”
  progiem 04:00/20:00 i gubiła kursy po północy na poziomach 2 i 3.
- **Typ dnia** po stronie danych bieżących pochodzi z kalendarza przewoźnika (8.3). Dla doby,
  której w nim nie ma, bierzemy typ dnia z bieżącego wydania. Rozbieżność obu dla doby bieżącej
  to metryka i alarm — zrywa poziom 2 dla wszystkich kursów tej doby.
- **Każdy poziom wymaga kursu z usługą aktywną w dobie obsługi w bieżącym wydaniu.** Ponadto:
  1. *numer zadania* i typ dnia wskazują klucz **aktywny** w migawce kursów — tylko gdy
     wskazują dokładnie jeden, a jego linia zgadza się z linią pojazdu (pierwsza implementacja
     nie sprawdzała ani usługi, ani linii, a przy powtórzonym numerze brała ostatni kurs);
  2. *klucz* liczymy funkcją z 6.3 z danych pojazdu; wariant i kierunek pochodzą
     z identyfikatora wariantu w formacie z profilu; klucz musi istnieć w wydaniu;
  3. *dopasowanie przybliżone* jest wyłącznie jednoznaczne: kursy tej samej linii i kierunku,
     ze startem różnym o najwyżej 150 s, na których leży następny słupek pojazdu. Jeden
     kandydat — wiązanie; zero albo kilku — brak wiązania. Żadnej punktacji ani rozstrzygania
     remisów.
- **Brak wiązania jest stanem jawnym.** Pojazd zostaje w `vehicle-positions` z opisem kursu
  ograniczonym do linii i kierunku (gdy linia jest w wydaniu), bez `trip-updates`. Nie dostaje
  identyfikatorów spoza feedu ani `schedule_relationship=UNSCHEDULED`, który w GTFS-RT oznacza
  kursy o zadanej częstotliwości, a nie kursy nieznane.
- **Jedno wykonanie — jeden pojazd.** Gdy dwa pojazdy wiążą się z tym samym wykonaniem
  (klucz + data obsługi), kurs zostaje przy pojeździe z nowszym odczytem, drugi zostaje bez
  wiązania, a konflikt liczy metryka.
- **Pojazd w służbie** ma linię, wariant i numer zadania; pozostałe nie trafiają do kanałów.

## 7. Składanie rozkładu

### 7.1. Rozstrzyganie konfliktów

| Element | Kolejność źródeł | Kontrola | Przy rozbieżności |
| --- | --- | --- | --- |
| **godziny odjazdów** | Rozkład7xp | system tablic (to, co zna) | Rozkład7xp wygrywa, różnica do raportu |
| **ciąg słupków kursu, numery słupków** | **rejestr wariantów (system tablic)** | Rozkład7xp i oficjalny feed | rejestr wygrywa; kurs, którego rejestr nie zna, idzie do zakresu 32–63 i do raportu |
| **pozycja słupka** | oficjalny GTFS (w ramach jednego wydania; nowsze wygrywa ze starszym) → system tablic → Rozkład7xp | OpenStreetMap po numerze słupka; ślady GPS | powyżej 100 m: **pozycja dotychczas publikowana zostaje**, wpis `sporny`, raport |
| **numer kursu, brygada** | dziennik obserwacji (strumień) | odjazdy systemu tablic, oficjalny GTFS | do migawki tylko po progu pewności (8.4); sprzeczność → `tylko-człowiek` |
| **kierunek** | identyfikator wariantu | `KierAB` z Rozkładu7xp | wariant wygrywa (tę samą wartość raportuje pojazd), różnica do raportu |
| **przebieg trasy** | rejestr przebiegów (ślady GPS od 5 przejazdów, dorównane do ulic) | trasowanie po ulicach OSM | brak śladów = trasowanie; zmiana tylko przez uzgadniacz |

**Poprawka** to sytuacja, w której wiemy, jak jest naprawdę — nanosimy ją na feed, z powodem,
źródłem i datą. **Niezgodność** to sytuacja, w której źródła są sprzeczne i nie wiemy, które ma
rację — danych nie ruszamy, wpis idzie do raportu.

### 7.2. Reguły składania kursu

Zmierzone w pierwszej implementacji, każda z przyczyną:

1. **Ciąg słupków kursu pochodzi z wariantu w rejestrze; godziny — z Rozkładu7xp** (reguła 5.0.0).
   Rozkład7xp ma 12 wzorców na 27 wariantów, jego rozkłady przystankowe pokazują *odjazdy*, więc
   kraniec jest w nich niewidoczny, i mylą słupki bliźniacze. Po tej zmianie 345 z 345 kursów
   pokrywa się z wariantem co do słupka.
2. **Kraniec dokładamy z rejestru**, gdy kurs obsługuje wariant od pierwszego słupka; kursu
   skróconego od środka nie wydłużamy — tam brak słupków jest prawdziwy.
3. **Kurs, który jest fragmentem dłuższego kursu, jest tym samym przejazdem** i wypada:
   ta sama linia i typ dnia, godziny zgodne co do minuty (±1 min), ostatni słupek leży na
   dłuższym kursie (6 takich „kursów-widm” w pierwszej implementacji: 3 na linii 2, 3 na 7).
4. **Numer słupka bliźniaczego** bierzemy z wariantu, nie ze strony rozkładowej.
5. **Ten sam słupek dwa razy pod rząd** w wariancie (dziś `3_5_0`, słupek `020-02`) to jeden
   rekord z różnym czasem przyjazdu i odjazdu (postój wyrównawczy) i wpis w raporcie — dwa
   identyczne `stop_id` pod rząd są błędem dla walidatora GTFS.
6. **`drop_off_type=1` na pierwszym słupku, `pickup_type=1` na ostatnim** — na początku nikt nie
   wysiada, z krańca nikt nie odjeżdża; bez tego przyjazd na kraniec wyglądał w silniku tras jak
   odjazd.
7. **`trip_headsign` to napis na czole pojazdu**, bez numeru słupka — rejestr przewoźnika opisuje
   kierunek jako „Kościuszki 02”, a nagłówek z numerem nie spotyka się z nazwą celu u odbiorcy.
8. **Usługa szkolna**: kurs oznaczony w Rozkładzie7xp jako jeżdżący tylko w dni nauki należy do
   usługi szkolnej, która nie jeździ w dniach bez nauki z rejestru kalendarza.
9. **Kurs należy do wariantu**, którego ciąg słupków zawiera przebieg kursu z Rozkładu7xp
   z najmniejszą liczbą braków; przy remisie — do krótszego, potem o niższym numerze.
   **Powtórzenia słupka się liczą**, także w każdym indeksie i liczniku: warianty `3_4_0`
   i `3_5_0` różnią się tylko podwójnym `020-02`, a indeks, który zwijał powtórzenia, scalił
   je w jeden wpis — stąd fałszywe „0 kursów” w `3_4_0` (ma 20, `3_5_0` ma 9).
10. **Słupek wariantu brakujący w środku przebiegu** wstawiamy z czasem interpolowanym liniowo
    między sąsiadami i z `timepoint=0`. Słupki z godziną z Rozkładu7xp mają `timepoint=1` —
    odbiorca widzi, która godzina jest rozkładowa, a która wyliczona (N18).
11. **Godzina na dokładanym krańcu** (reguła 2, najwyżej dwa słupki) to godzina poprzedniego
    słupka plus mediana czasu przejazdu tego odcinka w innych kursach z Rozkładu7xp, co
    najmniej minuta, z `timepoint=0` — nigdy ze śladów GPS (zasada 6). Gdy kraniec ma własną
    stronę z godzinami przyjazdu, kontrola zewnętrzna porównuje je z wyliczonymi.
12. **Godziny po północy** zapisujemy jako ≥ 24:00 w dobie, w której kurs wyruszył; ani parser,
    ani budowa nie ucinają kursu o północy (pierwsza implementacja ucinała — dziś żaden kurs
    nie przekracza północy: ostatni start 22:20, ostatnia godzina 22:42).
13. **Oznaczenia literowe a usługa.** Do usługi szkolnej trafia tylko kurs dnia roboczego z literą,
    którą legenda tej strony opisuje jako dni nauki szkolnej. Ta sama litera przy kursie
    sobotnim albo niedzielnym to sprzeczność do raportu, a kurs zostaje w usłudze swojego typu
    dnia (dziś jeden: linia 3, `3_2_0`, 14:10 z `035-01`, niedziela). Litery opisujące przebieg
    (cel skrócony, przejazd ulicą) są kontrolą przypisania do wariantu; rozbieżność idzie do
    raportu.

## 8. Rejestry

Pliki w profilu przewoźnika, `operators/<slug>/registers/`, każdy z kolumnami pochodzenia
(źródło, liczba potwierdzeń, data sprawdzenia, uwaga). Budowa je **czyta** i nie odpytuje o nie
żadnej usługi.

| Rejestr | Format | Zawartość |
| --- | --- | --- |
| **przystanki** | CSV: kolumny `stops.txt` + kolumny pochodzenia | budowa rzutuje go na czyste kolumny GTFS; status `sporny` przy rozbieżności > 100 m |
| **linie i warianty** | JSON | linia (oznaczenie, nazwa, kolor); wariant = identyfikator przewoźnika, uporządkowany ciąg słupków, kierunek, cel (napis na czole), flaga `podstawowy` z adnotacją, że wyznaczamy ją sami |
| **przebiegi** | JSON | geometria przebiegu wariantu z **odciskiem wejścia** (wycinek OSM: data i skrót; wersja trasownika; data wyliczenia; liczba przejazdów) |
| **kalendarz** | JSON | usługi GTFS z typem dnia przewoźnika, daty dni ustawowo wolnych z rozkładem obowiązującym w każde z nich, przerwy w nauce (wyliczalne z rozporządzenia; **ferie zimowe wpisywane ręcznie** ze źródłem), **stałe okno ważności**, wyjątki jednostkowe (dodanie albo odjęcie usługi w dniu) z powodem |
| **kursy — migawka** | JSON | klucz ↔ numer przewoźnika ↔ brygada, status `aktywny`/`zastąpiony` (z datą i następcą), pochodzenie i liczba potwierdzeń |
| **poprawki ręczne** | JSON | każda z powodem, źródłem i datą, żeby dało się ją wycofać |

### 8.1. Przystanki

Zasiew **jednorazowy** z oficjalnego GTFS przewoźnika; plik przewoźnika nie trafia do
repozytorium. Gdy przewoźnik zacznie publikować GTFS, jego `stops.txt` zastępuje rejestr
bez zmiany w kodzie.

- Pierwszeństwo oficjalnego feedu obowiązuje **w ramach jednego wydania**: nowsze wydanie wygrywa
  ze starszym, a gdy nowszego nie ma, decyduje system tablic.
- **Nowy słupek spoza zasiewu** przychodzi z systemu tablic, który potrafi się pomylić o 33 km,
  więc wchodzi tylko po przejściu twardego bezpiecznika: prostokąt z profilu przewoźnika
  i maksymalna odległość od najbliższego śladu GPS linii, która go obsługuje.
- Słupki dopasowujemy **po numerze, nigdy po nazwie** (51 ze 101 słupków wisiało na złym
  obiekcie, gdy dopasowanie szło po nazwie).

**Status prawny zasiewu, bez udawania.** Położenie słupka jest faktem, a dane pochodzą od podmiotu
wykonującego zadanie publiczne. Publikujemy je z **atrybucją dla przewoźnika**, a licencja wydawcy
obejmuje **nasze opracowanie** — dobór, uporządkowanie, uzupełnienia — a nie roszczenie do faktów.
Do OpenStreetMap współrzędnych nie przepisujemy: raport jest listą wskazówek do sprawdzenia
w terenie albo na ortofotomapie (ODbL i zasady importów).

### 8.2. Linie, warianty i przebiegi

Wariant podstawowy wyznaczamy sami (przewoźnik ma flagę `main` wyzerowaną na wszystkich
27 wariantach): ten, który obsługuje najwięcej kursów w kierunku; przy remisie dłuższy, potem
o niższym numerze. Liczba kursów **nie jest zapisywana** w rejestrze — wylicza ją budowa i podaje
raport.

Przebieg trasy jest **w rejestrze**, a nie liczony co noc — inaczej paczka zmieniałaby się każdej
nocy. Powstaje ze śladów GPS dorównanych do sieci ulic, zapasowo z trasowania. Mapa OpenStreetMap
zmienia się pod nami (precedens: zamknięty most), więc każdy przebieg niesie odcisk wejścia,
a zmiana wycinka **nie przelicza niczego automatycznie**: uzgadniacz porównuje nowy wycinek ze
starym, wypisuje, które odcinki wyszłyby inaczej i o ile, i dopiero na polecenie (`--apply`)
zapisuje zmianę razem z wersją mapy, która ją spowodowała. *(Decyzja Marcina z 8.12.2026:
przebiegi aktualizuje uzgadniacz; skrypt zasiewu jest jednorazowy.)*

### 8.3. Kalendarz

Typ dnia wchodzi do klucza kursu, więc pomyłka w klasyfikacji doby zrywa wiązanie danych
bieżących dla **wszystkich** kursów tego dnia — dlatego kalendarz jest plikiem, który ktoś może
poprawić i którego zmianę widać w historii.

- Okno ważności jest **stałe** i zapisane w rejestrze (dla ZKM Iława `2026-09-01 … 2027-12-31`).
  Okno liczone od dnia budowy zmieniało `calendar.txt` codziennie i dawało nowe wydanie każdej
  nocy bez zmiany w rozkładzie.
- **Wyliczalne:** dni ustawowo wolne (Wielkanoc algorytmem, reszta datami stałymi), zimowa
  przerwa świąteczna, wiosenna przerwa świąteczna, wakacje — z rozporządzenia o organizacji roku
  szkolnego.
- **Niewyliczalne: ferie zimowe** — minister ogłasza je co roku osobno dla województw. Rejestr
  trzyma je jako wpis ze źródłem; dla roku, którego nie zna, zasiew **ostrzega i nie zgaduje**.
- Wyjątek świąteczny nie dotyczy usługi, która w danym dniu tygodnia i tak nie jeździ.
- **Rozkład w święto** to pole rejestru przy każdym święcie (dziś 19 świąt, wszystkie
  z rozkładem niedzielnym), a nie założenie w kodzie — pierwsza implementacja miała
  „święto = niedziela” wpisane w kod i tego pola nie czytała.
- **Kalendarz przewoźnika** — typ dnia na każdą dobę, odczytany z odjazdów systemu tablic na
  kolejne doby — jest wejściem kontrolnym, wyznaczanym w zadaniu nocnym z archiwum. Budowa go
  nie używa; serwer wiąże nim dane bieżące (6.7); rozbieżność z rejestrem idzie do raportu
  i do metryki.

### 8.4. Kursy — migawka i dziennik obserwacji

To dwie różne rzeczy i leżą w dwóch miejscach:

- **migawka** (rejestr, w repozytorium): klucz ↔ numer przewoźnika ↔ brygada, zmienia się przy
  zmianie rozkładu, aktualizuje ją uzgadniacz, commitem;
- **dziennik obserwacji** (magazyn operacyjny serwera, **nie w gicie**): wpis = klucz + data
  obsługi; pierwszy i ostatni odczyt, pojazd, brygada, numer zadania, poziom wiązania.
  Dziennik **odtwarza się w całości z archiwum strumienia**, a jego bieżący stan jest widoczny
  w API.

**Próg pewności** *(decyzja Marcina z 8.12.2026)*: brygada i numer kursu z obserwacji wchodzą do
migawki, gdy ten sam klucz widziano z tą samą wartością w **co najmniej dwóch dobach tego samego
typu dnia** i **bez żadnej sprzeczności**. Sprzeczność (dwie różne brygady dla jednego klucza)
to propozycja `tylko-człowiek`. Bez tego progu `block_id` zmieniałby się z każdą obserwacją,
a paczka traciłaby determinizm.

### 8.5. Kto zmienia rejestry

Wyłącznie **uzgadniacz** (propozycje z podstawą i pewnością: `wysoka`, `niska`, `tylko-człowiek`,
`informacja`; zapis tylko z `--apply`) albo człowiek ręcznie — w obu przypadkach commitem w tym
repozytorium. Skrypty zasiewu są jednorazowe i też nie zapisują bez `--apply`. Budowa,
serwer i pobieracze nie zmieniają rejestrów.

- Uzgadniacz ma dwa kroki. **Propozycje** liczy tam, gdzie leży archiwum (na hoście instancji,
  archiwum tylko do odczytu): plik propozycji i raport niezgodności trafiają do katalogu
  wyników i są publiczne przez serwer. **`--apply`** nanosi plik propozycji na rejestry
  w kopii roboczej repozytorium — w dowolnym miejscu — a zmiana wchodzi commitem.
- Zasiew i uzgadniacz czytają archiwum surowe, rejestry i dziennik obserwacji — **nigdy wyników
  budowy**. W pierwszej implementacji skrypty zasiewu czytały opublikowany model rozkładu, więc
  rejestry były pochodną poprzedniej budowy, a budowa czytała rejestry.

## 9. Kontrakt API

Adres publiczny pochodzi z konfiguracji instancji, a przewoźnik jest w ścieżce:
`https://dane.14-200.pl/zkm-ilawa/gtfs/static.zip`. Kolejny przewoźnik to kolejny prefiks
w tym samym serwerze — nie nowa domena, nie nowa reguła pośrednika i nie zmiana adresów już
opublikowanych. Licencja, atrybucja i dopisek „zestawienie nieoficjalne” pochodzą
z konfiguracji wydawcy (dla 14-200.pl: CC BY 4.0); dostęp bez rejestracji.

### 9.1. Rdzeń i nakładki

Ścieżki względem `/<slug>/`:

| Ścieżka | Standard | Rola | Skąd |
| --- | --- | --- | --- |
| `gtfs/static.zip` | GTFS Schedule | rozkład — bieżące wydanie | archiwum wydań |
| `gtfs/releases.json`, `gtfs/releases/<początek>-<skrót>.zip` | GTFS Schedule | wszystkie wydania, niezmienne | archiwum wydań |
| `gtfs-rt/vehicle-positions.pb`, `gtfs-rt/trip-updates.pb`, `gtfs-rt/alerts.pb` | GTFS Realtime 2.0 | ruch (sekcja 11) | migawka pobieracza + bieżące wydanie |
| `gtfs-rt/archive`, `gtfs-rt/archive/<data>.jsonl.gz` | własny, opisany schematem JSON | indeks i archiwum RT (11.7) | serwer |
| `siri/vehicle-monitoring`, `siri/stop-monitoring` | SIRI-Lite (CEN/TS 15531), JSON | informacja bieżąca w standardzie europejskim (11.10) | rdzeń |
| `netex.zip` | NeTEx (CEN/TS 16614) | rozkład w standardzie europejskim | budowa |
| `history/<data>/tides.zip` | TIDES | dane operacyjne zamkniętych dób (11.9) | zadanie nocne |
| `stops.geojson`, `routes.geojson` | GeoJSON (RFC 7946) | słupki; przebiegi wariantów | budowa |
| `openapi.yaml`, `docs/` | OpenAPI 3.1 | opis interfejsu z adresami i marką z konfiguracji | serwer |

Na poziomie instancji, bez prefiksu: `metrics` (format ekspozycji Prometheusa, 13.5),
`status` (stan wszystkich przewoźników) i `/` (portal danych wydawcy).

**Nakładki są wyprowadzane z rdzenia** i obowiązują je trzy warunki z 5.0.0: nie dotykają
rdzenia (wyłączenie modułu w konfiguracji instancji nie zmienia paczki ani kanałów — test),
dają się odtworzyć z danych historycznych (nie trzymają własnego stanu) i nie są źródłem
prawdy (sprzeczność z rdzeniem to błąd modułu). Pliki pochodne składa budowa albo zadanie
nocne, nie żądanie.

**NeTEx — profil minimalny:** przewoźnik, słupki (`ScheduledStopPoint`, `StopPlace`), linie,
trasy, wzorce przejazdu, kalendarz (`DayType` z przypisaniem do dat), bloki i kursy z czasami;
identyfikatory według 6.5. **Każde odwołanie wskazuje obiekt zdefiniowany w tym samym
dokumencie** — w pierwszej implementacji 391 odwołań do słupków, 345 do typów dni i 26 do tras
nie miało definicji. Spójność odwołań sprawdza test; zgodność ze schematem XSD NeTEx —
jednorazowo przed zgłoszeniem do krajowego punktu dostępowego, tak jak walidator MobilityData.

### 9.2. Własne API — wyłącznie to, czego GTFS nie wyraża

Osobne, **jawnie nieoficjalne** API. Zasada z 5.0.0: jeśli coś da się wypisać w GTFS, nie ma
tego tutaj. Nazwy ścieżek i pól są po angielsku (N17).

**Nazwy pól: jedna rzecz, jedna nazwa, jeden typ.**

1. Ta sama rzecz ma w całym API jedną nazwę: z GTFS, potem z GTFS-RT, potem z TIDES. Własną
   dostaje tylko wtedy, gdy żaden z nich jej nie ma (`variant_id`, `operator_trip_id`).
2. Ta sama nazwa oznacza wszędzie to samo pole, z tym samym typem danych, jednostką i formatem.
   Pole o innym typie albo znaczeniu ma inną nazwę.
3. Własne nazwy mówią, co jest w środku:

| W polu jest | Nazwa | Przykład |
| --- | --- | --- |
| lista | liczba mnoga | `trips` |
| liczba rzeczy | `…_count` | `trip_count` |
| długość listy podanej obok | `count` | `count` |
| podział według czegoś | `…_by_…` | `punctuality_by_route` |
| chwila | `…_at`, ISO 8601 | `generated_at` |
| chwila z odczytu pojazdu | `timestamp`, sekundy od 1970 r., jak w GTFS-RT | `timestamp` |
| doba rozkładowa | `service_date`, `RRRR-MM-DD` | `2026-12-30` |
| wielkość z jednostką | końcówka `_s`, `_ms`, `_m` | `snapshot_age_s` |

Reguła nie zmienia plików w standardach (GTFS, GTFS-RT, TIDES, SIRI, NeTEx): każdy zachowuje
swoje nazwy i formaty, a ścieżki wycofywane (9.4) dotychczasowy kształt. Poza nią są też pola,
których nazwy narzuca GeoJSON (RFC 7946) i opis błędu (RFC 9457), oraz klucze będące danymi, np.
numer linii w `…_by_route`. Zgodność sprawdza test na odpowiedziach serwera i na opisie OpenAPI.

| Ścieżka | Co | Dlaczego nie w GTFS |
| --- | --- | --- |
| `v1/variants` | rejestr linii i wariantów: ciąg słupków, kierunek, cel, wariant podstawowy; liczba kursów policzona z bieżącego wydania, nie z rejestru | GTFS nie zna wariantu ani wariantu podstawowego, a katalog linii ich potrzebuje |
| `v1/trip-register` | migawka kursów: klucz ↔ numer przewoźnika ↔ brygada, status, pochodzenie; `?operator_trip_id=` zwraca wyłącznie klucz aktywny (6.6) | odwzorowanie z historią potwierdzeń |
| `v1/history/days`, `v1/history/days/<data>`, `v1/history/summary` | punktualność dób i zakresów (11.8) | nasza interpretacja archiwum RT |
| `v1/history/days/<data>/journeys` | dziennik obserwacji doby: wykonania kursów z pojazdem, brygadą, numerem zadania i poziomem wiązania (8.4) | obserwacja, nie rozkład |
| `v1/traffic`, `v1/route-changes` | czasy przejazdu i wykryte zmiany tras ze śladów GPS | nasza interpretacja śladów |
| `reports/build.json` | raport budowy: liczby, zadziałane reguły, kontrola zewnętrzna, decyzja bramki — także dla budowy odrzuconej | diagnostyka budowy |
| `reports/reconciliation.json` | raport niezgodności z ostatniego uruchomienia uzgadniacza: materiał dla przewoźnika i wskazówki dla OpenStreetMap | różnice między źródłami |
| `status` | wydanie, wiek migawki, poziomy wiązania, stan bramki | diagnostyka, bez gwarancji kształtu |

**`v1/vehicles` to widok wyprowadzony z rdzenia** (N13): pozycje pojazdów z linią, celem,
odchyłką i poziomem wiązania. Nie niesie niczego, czego nie ma w `vehicle-positions`,
`trip-updates` i bieżącym wydaniu — test porównuje go z nimi pole po polu. Istnieje, bo strona
pasażerska potrzebuje pozycji GPS, a silnik tras ich nie oddaje (interpoluje położenie
z rozkładu).

Wszystko inne, co bywało wystawiane „dla wygody” — listy przystanków, linii, odjazdów,
przebiegi kursów — da się wyprowadzić z GTFS i do tego API nie należy. Od wyszukiwania
połączeń jest silnik tras.

### 9.3. Zasady HTTP

- **Metody:** `GET` i `HEAD`; `OPTIONS` → 204; pozostałe → 405 (w pierwszej implementacji
  `POST` działał jak `GET`). Operacje administracyjne (`/admin/*`) — wyłącznie `POST`
  z nagłówkiem `Authorization: Bearer`; bez `GTFS_ADMIN_TOKEN` w środowisku → 403; token nigdy
  w adresie; żadna operacja nie kasuje danych.
- **CORS:** `Access-Control-Allow-Origin: *` na każdej odpowiedzi, także na przekierowaniu
  i błędzie; `Access-Control-Expose-Headers` z nagłówkami wycofania, `ETag` i `Link` — inaczej
  przeglądarka ich nie przeczyta.
- **Pamięć podręczna:** `ETag` (skrót treści) i `Last-Modified` dla plików; wydania i zamknięte
  doby — `immutable`; kanały RT — `max-age=5`; błędy i `/admin/*` — `no-store`.
- **Kompresja** `gzip` dla odpowiedzi tekstowych, gdy klient ją przyjmuje.
- **Błędy** w postaci Problem Details (RFC 9457), bez treści wyjątków i bez ścieżek na dysku;
  `status` też nie ujawnia ścieżek.
- **Brak wydania** → `gtfs/static.zip` odpowiada 503. Rozkładu zastępczego nie ma (pierwsza
  implementacja wydawała wtedy rozkład „wyuczony” z obserwacji, z pominięciem bramki).
- **Żądanie bez uwierzytelnienia nie uruchamia kosztownego przeliczenia** (NF7): pliki powstają
  w budowie i w zadaniu nocnym, a zestawienia doby bieżącej są w pamięci, odświeżane najwyżej
  raz na minutę.
- **Czas:** godziny w strefie przewoźnika z profilu, w ISO 8601 z przesunięciem wszędzie, gdzie
  format nie jest liczbą sekund; wynik nie zależy od strefy czasowej procesu.
- **Prefiks:** `/<slug>` bez ukośnika → 308 na `/<slug>/` z zachowaniem zapytania. Ścieżki bez
  prefiksu obsługuje przewoźnik domyślny instancji — to warstwa zgodności, nie kontrakt.

### 9.4. Warstwa zgodności z dotychczasową produkcją

Adresy już opublikowane nie znikają bez zapowiedzi (N12). Lista wejściowa to wszystkie ścieżki
dotychczasowego `openapi.yaml` (14-200.pl, `main` @ `e933674`) i ich aliasy — z prefiksem
`/zkm-ilawa` i bez.

| Dotychczasowa ścieżka | W 1.0.0 |
| --- | --- |
| `/gtfs/static.zip`, `/gtfs-rt/*.pb`, `/gtfs/releases.json`, `/gtfs/releases/{wersja}.zip`, `/gtfs-rt/archive`, `/gtfs-rt/archive/{dzień}.jsonl.gz`, `/siri/*`, `/stops.geojson`, `/routes.geojson`, `/v1/vehicles`, `/v1/traffic`, `/v1/route-changes`, `/v1/history/days`, `/v1/history/summary`, `/v1/history/days/{dzień}`, `/status`, `/metrics` | adres bez zmian — to są ścieżki 1.0.0; nazwy własnych pól według 9.2 |
| `/netex.xml` | wycofywana → `netex.zip` (ten sam dokument, rozpakowany) |
| `/v1/warianty`, `/v1/kursy` | wycofywane → `v1/variants`, `v1/trip-register`; dotychczasowa treść bez zmian |
| `/v1/history/days/{dzień}/tides.zip`, `/v1/history/days/{dzień}/tides/{tabela}` | wycofywane → `history/<data>/tides.zip` |
| `/v1/history/days/{dzień}/observations` | wycofywana → `history/<data>/tides.zip` (tabela `stop_visits`) |
| `/v1/summary` | wycofywana → `status` |
| `/v1/lines`, `/v1/stops`, `/v1/stops/{id}/departures`, `/v1/trips/{id}` | wycofywane od 5.1.0 → `gtfs/static.zip` |
| `/gtfs/{plik}.txt`, `/shapes.geojson` | wycofywane → `gtfs/static.zip`, `routes.geojson` |
| `/gtfs/compare.json`, `/ilsip/pass/*` | **wycofane: 410** z `Link` do następcy (N14) |
| `/admin/*` przez `GET` z `?token=` | nie przenoszone (na produkcji wyłączone) |
| aliasy spoza `openapi.yaml`: `/live.json`, `/trasy.geojson`, `/gtfs/wydania.json`, `/gtfs-rt/archiwum`, `/v1/courses`, `/gtfs.zip`, `/pass/*` | 308 do ścieżki kanonicznej (`/v1/variants` jest już ścieżką 1.0.0) |
| `/gtfs/learned.zip`, `/gtfs/report.json`, `/stops.json`, `/stops.csv`, `/api/*` (spoza `openapi.yaml`) | 410 z `Link` do następcy |

Ścieżka **wycofywana** odpowiada tak jak dotąd i dodaje `Deprecation` (RFC 9745, z datą),
`Sunset` (RFC 8594; data z konfiguracji instancji — dla 14-200.pl ogłoszone `2027-06-30`)
i `Link: <następca>; rel="successor-version"`. Nagłówka `Warning` nie używamy (przestarzały
według RFC 9111). Ścieżka **wycofana** odpowiada 410 z `Link` do następcy.

**Dlaczego `/ilsip/pass/*` i `/gtfs/compare.json` znikają od razu (N14).** Pierwsza naśladuje API
przewoźnika, ale podaje wartości inne niż oryginał (czasy w UTC zamiast lokalnych, `real_time`
nigdy nie wypełniony, inne identyfikatory kursów i wariantów) — podtrzymanie jej byłoby
podtrzymaniem błędnego kontraktu. Druga porównuje z rozkładem „wyuczonym”, którego w 1.0.0 nie
ma. Odbiorców obu nie znamy: przed przełączeniem sprawdzamy dzienniki dostępu (krok 15),
a znaleziony odbiorca to pytanie do Marcina, nie cicha zmiana.

### 9.5. Odbiorcy

| Odbiorca | Co bierze |
| --- | --- |
| **silnik tras MOTIS (14-200.pl)** | `gtfs/static.zip` i trzy kanały `.pb` z serwera instancji, adresem wewnętrznym, bez zapasowego pliku (N6); odbiorca **referencyjny** — na nim sprawdzamy, że kontrakt działa |
| **strona `/komunikacja/` (14-200.pl)** | `v1/variants` (katalog linii), `v1/vehicles` (pozycje GPS), `status`, `reports/build.json`; rozkład i tablice odjazdów — z silnika tras |
| **katalogi feedów** (Mobility Database, Transitous) i aplikacje | `gtfs/static.zip` i kanały RT pod stałym adresem |
| **przewoźnik** | raport niezgodności |
| **OpenStreetMap** | wskazówki do sprawdzenia w terenie albo na ortofotomapie — nie współrzędne do przepisania (ODbL i zasady importów) |

Wymagania wobec strony w 14-200.pl, wynikające z zasad 11 i 12: silnik tras scala przystanki
po nazwie bez względu na odległość, więc strona zawęża jego odpowiedź do klikniętego słupka;
każdy słupek ma własną kropkę i własną tablicę; pozycje pojazdów pochodzą z `v1/vehicles`.

Z szerokiego kolportażu wynikają dwa twarde wymagania: **stały adres feedu** i **trwałe
identyfikatory między wydaniami** — katalog pobierający feed raz na dobę nie może co noc
dostawać innych kluczy.

## 10. Bramka jakości, determinizm, wydania i archiwa

### 10.1. Bramka: złożenie to nie publikacja

Zasada „brak danych degraduje wynik, nie przerywa budowy” w połączeniu z automatyczną publikacją
grozi nadpisaniem dobrego feedu pustym — wystarczy, że źródło odpowie stroną błędu z kodem 200.
Dlatego złożenie paczki i jej wydanie to dwa kroki, a między nimi stoi bramka:

1. **walidator GTFS**: zero błędów — spójność odniesień (kurs → linia, usługa, słupki, przebieg),
   monotoniczność czasów i kolejności, powtórzone identyfikatory, kolizje kluczy, pozycje
   w prostokącie z profilu przewoźnika, daty kalendarza (kolejność, okno z rejestru), ważność
   feedu (nieważny w dniu budowy — błąd; mniej niż 30 dni ważności — ostrzeżenie, jak
   w walidatorze MobilityData), komplet `feed_info.txt`, kursy krótsze niż dwa odjazdy,
   dwa identyczne słupki pod rząd. Pełnej specyfikacji GTFS własny walidator nie udaje — walidator
   MobilityData uruchamiamy osobno, jednorazowo, w kontenerze albo przez `nix shell`, bez stałej
   instalacji Javy *(decyzja Marcina z 8.12.2026)*, zawsze przed zgłoszeniem do katalogów;
2. **progi regresji** wobec poprzedniego wydania: spadek liczby kursów, odjazdów albo słupków
   o więcej niż 15% blokuje wydanie;
3. **kontrola zewnętrzna** (*„ostateczny test: wynik procesu powinien pokrywać się z rozkładem
   na stronie”* — Marcin, 8.12.2026): każdy odjazd z rozkładów przystankowych przewoźnika
   z archiwum tej budowy ma odpowiednik w paczce. **Odjazd bez odpowiednika („urwany”) blokuje
   wydanie.** Różnica o ±1 minutę na tym samym słupku (strona sama podaje taką tolerancję) i ten
   sam odjazd na słupku bliźniaczym to ostrzeżenia z wypisanym słupkiem i godziną, do raportu
   dla przewoźnika;
4. nieudana bramka zostawia poprzednie wydanie, zapisuje odrzuconą paczkę z powodem do wglądu
   i **widać to w `/metrics`** — odrzucona paczka nie wygląda na awarię (feed odpowiada dalej,
   tylko przestaje się odnawiać), więc stan bramki zapisany tylko w pliku na dysku jednego hosta
   nie byłby widziany wcale;
5. **przed bramką nic nie wychodzi do odbiorców.** Paczka, NeTEx i GeoJSON nowego wydania
   stają się publiczne razem, jedną atomową zmianą wskaźnika bieżącego wydania; raport budowy
   publikujemy zawsze, także po odrzuceniu. W pierwszej implementacji model rozkładu zapisywał
   się przed bramką, więc odrzucona budowa i tak zmieniała dane strony.

### 10.2. Determinizm

Dwie budowy z tych samych wejść dają **identyczny plik**, także w różne dni i przy innej strefie
czasowej procesu. Obowiązuje: stała kolejność plików i wierszy, stały znacznik czasu
w nagłówkach archiwum zapisany niezależnie od strefy procesu (w pierwszej implementacji ta sama
treść dawała inne bajty przy `TZ=UTC`), brak czasu budowy i daty odczytu w treści,
`feed_version` ze **skrótu wejść** — manifestu, który obejmuje też wersję programu — a nie
z daty uruchomienia, stałe okno ważności kalendarza. Pliki pochodne (NeTEx, GeoJSON, TIDES
zamkniętych dni) mają znacznik publikacji równy dniowi ważności rozkładu, więc też są
odtwarzalne co do bajtu.

### 10.3. Archiwum wydań

| Co | Jak |
| --- | --- |
| **wydania GTFS** | `gtfs/releases.json` + `gtfs/releases/<początek ważności>-<skrót treści>.zip`, gdzie skrót liczony jest z **gotowej paczki**; paczka niezmienna (`immutable`), z manifestem wejść (commit rejestrów, skróty migawek źródeł, wersja programu); ta sama treść nie tworzy drugiego wpisu, a **zapis nigdy nie nadpisuje pliku** — istniejąca nazwa z inną treścią to błąd (N21). W pierwszej implementacji wersja nie obejmowała `feed_info.txt` i README, więc późniejsza budowa nadpisała wydanie `2026-09-01-62b38ce967` inną treścią, a wpis w indeksie przestał zgadzać się z plikiem |
| **paczki odrzucone** | w katalogu wyników (klasa D), z powodem odrzucenia; nie są wydaniami |
| **archiwum RT** | `gtfs-rt/archive/<data>.jsonl.gz` — dobowy zapis znormalizowanych pozycji, odchyłek, kursu i poziomu wiązania (~12 MB doby przed spakowaniem) |

Dwie reguły trwałości:

- **archiwum wydań nie leży w katalogu wyników budowy.** Wyniki wolno skasować, bo odtworzy je
  kolejna budowa; wydań odtworzyć się nie da, a z nich bierze się baza progu regresji — po ich
  utracie pierwsza budowa nie miałaby z czym porównać i opublikowałaby cokolwiek;
- **archiwum RT i dziennik obserwacji są wynikiem, nie wejściem** — odtwarza je odtwarzacz
  z archiwum surowego tym samym algorytmem. Nieodtwarzalne jest tylko archiwum surowe.

### 10.4. Klasy danych

| Klasa | Co | Odtwarzalne | Kopia zapasowa |
| --- | --- | --- | --- |
| A | archiwum surowe (strony rozkładowe, rejestry i odjazdy systemu tablic, strumień) | **nie** | **tak** |
| B | archiwum wydań GTFS | **nie** | **tak** |
| C | archiwum RT, dziennik obserwacji, punktualność, paczki TIDES | tak, z A | nie |
| D | wyniki budowy, pamięć podręczna, pliki pochodne bieżącego wydania | tak, z A i B | nie |

## 11. Czas rzeczywisty

### 11.1. Wejście: migawka pobieracza

Serwer nie odpytuje źródła (5). Pobieracz systemu tablic po każdym pobraniu zapisuje atomowo
migawkę: czas pobrania, wynik, surową odpowiedź o pojazdach i ostatnie komunikaty. Serwer
czyta ją, gdy się zmieni, i przetwarza parserem z adaptera.

**Kanały, SIRI-Lite i `v1/vehicles` są funkcją migawki, bieżącego wydania i chwili bieżącej.**
Ta sama migawka, to samo wydanie i ta sama chwila dają identyczną odpowiedź, więc testy
i odtwarzacz sprawdzają kanały na archiwum, bez sieci, z chwilą podaną z zewnątrz.

### 11.2. Czas życia ramki

Pojazd jest w kanałach, dopóki od **jego** odczytu (czas podany przez źródło przy pojeździe,
w strefie przewoźnika) do chwili bieżącej minęło nie więcej niż czas życia ramki z profilu —
dla ZKM Iława **120 s** (N15). Pomiar z 8.12.2026 (37 954 odczyty pojazdów w służbie): wiek odczytu
w chwili pobrania ma medianę 10 s, p99 20 s, p99,9 90 s, maksimum 130 s; powyżej 120 s —
6 odczytów (0,02%).

Wiek liczony do chwili bieżącej, a nie do chwili pobrania, załatwia awarię źródła: gdy
pobieranie stoi, migawka się starzeje i po czasie życia ramki kanały są puste — zostaje rozkład
(„Dwa tempa”, sekcja 5), a nie pojazdy-widma. Wiek ostatniego **udanego** pobrania jest metryką
i podstawą alarmu.

### 11.3. VehiclePositions

- tylko pojazdy w służbie (6.7) w czasie życia ramki;
- `vehicle.id` — numer boczny w postaci kanonicznej z profilu („015” = „15”), `vehicle.label`
  — numer boczny; tablica rejestracyjna tylko wtedy, gdy profil na to pozwala;
- `trip` przy wiązaniu: `trip_id`, `route_id`, `direction_id`, `start_date` (data obsługi),
  `start_time` (w czasie doby obsługi, np. `24:30:00`), `schedule_relationship=SCHEDULED`;
  bez wiązania — tylko `route_id` i `direction_id` (6.7);
- `position` — szerokość i długość, **bez azymutu i prędkości** (4.2);
- `stop_id` i `current_stop_sequence` następnego słupka — tylko gdy słupek leży na związanym
  kursie, z `current_status=IN_TRANSIT_TO`;
- `timestamp` — czas odczytu pojazdu.

### 11.4. TripUpdates

- jeden na wykonanie kursu związane z pojazdem; pojazd bez wiązania nie ma `TripUpdate`;
- **co najmniej jeden `StopTimeUpdate`** (wymóg GTFS-RT dla kursu nieodwołanego): dla następnego
  słupka, z `arrival.delay` i `departure.delay` równymi odchyłce pojazdu; dalsze słupki
  odbiorca liczy, przenosząc tę odchyłkę zgodnie ze specyfikacją GTFS-RT. Pierwsza
  implementacja wysyłała aktualizacje bez żadnego `StopTimeUpdate`;
- odchyłka powyżej 2 h jest odrzucana (4.2); pojazd bez odchyłki ma tylko `VehiclePosition`;
- `vehicle` — ten sam opis pojazdu co w `VehiclePosition`, `timestamp` — czas odczytu;
- **bez prognoz przystankowych z `departures/nearest`** (N16): obieg 102 słupków co 4 s trwał
  ~7 min, a prognoza żyła 180 s, więc przez większość czasu jej nie było, a każdy obieg to
  zapytania do systemu gminnego. Wrócą, jeśli pomiar pokaże, że niosą informację ponad
  odchyłkę pojazdu.

### 11.5. Alerts

- treść z komunikatów przewoźnika (`msgs`, w migawce, pobierane co 60 s);
- teksty jako `TranslatedString` z językiem z profilu — w pierwszej implementacji koder
  protobuf dostawał obiekt zamiast napisu i wysyłał „[object Object]”;
- `informed_entity.agency_id` = `agency_id` z bieżącego wydania (był inny niż w feedzie),
  dokładniej — linia albo słupek, gdy komunikat je wskazuje;
- `cause` i `effect` nieznane, dopóki profil nie mapuje treści komunikatu; okres obowiązywania
  — gdy komunikat go podaje;
- brak komunikatów = poprawny, pusty kanał.

### 11.6. Nagłówek i postać kanałów

- `gtfs_realtime_version` 2.0, `incrementality=FULL_DATASET`, `timestamp` = czas pobrania
  migawki (nie żądania), `feed_version` = `feed_version` bieżącego wydania (pole
  eksperymentalne GTFS-RT — odbiorca widzi, że ma inne wydanie niż kanał);
- identyfikator encji stały dla pojazdu, unikalny w wiadomości;
- `.json` albo `?format=json` — ta sama wiadomość w zapisie JSON protokołu (nazwy pól
  z `gtfs-realtime.proto`, wartości wyliczeniowe nazwami), do podglądu; kontraktem jest
  protobuf. Pierwsza implementacja wydawała tu własny obiekt wewnętrzny;
- test dekoduje każdy kanał niezależnym dekoderem z pliku `gtfs-realtime.proto`.

### 11.7. Archiwum RT i dziennik obserwacji

- **Archiwum RT:** wiersz JSONL na każdy nowy odczyt pojazdu w służbie — data obsługi, klucz
  kwalifikowany albo jego brak, poziom wiązania, pojazd, linia, wariant, numer zadania,
  brygada, pozycja, odchyłka, następny słupek, czas odczytu i czas pobrania migawki. Odczyt
  powtórzony bez zmian (ten sam pojazd i czas odczytu) nie tworzy nowego wiersza. Schemat
  JSON w repozytorium. Plik obejmuje dobę obsługi; po jej końcu jest pakowany i od tej chwili
  niezmienny.
- **Dziennik obserwacji** (8.4): wpis na wykonanie (klucz + data obsługi) — pierwszy i ostatni
  odczyt, pojazdy, brygady, numery zadań, poziomy wiązania; zapisywany na bieżąco, zamykany
  z dobą.
- Oba pisze wyłącznie serwer. Odtwarzacz liczy je z archiwum surowego do **własnego** katalogu,
  a test porównuje wynik z zapisanym na bieżąco.

### 11.8. Punktualność

- liczona dla zamkniętych dób z archiwum RT; jednostką jest **przejazd przez słupek**: zmiana
  następnego słupka związanego pojazdu to przejazd poprzedniego, z odchyłką z tej chwili;
- punktualny przejazd: odchyłka w oknie [−60 s, +300 s] (jak w pierwszej implementacji);
- zestawienia — mediana, p90, minimum, maksimum, udział punktualnych — dla doby, linii,
  godziny i słupka; zestawienie zakresu dób liczy medianę ze wszystkich przejazdów, a nie
  średnią median (pierwsza implementacja uśredniała mediany dób);
- doba bieżąca: tylko zestawienie w pamięci, odświeżane najwyżej raz na minutę.

### 11.9. TIDES

Paczki zamkniętych dób składa zadanie nocne, z archiwum RT i wydania obowiązującego w tej
dobie: `vehicle_locations`, `trips_performed`, `stop_visits`, `vehicles`, `devices`; pozostałe
tabele z samym nagłówkiem; `datapackage.json` w formacie Frictionless z profilem TIDES. Test
waliduje tabele schematami TIDES przypiętymi w repozytorium. Paczka jest odtwarzalna co do
bajtu.

### 11.10. SIRI-Lite

- **vehicle-monitoring:** pojazdy związane z kursem — `LineRef`, `DirectionRef`,
  `FramedVehicleJourneyRef` (data obsługi + kurs), opóźnienie w ISO 8601, następny słupek;
  poziom wiązania w `Extensions`; filtr `LineRef` porównuje identyfikatory w tej samej
  postaci, w jakiej je wydaje;
- **stop-monitoring:** odjazdy słupka z bieżącego wydania (usługi aktywne w dobie obsługi), czas
  oczekiwany = rozkładowy + odchyłka związanego pojazdu, co do sekundy; `MonitoringRef`
  obowiązkowy, `MaximumStopVisits` najwyżej 50;
- identyfikatory według 6.5, **jedna postać w obu usługach** (w pierwszej implementacji linia
  była `…:3` w jednej i `…:L3` w drugiej); czasy w ISO 8601 z przesunięciem strefy, z właściwą
  datą po północy.

## 12. Konfiguracja i biała marka

Trzy pliki i dwie zmienne środowiskowe — nic więcej. Pierwsza implementacja miała ponad
trzydzieści zmiennych `ZKM_*`, z których część zmieniała znaczenie innych (`ZKM_SUROWE_ZYWE=0`
odcinało też odczyt), a część była ignorowana (licencja wpisana w kod mimo `ZKM_LICENCJA`).

| Plik | Gdzie leży | Zawartość |
| --- | --- | --- |
| **profil przewoźnika** `operators/<slug>/operator.json` | zkm-ilawa-gtfs | `slug`; dane do `agency.txt` (nazwa, adres WWW, strefa czasowa, język); początek doby obsługi; prostokąt obszaru; adaptery źródeł (adresy, identyfikator klienta, przewoźnik w systemie tablic, odstępy odpytywania, formaty identyfikatorów słupków i wariantów, etykiety typów dni, reguły rozpoznawania legendy, reguły normalizacji nazw — np. usunięcie przedrostka miejscowości, „O2” → „02”); województwo dla ferii; schemat klucza (`Z1`) i zakres wariantów własnych (32–63); czas życia ramki pojazdu (120 s), postać kanoniczna numeru bocznego, zgoda na publikację tablic rejestracyjnych, godziny kursowania (do alarmów); progi (spór pozycji 100 m, tolerancja kontroli ±1 min, dopasowanie przybliżone 150 s) |
| **wydawca** `brand.json` | instancja (14-200.pl) | nazwa, adres WWW, kontakt; licencja opracowania (identyfikator, nazwa, adres) — jedno miejsce, bez wartości w kodzie; `official: false` → dopisek „zestawienie nieoficjalne” w `feed_info.txt`, portalu i nagłówkach; tekst atrybucji przewoźnika; kontakt w `User-Agent`; wygląd portalu (tytuł, barwy, logo, odnośniki) |
| **instancja** `instance.json` | instancja (14-200.pl) | adres publiczny; wydawca; lista przewoźników; przewoźnik domyślny dla ścieżek bez prefiksu (zgodność); katalogi czterech klas danych (10.4); włączone nakładki (SIRI-Lite, NeTEx); data wyłączenia ścieżek wycofywanych (`Sunset`); adres i port nasłuchu |

Zmienne środowiskowe: `GTFS_CONFIG` (ścieżka do `instance.json`) i `GTFS_ADMIN_TOKEN` (sekret;
bez niego ścieżki administracyjne odpowiadają 403). Konfiguracja jest walidowana schematem
przy starcie; błąd konfiguracji zatrzymuje proces z komunikatem, a nie przechodzi na wartości
domyślne.

**Wydawca a przewoźnik w paczce GTFS:** `agency.txt` opisuje przewoźnika; `feed_info.txt`
— wydawcę opracowania (`feed_publisher_name`, `feed_publisher_url`, `feed_contact_url`,
`feed_version` ze skrótu wejść, okno ważności); `attributions.txt` — obu: przewoźnika jako
operatora i wydawcę jako producenta zbioru.

**Test białej marki:** w `src/` i w szablonach portalu nie występuje żadna nazwa ani adres
wydawcy lub przewoźnika (lista zakazanych napisów z profili i marek w repozytorium); testy
uruchamiają serwer z dwiema różnymi markami i sprawdzają, że portal, `feed_info.txt`,
`attributions.txt` i nagłówki niosą markę z konfiguracji.

## 13. Uruchomienie — wymagania wobec infrastruktury

Ta sekcja mówi, czego produkt potrzebuje od miejsca, w którym działa. Jak to zapewnić na
konkretnych hostach — opisuje `docs/uruchomienie.md` (krok 15).

### 13.1. Procesy

| Proces | Rodzaj | Pisze | Czyta | Sieć wychodząca |
| --- | --- | --- | --- | --- |
| **serwer** | ciągły | archiwum RT, dziennik obserwacji (C) | migawkę (A), wydania (B), wyniki (D), profile | żadna |
| **pobieracz systemu tablic** | ciągły; jeden na przewoźnika w całej infrastrukturze | archiwum surowe i migawkę (A) | konfigurację | tylko adresy źródła z profilu |
| **zadanie nocne** | raz na dobę: pobranie Rozkładu7xp → budowa → bramka → wydanie → pliki pochodne (NeTEx, GeoJSON, TIDES minionej doby, kalendarz przewoźnika) | A (strony), B, D | A, rejestry | pobranie: Rozkład7xp; **budowa: żadna** |
| **odtwarzacz** | na żądanie | własny katalog wyników (D) | A, rejestry | żadna |
| **uzgadniacz** | na żądanie, uruchamia człowiek | propozycje i raport (D) | A, C, rejestry, wycinek OSM | OpenStreetMap, trasownik |

- **Jeden pytający w całej infrastrukturze** (zasada 9), także w równoległym przebiegu: nowa
  instancja czyta wtedy archiwum dotychczasowego pobieracza przez adapter zgodności, a własny
  pobieracz uruchamia się w chwili przełączenia, gdy dotychczasowy się zatrzymuje. Jedyny
  wyjątek to podgląd na `canopus` (15.1).
- **Serwer i pobieracz systemu tablic działają na jednym hoście** — dzielą katalog klasy A:
  pobieracz pisze, serwer czyta.
- **Budowa jest uruchamiana bez dostępu do sieci** — wymusza to infrastruktura, nie tylko test.
  Pierwsza implementacja co noc pobierała ~426 stron, odpytywała Overpassa i publiczny serwer
  demonstracyjny OSRM, a dane brała też z własnego serwera.
- **Zadanie nocne kończy się przed odświeżeniem silnika tras** w 14-200.pl (dziś 03:30). Gdy nie
  zdąży, silnik tras dostaje poprzednie wydanie — nic się nie psuje, bo wydanie zmienia się
  atomowo.
- **Wynik nie zależy od strefy czasowej procesu:** wszystkie obliczenia czasu idą w strefie
  z profilu przewoźnika. Test: pełny cykl przy `TZ=UTC` i `TZ=Europe/Warsaw` daje te same pliki.
- **Zatrzymanie sygnałem:** pobieracz kończy bieżący zapis, serwer zamyka pliki doby; restart
  niczego nie traci i niczego nie dubluje.
- **Uprawnienia:** każdy proces pisze tylko do katalogów swojej klasy, resztę montuje tylko do
  odczytu.

### 13.2. Dane, kopie zapasowe i przejęcie

- Cztery klasy (10.4) leżą w czterech osobnych katalogach wskazanych w `instance.json`; A i B
  są w kopii zapasowej, C i D — poza nią.
- Nic nie kasuje się samo (zasada 7), więc przyrost planuje infrastruktura. Rzędy wielkości
  z 8.12.2026: strumień pojazdów i komunikatów ~1 MB na dobę po spakowaniu (17,6 MB przed);
  strony Rozkładu7xp przechowywane treściowo — ta sama treść raz (1381 treści, 5,2 MB);
  archiwum RT ~12 MB na dobę przed spakowaniem (klasa C).
- **Przejęcie danych pierwszej implementacji.** Jej archiwum surowe (`surowe-zywe`,
  `surowe-rozklad`) jest wejściem tylko do odczytu, czytanym przez adapter zgodności (format
  z deduplikacją sięgającą poprzedniej doby); nowy pobieracz pisze do nowego katalogu,
  w formacie 1.0.0. Dotychczasowe wydania — 6 plików w repozytorium 14-200.pl i katalog wydań
  na produkcji — trafiają do archiwum wydań **przed pierwszą budową**, inaczej próg regresji
  nie ma bazy. Wpis indeksu niezgodny z plikiem (`2026-09-01-62b38ce967`) przejmujemy
  z adnotacją, nie poprawiamy.

### 13.3. Sieć i adresy

- Serwer nasłuchuje na adresie i porcie z `instance.json`. Jeden host publiczny obsługuje
  wszystkich przewoźników instancji; rozróżnia ich prefiks w serwerze, nie reguła pośrednika
  (dziś reguła `Host(dane.14-200.pl)` przechwytuje cały host, więc drugi przewoźnik „z tą samą
  regułą” by się z nią zderzył).
- Ruch wychodzący: pobieracze — tylko do adresów źródeł z profilu; serwer i budowa — żaden.
- Silnik tras pobiera rozkład i kanały z serwera instancji adresem wewnętrznym; w 14-200.pl
  znika zapasowy plik rozkładu (N6).
- `metrics` można ograniczyć do sieci wewnętrznej — decyduje instancja.

### 13.4. Zasoby i stan procesu

- Dzisiejsze limity pamięci — serwer 1 GiB, pobieracz 256 MiB, zadanie nocne 2 GiB — są
  wymaganiem; pamięć szczytową mierzymy na podglądzie i podajemy w issue.
- `status` odpowiada 200, dopóki proces działa, i podaje `ready` (wczytane wydanie, świeża
  migawka): kontrola zdrowia kontenera pyta o życie, monitoring — o gotowość.

### 13.5. Metryki i alarmy

Jeden cel zbierania na instancję: pobieracze i zadanie nocne zapisują swój stan w plikach,
a serwer wystawia wszystko pod `metrics`. Nazwy: prefiks `gtfs_`, etykieta `operator`, liczniki
z sufiksem `_total`, jednostki podstawowe (sekundy, bajty, ułamek).

| Metryka | Etykiety | Znaczenie |
| --- | --- | --- |
| `gtfs_build_info` | `operator`, `feed_version`, `publisher` | stała 1 |
| `gtfs_release_info` | `operator`, `release` | stała 1 — bieżące wydanie |
| `gtfs_gate_passed` | `operator` | 1 — ostatnia budowa przeszła bramkę, 0 — odrzucona |
| `gtfs_gate_findings` | `operator`, `severity` | błędy i ostrzeżenia ostatniej budowy |
| `gtfs_build_age_seconds` | `operator` | czas od końca ostatniej budowy, z dowolnym wynikiem |
| `gtfs_snapshot_age_seconds` | `operator` | czas od ostatniego udanego pobrania strumienia |
| `gtfs_source_requests_total` | `operator`, `source`, `result` | zapytania pobieraczy: `ok`, `error`, `timeout` |
| `gtfs_raw_archive_bytes`, `gtfs_raw_archive_last_write_age_seconds` | `operator`, `source` | archiwum surowe |
| `gtfs_vehicles` | `operator`, `state` | pojazdy w kanałach: `bound`, `unbound` |
| `gtfs_binding_vehicles` | `operator`, `level` | poziom wiązania: `1`, `2`, `3`, `none` |
| `gtfs_binding_conflicts_total` | `operator` | dwa pojazdy na jednym wykonaniu kursu |
| `gtfs_calendar_mismatch` | `operator` | 1 — typ dnia przewoźnika inny niż w wydaniu dla doby bieżącej |
| `gtfs_delay_seconds` | `operator`, `stat` | odchyłka floty: `median`, `p90`, `min`, `max` |
| `gtfs_punctuality_ratio` | `operator` | udział punktualnych przejazdów ostatniej zamkniętej doby |
| `gtfs_errors_total` | `component`, `kind` | każdy przechwycony błąd (NF5) |

| Alarm | Warunek |
| --- | --- |
| źródło milczy | `gtfs_snapshot_age_seconds` > 120 przez 5 min w godzinach kursowania z profilu |
| archiwum surowe stoi | `gtfs_raw_archive_last_write_age_seconds` > 300 w godzinach kursowania |
| bramka odrzuciła paczkę | `gtfs_gate_passed == 0` |
| budowa nie przeszła | `gtfs_build_age_seconds` > 26 h |
| wiązanie przybliżone | poziom 3 > 20% pojazdów przez 15 min |
| kalendarz niezgodny | `gtfs_calendar_mismatch == 1` |
| błędy przetwarzania | wzrost `gtfs_errors_total` |

Przeniesienie reguł i paneli z nazw `zkm_*` na `gtfs_*` jest częścią przełączenia (krok 15);
dotychczasowe panele używają 11 z 30 rodzin metryk.

### 13.6. Przełączenie — warunki

- równoległy przebieg bez drugiego pytającego (13.1);
- porównanie przed przełączeniem: zbiór `trip_id` nowej paczki równy zbiorowi w bieżącym
  wydaniu (krok 6) i kanały RT policzone z tej samej migawki przez obie instancje;
- serwer i silnik tras zmieniają wydanie razem: przełączenie serwera, a zaraz po nim
  przeładowanie silnika tras, bez czekania na 03:30;
- odwrót możliwy przez całą dobę przełączenia — dotychczasowy stos i jego dane zostają
  nietknięte, a archiwum surowe (dotychczasowe razem z nowym) nie ma przerwy dłuższej niż jeden
  cykl pobierania;
- przed przełączeniem: odbiorcy ścieżek wycofanych sprawdzeni w dziennikach dostępu (9.4).

## 14. Wymagania

### Funkcjonalne (F1–F10)

1. Rozkład obejmuje wszystkie kursy publikowane przez przewoźnika: zero odjazdów ze strony
   przewoźnika bez odpowiednika w paczce, zero nierozpoznanych odjazdów.
2. Każdy kurs ma kierunek, a gdy znany — numer kursu przewoźnika i brygadę.
3. Identyfikatory nie zmieniają się przy przebudowie, która ich nie dotyczy.
4. Dane bieżące wiążą się ze statycznym feedem po identyfikatorze kursu; poziom dopasowania
   jest publikowany.
5. Dowolny dzień da się przeliczyć od nowa z archiwum, bez sieci. Nic nie wygasa automatycznie.
6. Raport budowy powstaje przy każdej budowie, także odrzuconej, a raport niezgodności — przy
   każdym uruchomieniu uzgadniacza; oba są publiczne.
7. Każde opublikowane wydanie da się odtworzyć co do bajtu.
8. Zmiana schematu identyfikatorów jest ogłaszana w wersji feedu.
9. Budowa nie zmienia rejestrów — czyta je. Każda zmiana rejestru ma commit.
10. Nowy przewoźnik na tych samych systemach to nowy profil, bez zmiany kodu.

### Niefunkcjonalne (NF1–NF9)

1. Budowa nie zależy od działania innej naszej usługi w tym samym momencie i nie wychodzi do
   sieci; brak danych degraduje wynik, nie przerywa budowy — a bramka decyduje, czy wynik wolno
   wydać.
2. Źródła odpytujemy z odstępem, z pamięcią podręczną i z jednego procesu na źródło.
3. Surowe archiwum cudzych API zostaje u nas — publikujemy opracowanie, nie kopię.
4. Operacje administracyjne są domyślnie wyłączone; włączone wymagają tokenu z konfiguracji.
5. Każdy błąd przy przetwarzaniu jest liczony i widoczny (metryka albo raport) — wyjątek
   połknięty w `catch` zostawił w pierwszej implementacji pusty rejestr słupków na produkcji.
6. Pliki kontraktu (OpenAPI, schematy) są **parsowane** w testach, nie tylko przeszukiwane
   wzorcami — niepoprawny YAML zepsuł `/docs` na produkcji.
7. Ciężkie pliki publiczne powstają w budowie; żądanie bez uwierzytelnienia nie uruchamia
   kosztownego przeliczenia.
8. Żaden element nie usuwa plików z katalogów klas A–C — pierwsza implementacja kasowała dane
   w pięciu miejscach, m.in. surowy strumień po 180 dniach, ślady po 120 i archiwum
   punktualności po 60. Test: pełny cykl na katalogach testowych nie zmniejsza liczby plików
   w tych klasach.
9. Wynik nie zależy od strefy czasowej procesu (13.1).

### Poza zakresem

Sprzedaż i kontrola biletów. Dane osobowe kierowców — brygada to numer służby, nie osoba.
Prognozy ruchu wykraczające poza czasy przejazdu zmierzone na własnych śladach. Wyszukiwanie
połączeń — od tego jest silnik tras odbiorcy.

## 15. Plan wdrożenia

Kryteria sprawdza się **bez sieci**, na danych z archiwum, poleceniem wskazanym w issue
„Stan wdrożenia”. Liczby w nawiasach — Załącznik C.

| # | Krok | Kryterium odbioru |
| --- | --- | --- |
| 1 | **Szkielet, konfiguracja, biała marka** — struktura repozytorium, schematy trzech plików konfiguracji, profil `zkm-ilawa`, marka przykładowa | testy przechodzą bez sieci; test białej marki (12) przechodzi; błędna konfiguracja zatrzymuje start z komunikatem |
| 2 | **Archiwum surowe i pobieracze** — pobieracz systemu tablic (ciągły) i pobieracz Rozkładu7xp (w zadaniu nocnym), archiwum treściowe stron i samowystarczalnych plików dobowych strumienia, atomowa migawka, blokada jednego pisarza | każda odpowiedź, także nieudana, jest w archiwum; błąd źródła nie daje migawki ze starą treścią; drugi pisarz nie startuje; pobieracz nie importuje budowy, serwera ani rejestrów (test); archiwum dotychczasowej implementacji czyta się bez utraty — liczba dób i odczytów zgodna z plikami |
| 3 | **Adaptery i parsery** Rozkładu7xp i systemu tablic | testy na zapisanych stronach, w tym komórka minut z zagnieżdżonym `<span>`, encje, legenda, kraniec bez strony; liczba odjazdów odczytana z każdej strony `r7xp` równa liczbie policzonej niezależnie, prostym licznikiem tekstu |
| 4 | **Rejestry** — przeniesienie rejestrów ZKM Iława z 14-200.pl do formatu 1.0.0, ze schematami | każdy słupek z rozkładu jest w rejestrze i ma pozycję (102), sporne oznaczone (2); 27 wariantów przewoźnika z kierunkiem i flagą `podstawowy` (11 podstawowych), zakres 32–63 pusty; kalendarz ze stałym oknem i feriami ze źródłem; żaden rejestr nie zawiera wartości wyliczonych (schemat) |
| 5 | **Klucz kursu** | każdy kurs ma inny klucz (345 z 345); klucz odwraca się bez tabeli; dla każdego kursu ze strumienia w archiwum klucz z danych bieżących istnieje w paczce albo brak jest wypisany w raporcie (3 znane) |
| 6 | **Budowa** — składanie kursów według 7.2, kalendarz, pliki GTFS, przebiegi z rejestru, raport budowy | 345 kursów (R 202, S 89, N 54), każdy zgodny co do słupka ze swoim wariantem, `3_4_0` z 20 kursami i `3_5_0` z 9; zbiór `trip_id` **identyczny** jak w wydaniu `2026-09-01-74ef2fe432` z 14-200.pl, a każda różnica w `stop_times.txt` wobec niego wypisana z przyczyną; `timepoint=0` dokładnie przy słupkach wstawionych i dokładanych (4 + 1); dwie budowy z tych samych wejść — także z inną datą systemową i inną strefą procesu — dają identyczny plik; budowa przechodzi z odciętą siecią; usługa szkolna nie jeździ w dniach bez nauki (71 dni powszednich w oknie) |
| 7 | **Bramka jakości** — walidator, progi regresji, kontrola zewnętrzna, kolizje kluczy, metryki | paczka referencyjna: 0 błędów; kontrola zewnętrzna: **0 odjazdów urwanych** (5455 ze strony; 5358 zgodnych; 67 o ±1 min; 30 na bliźniaku); paczki celowo zepsute (usunięty kurs, −20% kursów, powtórzony słupek, kolizja kluczy, strona błędu z kodem 200, feed nieważny, istniejąca nazwa wydania z inną treścią) są odrzucane z właściwym powodem i widać to w `/metrics`; po odrzuceniu publiczne pliki wydania są bajt w bajt te same co przed budową |
| 8 | **Wydania i archiwum wydań** | nazwa `<początek ważności>-<skrót>`; ta sama treść nie tworzy nowego wpisu; wydanie niezmienne; skasowanie katalogu wyników nie rusza wydań ani bazy progu regresji (test) |
| 9 | **Serwer: rdzeń i czas rzeczywisty** — paczka, wydania, kanały GTFS-RT z migawki pobieracza, wiązanie, archiwum RT, dziennik obserwacji, punktualność | serwer nie otwiera połączeń do źródeł (test); każdy `trip_id` w `trip-updates` istnieje w bieżącym wydaniu (100%) i każdy `TripUpdate` ma co najmniej jeden `StopTimeUpdate`; kanały dekoduje niezależny dekoder z `gtfs-realtime.proto`; poziom wiązania w metryce i w archiwum RT; przypadki z 6.7 (kurs po północy, powtórzony numer zadania, dwa pojazdy na jednym kursie, remis na poziomie 3) mają testy, a na archiwum strumienia z 7–8.12 liczba wiązań na każdym poziomie jest podana; pojazd znika 120 s po swoim odczycie, a przy zatrzymanym pobieraczu kanały pustoszeją w ≤ 120 s i rośnie `gtfs_snapshot_age_seconds` |
| 10 | **Nakładki** — SIRI-Lite, NeTEx, TIDES, GeoJSON, własne API, OpenAPI, portal danych | wyłączenie SIRI-Lite i NeTEx nie zmienia rdzenia (identyczna paczka i kanały); NeTEx i TIDES zamkniętych dni powstają w budowie i są odtwarzalne co do bajtu; `openapi.yaml` parsuje się w teście i `/docs` pokazuje wszystkie ścieżki; własne API nie zawiera niczego, co da się wyprowadzić z GTFS, poza widokiem `v1/vehicles` (N13), który test porównuje z kanałami pole po polu; NeTEx bez odwołań do obiektów niezdefiniowanych |
| 11 | **Zgodność adresów** — warstwa zgodności dla ścieżek dotychczasowej produkcji | każda ścieżka z dotychczasowego `openapi.yaml` i każdy alias z 9.4 odpowiada zgodnie z tabelą (lista w teście): ścieżka 1.0.0 pod tym samym adresem, z nazwami pól według 9.2, ścieżka wycofywana z `Deprecation`, `Sunset` i `Link` do następcy, ścieżka wycofana — 410 z `Link`, alias — 308; strona `/komunikacja/` z `main` 14-200.pl działa na instancji bez zmian |
| 12 | **Dziennik obserwacji → migawka kursów** — uzgadniacz czyta dziennik i proponuje brygady i numery kursów; przebiegi pod uzgadniaczem; raport niezgodności | bez `--apply` uzgadniacz nie zmienia plików; propozycja brygady tylko po progu (8.4), sprzeczność → `tylko-człowiek`; po zapisie każdy kurs z potwierdzoną brygadą ma ją w `block_id`, a paczka dalej jest deterministyczna; zmiana wycinka OSM daje raport różnic, a nie nową geometrię |
| 13 | **Odtwarzacz historii** | dowolny dzień z archiwum przelicza się bez sieci, z rozkładem z tego samego dnia; dwa przebiegi dają identyczny wynik; archiwum RT i dziennik z odtworzenia są równe zapisanym na bieżąco |
| 14 | **Instancja 14-200.pl** (zmiany w repozytorium 14-200.pl) — konfiguracja wydawcy i instancji; MOTIS bierze rozkład i kanały RT tylko z instancji; strona `/komunikacja/` na nowych ścieżkach (rejestr wariantów, pozycje pojazdów) | na podglądzie: liczby kursów linii pokazane przez stronę równe liczbom w paczce dla każdego kierunku i typu dnia (linia 3: 36/21/13 do Dworcowej, 20/13/8 do Księżnej Dobrawy, 17/8/5 do Nowej Wsi); każdy słupek osobną kropką z własną tablicą; autobusy na żywo z naszego kanału |
| 15 | **Uruchomienie na infrastrukturze** według sekcji 13 i planu `docs/uruchomienie.md` uzgodnionego z opiekunem infrastruktury — równoległy przebieg, porównanie, jednoczesne przełączenie serwera i MOTIS-a | na adresie publicznym: sprawdzenia gotowości do zgłoszenia 11 z 11, bramka w `/metrics` przepuszcza wydanie, `trip_id` w MOTIS-ie i w paczce z tego samego wydania; archiwum surowe ciągłe w dobie przełączenia; po przełączeniu z 14-200.pl usunięty dawny kod (sekcja 2) |
| 16 | **Zgłoszenie do Transitous i Mobility Database** | walidator MobilityData: 0 błędów klasy `ERROR`, raport dołączony do materiałów; zgłoszenie wysyła Marcin — program przygotowuje materiały i sprawdza gotowość, nie zgłasza |
| 17 | **Pismo dla przewoźnika** | każdy punkt sekcji 16 ma liczbę z pomiaru i test odbiorowy, wygenerowane z danych profilu i raportów |

Kolejność, która jest celowa:

- **klucz przed rejestrem kursów** (5 przed 12) — rejestr jest kluczowany kluczem;
- **rdzeń przed nakładkami** (6–9 przed 10) — nakładki są wyprowadzane z rdzenia;
- **przełączenie atomowe** (15) — serwer i silnik tras zmieniają wydanie razem, inaczej
  `trip_id` w kanale RT nie pasują do rozkładu u odbiorcy;
- **serwer danych przed stroną** (15 przed wdrożeniem zmian strony z 14) — w pierwszej
  implementacji strona trafiła na Vercela przed serwerem i dostawała 404;
- **raport budowy osobno od raportu uzgadniacza** — pierwszy powstaje przy każdej budowie
  z tego, co budowa widzi; drugi wymaga wyjścia do źródeł i jest uruchamiany na żądanie.

### 15.1. Noc z 8 na 9.12.2026 — co ma być rano

- **Kroki 1–11 i 13** zaimplementowane w zkm-ilawa-gtfs, z testami, odebrane na danych z archiwum
  na `canopus` (liczby i polecenia w issue „Stan wdrożenia”).
- **Krok 12** zaimplementowany i przeliczony na archiwum z 7–8.12 (dwie doby typu `R`) —
  liczba kursów, które przeszły próg pewności, wynika z danych i tak zostanie podana.
- **Krok 14 jako podgląd** na `canopus`: instancja z marką 14-200.pl, lokalny MOTIS z paczką
  i kanałami z instancji, strona `/komunikacja/` z gałęzi roboczej 14-200.pl. Adresy przez
  Tailscale (`100.75.245.126`) i `canopus`. Pobieracz strumienia na podglądzie pyta co 15 s,
  żeby nie dokładać systemowi tablic pełnego drugiego obciążenia.
- **Krok 15 jako projekt dokumentu** `docs/uruchomienie.md`: wymagania z sekcji 13 przełożone
  na blade'y — bez zmian na hostach. Uzgodnienie z Idmonem dopiero na polecenie Marcina.
- **Kroki 16–17** nie są w zakresie nocy.
- Bez PR-ów i bez wypychania gałęzi przed akceptacją podglądu; po akceptacji — jedna gałąź
  i jeden PR w zkm-ilawa-gtfs oraz jeden w 14-200.pl. Merge należy do Marcina.
- Odchylenia od specyfikacji (sekcja 0) — jako lista pytań w issue, nie jako zmiany kodu
  wbrew regule.

## 16. Czego potrzebujemy od przewoźnika

Przewoźnik raz wygenerował poprawny GTFS, więc nie prosimy o nowy system, tylko o regularne
publikowanie tego, co jego systemy już umieją wyprodukować:

1. **GTFS Schedule** pod stałym adresem, bez rejestracji, aktualizowany przy każdej zmianie
   rozkładu, z `shapes.txt`, `feed_info.txt` i kolorami linii.
2. **GTFS Realtime** — pozycje pojazdów i opóźnienia, powiązane **tymi samymi** identyfikatorami
   kursów.
3. **Stałość identyfikatorów** między wydaniami.
4. **Rejestr słupków** ze współrzędnymi zmierzonymi w terenie.
5. **Jawna, otwarta licencja** — CC0 1.0 albo CC BY 4.0 — w `feed_info.txt` i na stronie.

Każdy punkt ma w piśmie dla przewoźnika liczbę z naszego pomiaru i test odbiorowy
(`docs/przewoznik.md`, szablon z danymi z profilu).

**Podstawa prawna.** Rozporządzenie delegowane Komisji (UE) **2017/1926** (MMTIS), zmienione
rozporządzeniem **2024/490**, oraz ustawa z 11 sierpnia 2021 r. o otwartych danych i ponownym
wykorzystywaniu informacji sektora publicznego. **Nie** powołujemy się na rozporządzenie
wykonawcze (UE) 2023/138: jego kategoria „mobilność” obejmuje sieci transportowe w rozumieniu
INSPIRE, a nie rozkłady jazdy.

## 17. Decyzje

Każda decyzja ma datę i powód; bez powodu późniejszy czytelnik odtworzy obalone założenie.
Kolumna „skąd”: numer wersji dokumentu w 14-200.pl albo 1.0.0 dla decyzji nowych.

| Data | Skąd | Decyzja | Powód |
| --- | --- | --- | --- |
| 7.12.2026 | 5.0.0 | słupki dopasowywane po numerze, nigdy po nazwie | 51 ze 101 słupków wisiało na złym obiekcie |
| 8.12.2026 | 5.0.0 | kolejność źródeł pozycji: oficjalny GTFS → system tablic → Rozkład7xp; OSM jako kontrola | trzy systemy przewoźnika to jedno źródło, nie trzy głosy |
| 8.12.2026 | 5.0.0 | rozbieżność pozycji > 100 m nie jest rozstrzygana automatycznie; pozycja zostaje, wpis `sporny` | jedno ze źródeł się myli, nie wiemy które; „nie zgadujemy” ma mieć skutek w pliku |
| 8.12.2026 | 5.0.0 | rejestry jako pliki wersjonowane; uzgadnianie poza budową | przystanki nie przesuwają się same, zmiana ma być widoczna w historii |
| 8.12.2026 | 5.0.0 | `trip_id` = nasz klucz kursu, numer przewoźnika zawsze obok | klucz istnieje dla 100% kursów, niesie cechy kursu i przetrwa przejście na feed przewoźnika |
| 8.12.2026 | 5.0.0 | klucz kwalifikowany *codespace* poza feedem, w środku bez przedrostka | globalnego rejestru kursów nie ma; GTFS wymaga jednoznaczności tylko w zbiorze |
| 8.12.2026 | 5.0.0 | klucz jako odwracalny zapis cech kursu, nie skrót i nie licznik | musi dać się policzyć niezależnie po stronie rozkładu i danych bieżących |
| 8.12.2026 | 5.0.0 | brygada w `block_id` | standardowe pole, tak robi oficjalny feed |
| 8.12.2026 | 5.0.0 | rdzeń to GTFS + GTFS-RT; własne API tylko na to, czego GTFS nie wyraża | jedno źródło prawdy zamiast równoległych interfejsów |
| 8.12.2026 | 5.0.0 | SIRI-Lite i NeTEx jako moduły odtwarzalne z historii | nie mogą wpływać na rdzeń |
| 8.12.2026 | 5.0.0 | publiczne archiwum wydań GTFS i RT | odtwarzalność tego, co naprawdę opublikowaliśmy |
| 8.12.2026 | 5.0.0 | oficjalny GTFS przewoźnika tylko do zasiewu, nie w repozytorium | to jego dane, a repozytorium jest publiczne |
| 8.12.2026 | 5.0.0 | kierunek z ostatniej cyfry identyfikatora wariantu, `KierAB` jako kontrola | tę cyfrę raportuje pojazd; 321 z 329 zgodnych, reszta to sprzeczność u przewoźnika |
| 8.12.2026 | 5.0.0 | wariant podstawowy wyznaczamy sami | flaga `main` wyzerowana na wszystkich 27 wariantach |
| 8.12.2026 | 5.0.0 | **ciąg słupków kursu z rejestru wariantów, godziny z Rozkładu7xp** | 12 wzorców na 27 wariantów, niewidoczne krańce, mylone bliźniaki; po zmianie 345/345 zgodnych z wariantem |
| 8.12.2026 | 5.0.0 | kurs będący ciągiem innego o tych samych godzinach to ten sam przejazd | 6 przejazdów liczonych dwa razy |
| 8.12.2026 | 5.0.0 | kraniec dokładany z rejestru, kurs skrócony od środka nie wydłużany | z krańca nikt nie odjeżdża, więc strony go nie pokazują — ale kurs tam dojeżdża |
| 8.12.2026 | 5.0.0 | nowy słupek spoza zasiewu z systemu tablic, po prostokącie z profilu | kraniec linii 5 (`082-00`) istnieje tylko tam |
| 8.12.2026 | 5.0.0 | `feed_version` ze skrótu wejść, stała kolejność, stały znacznik czasu | bez tego „co do bajtu” byłoby hasłem |
| 8.12.2026 | 5.0.0 | reprezentantem linii jest wariant podstawowy z rejestru | katalog z okna czasowego pokazywał linie urwane |
| 8.12.2026 | 5.1.0 | walidator i próg regresji 15% przed wydaniem; odrzucona paczka odłożona do wglądu | bramka od razu złapała powtórzony słupek w `3_5_0` |
| 8.12.2026 | 7.0.0 | kalendarz jako rejestr, stałe okno ważności, ferie ręcznie | usługa szkolna jeździła w ferie; nowe wydanie co noc |
| 8.12.2026 | 7.1.0 | jeden pisarz archiwum strumienia | dopisanie > 4 KiB nie jest atomowe, a odczyt pomija zepsute wiersze bez słowa |
| 8.12.2026 | 7.1.0 | archiwum wydań poza katalogiem wyników budowy | nieodtwarzalne i jest bazą progu regresji |
| 8.12.2026 | 7.1.0 | archiwum RT odtwarzalne z surowego, poza kopiami | powstaje tym samym algorytmem z zapisanych odczytów |
| 8.12.2026 | 7.1.0 | NeTEx i TIDES zamkniętych dni składa budowa | odtwarzalność co do bajtu; koniec wzmacniacza na publicznej ścieżce |
| 8.12.2026 | 7.1.0 | wynik bramki w `/metrics` | odrzucona paczka nie wygląda na awarię |
| 8.12.2026 | 7.2.0 | kontrola paczki wobec rozkładów przystankowych ze strony przewoźnika | raport pokrycia budowy mierzy własną robotę |
| 8.12.2026 | 7.2.0 | `trip_headsign` bez numeru słupka | puste sekcje kierunku u odbiorcy |
| 8.12.2026 | 7.3.0 | każdy słupek osobno | scalanie przesuwało punkt na środek ulicy i mieszało kierunki |
| 8.12.2026 | Marcin | przebiegi aktualizuje uzgadniacz; walidator MobilityData jednorazowo; próg brygady: 2 doby tego samego typu, 0 sprzeczności | decyzje do planu kolejnej iteracji (#45) |
| 8.12.2026 | 1.0.0 | biała marka: produkt ztm-gtfs, instancja z marką w 14-200.pl, profile przewoźników w ztm-gtfs | decyzja Marcina o podziale; dane przewoźnika nie należą do wydawcy |
| 8.12.2026 | 1.0.0 | dokument zmienia tylko Marcin; odchylenie to pytanie | sekcja 0 |
| 8.12.2026 | 1.0.0 | kontrola zewnętrzna i kolizja kluczy jako warunki bramki | „ostateczny test”; założenia mają mieć skutek w pliku |
| 8.12.2026 | 1.0.0 | serwer nie odpytuje źródła; MOTIS bez zapasowego pliku rozkładu | jeden pytający; `trip_id` w rozkładzie i w RT z jednego wydania |
| 8.12.2026 | 1.0.0 | nazwy neutralne (`operator_trip_id`, `ztm_*`, `ZTM_*`), kod po angielsku, dokumentacja po polsku | produkt nie zna nazw przewoźników; słownik standardów jest angielski |
| 8.12.2026 | 1.0.0 | `v1/vehicles` jako widok wyprowadzony z rdzenia, sprawdzany testem równości | strona potrzebuje pozycji GPS, a silnik tras ich nie oddaje |
| 8.12.2026 | 1.0.0 | 410 dla `/ilsip/pass/*` i `/gtfs/compare.json` | pierwsza podaje wartości inne niż oryginał, druga porównuje z rozkładem, którego już nie ma |
| 8.12.2026 | 1.0.0 | czas życia ramki 120 s liczony do chwili bieżącej | 99,98% odczytów jest młodszych; awaria źródła daje puste kanały, a nie pojazdy-widma |
| 8.12.2026 | 1.0.0 | `trip-updates` z odchyłki pojazdu, zawsze z `StopTimeUpdate`; bez prognoz z obiegu słupków | wymóg GTFS-RT; prognozy z obiegu były rzadkie i kosztowały zapytania |
| 8.12.2026 | 1.0.0 | ścieżki i pola własnego API po angielsku, polskie ścieżki wycofywane | produkt dla wielu wydawców; spójność z kodem i standardami |
| 8.12.2026 | 1.0.0 | `timepoint=0` przy godzinach wyliczonych | odbiorca odróżnia godzinę rozkładową od wyliczonej |
| 8.12.2026 | 1.0.0 | wiązanie: usługa aktywna na każdym poziomie, poziom 3 tylko jednoznaczny, doba według bliższego startu, jedno wykonanie — jeden pojazd | błędy pierwszej implementacji: kursy po północy, brak sprawdzenia usługi, punktacja remisów |
| 8.12.2026 | 1.0.0 | jeden pobieracz systemu tablic także dla rejestrów i odjazdów | zasada 9 dosłownie: jeden pytający na źródło |
| 8.12.2026 | 1.0.0 | nazwa wydania ze skrótu gotowej paczki, zakaz nadpisania, ważność feedu w bramce | nadpisane wydanie `2026-09-01-62b38ce967` |
| 29.12.2026 | 1.0.0 | nazwa projektu `zkm-ilawa-gtfs` zamiast `ztm-gtfs`, polecenie `zkm`; metryki `gtfs_*`, zmienne `GTFS_*`; reguły bez zmian | decyzja Marcina o nazwie; „ZTM” to skrót z innych miast. Przedrostki w kodzie zostają neutralne (zasada 13), a `zkm_*` ma już pierwsza implementacja |
| 30.12.2026 | 1.0.0 | nazwy pól własnego API: jedna rzecz ma jedną nazwę (GTFS, GTFS-RT, TIDES, dopiero potem własna), a ta sama nazwa wszędzie ten sam typ danych (9.2) | decyzja Marcina; odbiorca nie musi tłumaczyć nazw między paczką, kanałami na żywo i API ani zgadywać typu |

## 18. Historia wersji

| Wersja | Data | Zmiana |
| --- | --- | --- |
| 1.0.0 | 8.12.2026 | Pierwsza wersja specyfikacji ztm-gtfs: reguły 5.0.0 z 14-200.pl, ocenione zmiany z 5.1.0–7.3.1 i z kodu pierwszej implementacji (Załącznik A), decyzje Marcina z 8.12.2026, podział na produkt „white-label” i instancję 14-200.pl, zasady zmiany dokumentu; nowe reguły N1–N21 do akceptacji. Zmiana wchodzi w życie z merge'em PR-a przez Marcina |

---

## Załącznik A. Pochodzenie reguł: co z 5.1.0–7.3.1 i z kodu wchodzi do 1.0.0

Podstawa (sekcje 1–16) to 5.0.0. Poniżej wszystko, co powstało później albo jest nowe,
z oceną. **N** = nowe w 1.0.0, do świadomej akceptacji.

### Zmiany z wersji 5.1.0–7.3.1 i z decyzji wdrożeniowych

| Skąd | Zmiana | W 1.0.0 | Gdzie |
| --- | --- | --- | --- |
| 5.1.0 | walidator GTFS w bramce (spójność, czasy, kolejność, prostokąt, kalendarz, kursy < 2 odjazdów) | przyjęte; dołożone kolizje kluczy i powtórzony słupek | 10.1 |
| 5.1.0 | postój wyrównawczy przy powtórzonym słupku | przyjęte (reguła była w 5.0.0, wdrożenie w 5.1.0) | 7.2 |
| 5.1.0 | archiwum wydań i dobowe archiwum RT | przyjęte (wymagane już w 5.0.0) | 10.3 |
| 5.1.0 | pewność przy propozycjach uzgadniacza | przyjęte | 8.5 |
| 5.1.0 | `Deprecation` i `Sunset: 2027-06-30` na `/v1/*` | przyjęte jako warstwa zgodności — data już ogłoszona publicznie | 9 |
| 6.0.0 | pobieracz osobnym programem, tylko do archiwum | przyjęte | 5 |
| 6.0.0 | przebiegi jako wersjonowany artefakt rejestru z odciskiem OSM | przyjęte (5.0.0) + decyzja z 8.12: aktualizuje uzgadniacz | 8.2 |
| 6.0.0 | odtworzenie dnia bierze rozkład z tego samego dnia | przyjęte | 15 |
| 6.0.0 | zgłoszenie do katalogów przygotowuje program, wysyła człowiek | przyjęte | 15 |
| 6.0.0 | SIRI-Lite i NeTEx wyłączalne konfiguracją | przyjęte | 9 |
| 6.1.0 | dokument bez stanu wdrożenia | przyjęte i wzmocnione | 0 |
| 7.0.0 | rejestr kalendarza: usługa szkolna, stałe okno ważności, ferie ręcznie | przyjęte | 8.3 |
| 7.1.0 | jeden pisarz archiwum strumienia | przyjęte i rozszerzone: także **jeden pytający** — serwer w ogóle nie odpytuje źródła (w 7.1.0 pytał rzadziej, co 16 s) | 3, 5 |
| 7.1.0 | archiwum wydań poza katalogiem wyników | przyjęte | 10.3 |
| 7.1.0 | archiwum RT odtwarzalne z surowego | przyjęte | 10.3 |
| 7.1.0 | NeTEx i TIDES zamkniętych dni składa budowa | przyjęte | 10.2 |
| 7.1.0 | wynik bramki w `/metrics` | przyjęte, z prefiksem produktu (N2) | 10.1, 13 |
| 7.2.0 | kontrola paczki wobec rozkładów przystankowych ze strony | przyjęte i **wzmocnione: warunek bramki** (N7) | 10.1 |
| 7.2.0 | `trip_headsign` bez numeru słupka | przyjęte | 7.2 |
| 7.2.0 | tablica zawęża odpowiedź silnika tras do klikniętego słupka | przeniesione: wymaganie dla strony w 14-200.pl | 9 |
| 7.3.0 | każdy słupek osobno | przyjęte jako zasada 12 dla danych i API; widok mapy — strona 14-200.pl | 3 |
| 7.3.1 | kryterium jako warunek z liczbą w nawiasie | przyjęte | 0 |
| wdrożenie 5.x | `pickup_type=1` na ostatnim, `drop_off_type=1` na pierwszym słupku | przyjęte | 7.2 |
| wdrożenie 5.x | tablica dzielona po kierunku, nie po słupku | **odrzucone** — zastąpione przez „każdy słupek osobno” (7.3.0) | — |
| wdrożenie 5.x | `ZKM_SUROWE_ZYWE_PISZ=0`, serwer pytający co 16 s | **odrzucone** — zbędne, gdy serwer nie pyta źródła | — |
| wdrożenie 5.x | zapasowy adres rozkładu dla MOTIS w 14-200.pl (`/komunikacja/dane/gtfs-ilawa.zip`) i dane generowane commitowane do repozytorium strony | **odrzucone** (N6) — rozkład i kanał RT z jednego serwera, inaczej `trip_id` mogą pochodzić z dwóch różnych wydań | 9 |
| 5.0.0 | „uzgadnianie kursów wpięte w budowę” (`uzgodnij-kursy.mjs`) | **doprecyzowane nazewniczo**: budowa *składa* kursy według reguł z rejestru wariantów (deterministycznie, bez porównywania źródeł); *uzgadniacz* porównuje źródła i proponuje zmiany rejestrów. Dwie różne rzeczy, dwie nazwy | 7.2, 8.5 |

### Z kodu pierwszej implementacji (`main` @ `e933674`)

| Co | W 1.0.0 | Gdzie |
| --- | --- | --- |
| trzystopniowe wiązanie pojazdu z kursem | przyjęte z doprecyzowaniem (N19) | 6.7 |
| reguły składania: fragmenty ±1 min, wybór wariantu, słupek wstawiany w środku, godzina krańca z mediany przejazdu | przyjęte jako reguły 3 i 9–11, z `timepoint=0` (N18) | 7.2 |
| rozkład „wyuczony” z obserwacji jako zapasowy `gtfs/static.zip` | **odrzucone** — omijał bramkę | 9.3 |
| deskryptor zapasowy `R-1998` z `UNSCHEDULED` | **odrzucone** — identyfikatory spoza feedu | 6.7 |
| prognozy przystankowe z obiegu `departures/nearest` | **odrzucone** (N16) | 11.4 |
| archiwum punktualności z przerzedzonych obserwacji, zakres jako średnia median | **zastąpione** przejazdami przez słupek z archiwum RT | 11.8 |
| `/ilsip/pass/*`, `/api/*`, `compare.json`, `learned.zip` | **wycofane** (N14) | 9.4 |
| retencja: strumień 180 dni, ślady 120, punktualność 60 | **odrzucone** — zasada 7 | NF8 |
| odpowiedź z pamięci podręcznej jako udane pobranie | **odrzucone** | 4.2, 11.2 |
| marka z dwóch wariantów wpisanych w kod, licencja w kodzie | **odrzucone** — konfiguracja wydawcy | 12 |
| 30 rodzin metryk `zkm_*`, liczniki `_razem` | zastąpione (N2) | 13.5 |
| dwa procesy pytające system tablic (strumień, rejestry) | połączone w jeden (N20) | 4.2, 13.1 |

### Decyzje Marcina z 8.12.2026

| Decyzja | Gdzie |
| --- | --- |
| przebiegi aktualizuje uzgadniacz; kryterium kroku bez zmian | 8.2 |
| walidator MobilityData raz, w kontenerze albo `nix shell`, bez stałej instalacji Javy | 10.1 |
| próg pewności brygady: dwie doby tego samego typu dnia, zero sprzeczności | 8.4 |
| „ostateczny test: wynik procesu powinien pokrywać się z rozkładem na stronie” | 10.1 |
| każdy słupek pokazywany osobno, odjazdy niezależnie od strony | 3 |
| podział: zkm-ilawa-gtfs (white-label) / 14-200.pl (MOTIS, strona, instancja z marką) | 2 |

### Nowe w 1.0.0 — do świadomej akceptacji

| # | Co | Dlaczego |
| --- | --- | --- |
| N1 | Sekcja 0: dokument zmienia tylko Marcin; odchylenie to pytanie w issue | 5.0.0 → 7.3.1 bez decyzji Marcina |
| N2 | Nazwy neutralne dla białej marki: `operator_trip_id` zamiast `zkm_course_id`, metryki `gtfs_*` z etykietą `operator`, sufiksem `_total` i jednostkami podstawowymi zamiast `zkm_*`, zmienne środowiskowe `GTFS_*` | produkt nie zna nazw przewoźników; reguły alertów i panele w `infrastruktura` trzeba przenieść (13.5) |
| N3 | Serwer nie odpytuje źródła; RT z atomowej migawki pobieracza | jeden pytający, stałe obciążenie źródła |
| N4 | Profile przewoźników z rejestrami w zkm-ilawa-gtfs, nie w instancji | dane przewoźnika, nie wydawcy; zmiana rejestru nie buduje strony na Vercelu |
| N5 | Kod, nazwy plików i zmienne po angielsku; dokumentacja, raporty i teksty dla ludzi po polsku | słownik standardów (GTFS, SIRI, NeTEx) jest angielski — tłumaczenie `kurs`/`trip` w dwie strony rodziło pomyłki |
| N6 | MOTIS bierze rozkład i kanał RT wyłącznie z instancji zkm-ilawa-gtfs; brak zapasowego pliku w 14-200.pl | jedna paczka = jedne `trip_id` w rozkładzie i w RT |
| N7 | Kontrola zewnętrzna jest warunkiem bramki: urwany odjazd blokuje wydanie | „ostateczny test” Marcina; parser gubiący co trzeci odjazd przechodził własny raport pokrycia |
| N8 | Kolizja kluczy kursów blokuje wydanie | założenie o braku kursów bisowych ma mieć skutek w pliku, nie tylko w tekście |
| N9 | `feed_info.txt` i `attributions.txt`: wydawca jako producent opracowania, przewoźnik jako operator; dopisek „zestawienie nieoficjalne” z konfiguracji wydawcy | standardowy sposób rozdzielenia wydawcy i przewoźnika w GTFS |
| N10 | Rejestry bez wartości wyliczonych (zasada 2) | nieaktualny licznik dał fałszywy wniosek o `3_4_0` |
| N11 | Ślady GPS nigdy nie wyznaczają godzin, ciągu słupków ani pozycji w feedzie (zasada 6) | doprecyzowanie po pytaniu Marcina z 8.12 („czy kapujesz dane GPS do słupków?”) |
| N12 | Ścieżki rdzenia według 5.0.0 (`netex.zip`, `history/<data>/tides.zip`), ścieżki z wdrożenia 5.x–7.x jako warstwa zgodności | 5.0.0 jest podstawą; adresy już opublikowane nie mogą zniknąć bez zapowiedzi |
| N13 | `v1/vehicles` zostaje jako widok wyprowadzony z rdzenia, sprawdzany testem równości z kanałami — wbrew literze 5.0.0 („co wyprowadzalne z GTFS, nie należy do API”) | strona potrzebuje pozycji GPS, a silnik tras ich nie oddaje |
| N14 | `/ilsip/pass/*` i `/gtfs/compare.json` (a także nieudokumentowane `learned.zip`, `report.json`, `stops.json`, `stops.csv`, `/api/*`) odpowiadają 410 od dnia przełączenia, bez okresu wycofywania | błędny kontrakt i dane, których w 1.0.0 nie ma; odbiorców sprawdzamy w dziennikach przed przełączeniem |
| N15 | Czas życia ramki pojazdu 120 s od jego odczytu do chwili bieżącej; martwa migawka = puste kanały | 5.0.0 wymagała czasu życia bez liczby; pomiar z 8.12 |
| N16 | `trip-updates` wyłącznie z odchyłki pojazdu, zawsze z `StopTimeUpdate`; bez prognoz przystankowych z `departures/nearest` | wymóg GTFS-RT; prognozy z obiegu słupków były rzadkie i kosztowały zapytania |
| N17 | Ścieżki i pola własnego API po angielsku, jedna nazwa i jeden typ na pole (9.2) (`v1/variants`, `v1/trip-register`, `reports/*`); `/v1/warianty` i `/v1/kursy` wycofywane | produkt dla wielu wydawców; spójność z kodem i słownikiem standardów |
| N18 | `timepoint=0` przy godzinach wyliczonych (słupki wstawione, dokładane krańce) | odbiorca odróżnia godzinę rozkładową od wyliczonej |
| N19 | Wiązanie doprecyzowane (6.7): usługa aktywna na każdym poziomie, poziom 3 tylko jednoznaczny, doba według bliższego startu, jedno wykonanie — jeden pojazd, brak wiązania bez `UNSCHEDULED` | każdy z tych punktów był błędem pierwszej implementacji |
| N20 | Jeden pobieracz systemu tablic — strumień, komunikaty, rejestry i odjazdy; dotychczas dwa procesy pytały to samo źródło | zasada 9 dosłownie |
| N21 | Nazwa wydania ze skrótu gotowej paczki, zakaz nadpisania pliku; bramka sprawdza ważność feedu i `feed_info.txt` | nadpisane wydanie `2026-09-01-62b38ce967` |

## Załącznik B. Lekcje z pierwszej implementacji

Każda lekcja ma w 1.0.0 regułę, która jej zapobiega.

| Co się stało | Skutek | Reguła |
| --- | --- | --- |
| dokument zmieniany w trakcie implementacji: 5.0.0 → 7.3.1 w jeden wieczór | implementacja goniła własną specyfikację, „kręcimy się w kółko” | sekcja 0, pkt 1–2 |
| raport „plan wykonany” odhaczył kroki 4, 5 i 9, których kryteria nie były spełnione | korekta raportów po merge'u | sekcja 0, pkt 4 |
| kryteria odbioru zostały przy liczbach sprzed reguły 5.0.0 | kroki odbierane wobec warunków, które już nie obowiązywały | sekcja 0, pkt 3 |
| zmergowane uznane za wdrożone; frontend z #44 na Vercelu pytał serwer sprzed #44 | 404 z `/v1/warianty`, katalog linii na starym mechanizmie | sekcja 0, pkt 4; 15 (kolejność przełączenia) |
| gotowość do zgłoszenia mierzona na podglądzie (11/11), a na adresie publicznym było 9/11 | fałszywa gotowość | sekcja 0, pkt 4 |
| parser tablicy ciął komórkę minut na pierwszym zagnieżdżonym `</span>` | co trzeci odjazd gubiony bez śladu (13 z 36 na jednej tablicy), a raport pokrycia porównywał się z tą samą okrojoną listą | zasada 11; 10.1 (N7) |
| kursy odtwarzane z rozkładów przystankowych | krańce niewidoczne, mylone słupki bliźniacze, 6 przejazdów liczonych dwa razy — linia 2 z dwoma przystankami, linia 5 kończąca się na Smolkach | 7.2 |
| licznik kursów w rejestrze wariantów | fałszywy wniosek „`3_4_0` bez kursów” w raportach i w piśmie dla przewoźnika | zasada 2 (N10) |
| okno ważności liczone od dnia budowy | nowe wydanie każdej nocy bez zmiany rozkładu | 8.3, 10.2 |
| usługa szkolna bez wyjątków | 23 kursy szkolne jeździły w feedzie w ferie i w wakacje | 8.3 |
| archiwum wydań w katalogu opisanym jako „wolno skasować”, wykluczonym z kopii | po utracie — brak bazy progu regresji, publikacja czegokolwiek | 10.3 |
| dwa procesy dopisujące do archiwum strumienia i dwa odpytujące źródło | ryzyko cichej utraty wierszy, podwojony ruch do systemu gminnego | zasada 9; sekcja 5 |
| NeTEx składany na każde żądanie | publiczny, tani wzmacniacz obciążenia | 10.2, NF7 |
| `ReferenceError` połknięty w `catch` | pusty rejestr słupków na produkcji, bez sygnału | NF5 |
| `openapi.yaml` sprawdzany tylko wzorcami tekstu | `/docs` nie działało na produkcji | NF6 |
| katalog linii z pierwszego kursu w oknie czasowym | linie wyglądały na urwane zależnie od godziny | 9.2 (rejestr wariantów w API) |
| `trip_headsign` z numerem słupka | puste sekcje kierunków na stronie | 7.2 |
| silnik tras scala przystanki po nazwie, bez względu na odległość | jeden słupek pokazywał odjazdy w obie strony | zasada 12; 9.5 |
| MOTIS odrzuca pozycje pojazdów bez aktualizacji kursu i nie oddaje pozycji | „pozycje z silnika tras” to interpolacja, nie GPS | 9.5, 11 |
| zapasowy adres rozkładu z nowymi kluczami przy starym kanale RT | ryzyko zerwania wiązania przy imporcie | N6 |
| kontrola sprawdzała paczkę, a nie to, co rysuje strona (linia 3: 1 kurs zamiast 36) | błąd strony przeszedł wszystkie testy danych | 15 (odbiór instancji obejmuje stronę) |
| wersja feedu liczona bez `feed_info.txt` i README | późniejsza budowa nadpisała wydanie inną treścią pod tą samą nazwą | 10.3 (N21) |
| indeks ciągów słupków zwijał powtórzenia | `3_4_0` i `3_5_0` zlały się w jeden wpis: fałszywe „0 kursów” i propozycja wyłączenia wariantu | 7.2 (reguła 9) |
| odpowiedź z pamięci podręcznej zwracana jako udane pobranie | przy awarii źródła pojazdy-widma w kanałach i milczący alarm | 4.2, 11.2 |
| tekst komunikatu przekazany koderowi protobuf jako obiekt | „[object Object]” w `alerts.pb` | 11.5 |
| `TripUpdate` bez `StopTimeUpdate`, deskryptor `UNSCHEDULED` z identyfikatorami spoza feedu | kanał niezgodny ze specyfikacją GTFS-RT | 6.7, 11.4 |
| skrypty zasiewu czytały opublikowany model rozkładu | rejestry pochodną poprzedniej budowy — zależność cykliczna | 8.5 |
| znacznik czasu w ZIP czytany w strefie procesu | ta sama treść, inne bajty przy `TZ=UTC` | 10.2, NF9 |
| model rozkładu zapisywany przed bramką | odrzucona budowa zmieniała dane strony | 10.1 |

## Załącznik C. Liczby referencyjne — ZKM Iława, 7–8.12.2026

Pomiary, do których odwołują się kryteria (sekcja 0, pkt 3). Wydanie referencyjne to
`2026-09-01-74ef2fe432` (71 769 B) z 14-200.pl, zbudowane 8.12.2026 o 18:39 UTC z archiwum
tego dnia. Pozycja oznaczona „do powtórzenia” pochodzi z pomiaru, którego nie da się dziś
odtworzyć z plików w repozytorium — odbiera się ją w kroku podanym obok.

| Wielkość | Wartość | Źródło |
| --- | --- | --- |
| kursy | 345: R 202, S 89, N 54 (przed regułami 7.2 — 351) | wydanie referencyjne |
| kursy według linii | 1: 57, 2: 110, 3: 141, 4: 14, 5: 17, 7: 6 | j.w. |
| linia 3 według kierunku (R/S/N) | do Dworcowej 36/21/13, do Księżnej Dobrawy 20/13/8, do Nowej Wsi 17/8/5 | j.w. |
| usługi | dni robocze 180, dni nauki szkolnej 22, soboty 89, niedziele 54 | j.w. |
| kierunek | `direction_id` 0: 176, 1: 169; `KierAB` sprzeczny z wariantem w 17 kursach, wszystkich na linii 5 | j.w. i model rozkładu |
| reguły 7.2 | 6 fragmentów usuniętych (3 na linii 2, 3 na linii 7); 12 bliźniaków poprawionych; 4 słupki wstawione w środku; 1 kraniec dołożony (`023-00` w `1_5_1`) | raport budowy |
| warianty | 27 (linia 1: 5, 2: 3, 3: 7, 4: 2, 5: 7, 7: 3), 11 podstawowych, zakres 32–63 pusty; `3_4_0`: 20 kursów (R 11, S 6, N 3), `3_5_0`: 9 (R 5, S 2, N 2) | rejestr wariantów, model rozkładu |
| słupki | 102: 98 z oficjalnego GTFS, 2 sporne (`002-00` 226 m, `003-02` 206 m), 1 z systemu tablic (`082-00`), 1 poprawka ręczna (`090-01`) | rejestr przystanków |
| odjazdy | 5424 wiersze `stop_times.txt` = 5433 zdarzenia (5416 z Rozkładu7xp, 17 z rejestru) minus 9 scalonych postojów wyrównawczych | wydanie referencyjne |
| przebiegi | 27, wszystkie z trasowania (5066 punktów), żaden ze śladów GPS | rejestr przebiegów |
| kalendarz | okno 2026-09-01…2027-12-31; 4 usługi; 19 świąt; 110 wyjątków = 39 świątecznych + 71 dni roboczych bez nauki | wydanie referencyjne |
| doba | ostatni start 22:20, ostatnia godzina 22:42 — żaden kurs nie przekracza północy | j.w. |
| numer przewoźnika i brygada w feedzie | 21 i 0 z 345 kursów | j.w. |
| kontrola zewnętrzna | 5455 odjazdów ze stron przewoźnika: 5358 zgodnych, 67 różnych o ±1 min, 30 na słupku bliźniaczym, 0 urwanych | pomiar z 8.12 (wersja 7.2.0) — **do powtórzenia** w kroku 7 |
| strony Rozkładu7xp | 426 stron na budowę; w archiwum 1381 treści, 5 187 059 B | archiwum 8.12 |
| strumień pojazdów, doba 8.12 | 36 182 odczyty; 149 z 149 kursów z brygadą i numerem zadania; 146 z 202 kluczy R trafionych; 3 kursy spoza rejestru kursów; 0 kursów z więcej niż jedną brygadą | archiwum strumienia |
| wiek odczytu pojazdu w służbie | 37 954 odczyty: mediana 10 s, p99 20 s, p99,9 90 s, maksimum 130 s; powyżej 120 s — 6 | archiwum podglądu na `canopus`, 8.12 do 21:25 |
| odstęp kolejnych odczytów pojazdu | mediana 11 s, p90 13 s, p99 22 s | j.w. |
| rozmiar strumienia | pojazdy i komunikaty: 17,6 MB przed spakowaniem, ~1 MB po | j.w. |
| API systemu tablic | 201 z 5433 odjazdów doby (3,7%); 32 słupki bez odjazdów | zrzut 8.12 |
| NeTEx | 1 700 894 B; 102 `StopPlace`, 6 linii, 26 wzorców, 345 kursów | wydanie referencyjne |

## Załącznik D. Znane błędy w danych ZKM Iława

Materiał do raportu niezgodności i do pisma dla przewoźnika. Żadnego nie rozstrzygamy sami.

| Gdzie | Co jest nie tak | Jak obsługujemy |
| --- | --- | --- |
| Rozkład7xp, tabela współrzędnych, rodzina `050` | pod `050-01` leży punkt, który jest `095-01`; pod `050-02` ten, który jest `050-01` (226 i 232 m); numery we wzorcach tras są poprawne | pozycje z rejestru, nie z Rozkładu7xp |
| Rozkład7xp, `087-01 ul. Andersa` | szerokość 53,59669 zamiast 53,58660 — 1,1 km na północ | j.w. |
| system tablic, `090-01 Gdańska` | szerokość 53,88969 zamiast 53,58969 — 33 km na północ | poprawka ręczna; prostokąt w bramce |
| system tablic, nazwy linii | nieaktualne: „1 - Piaskowa - Odnowiciela”, „5 - Dworcowa ->Sienkiewicza”; „Sienkiewicza” nie istnieje w rejestrze słupków | nazwy linii z rejestru |
| `002-00` i `003-02`, ul. Długa | 226 m i 206 m między oficjalnym feedem a systemami przewoźnika; OSM ma je zamienione; śladów GPS przy nich brak | `sporny`, pozycja bez zmian |
| OpenStreetMap, `029-01 Nowa Wieś` | dwa węzły z tym samym numerem słupka | wskazówka do sprawdzenia w OSM |
| wariant `3_5_0` | słupek `020-02` dwa razy pod rząd, w obu systemach przewoźnika | postój wyrównawczy, raport |
| linia 5, kierunek | `KierAB` w Rozkładzie7xp sprzeczny z kierunkiem wariantu w **17 kursach** | kierunek z wariantu, raport |
| nazwy przystanków | **`Al. J. Pawła II`: 8 słupków na 2 km**, w trzech pisowniach (`Al.J.Pawła II`, `Al. J.Pawła II`, `Al. J. Pawła II`); podobnie `Nowa Wieś` — wyszukiwarki traktują jedną nazwę jako jedno miejsce | nazwy bez zmian (zmiana byłaby zgadywaniem), raport |
| lista kursów a rozkład przystankowy na stronie | 67 odjazdów różni się o 1 minutę, 30 stoi na słupku bliźniaczym | ostrzeżenia kontroli zewnętrznej, wypisane ze słupkiem i godziną |
| `079-00 Dworcowa` | jedyny słupek, obok którego autobus nie przejechał bliżej niż 60 m — przy jednym przejeździe | za mało danych na wniosek |
| obserwacje 8.12 | 3 kursy jadące, których nie ma w rejestrze kursów (`3_2_0` 17:09 i 21:09, `1_1_1` 21:05) | raport uzgadniacza |

**Sprostowanie z 8.12.2026:** wariant `3_4_0` **nie** jest „bez kursów” — ma 20 kursów (Nowa Wieś
→ Dworcowa; 11 w dni robocze, 6 w soboty, 3 w niedziele). Zero pochodziło z naszego indeksu,
który zwinął powtórzony słupek `020-02` i scalił `3_4_0` z `3_5_0`; to nie jest defekt danych
przewoźnika.
