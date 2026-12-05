# Strefa Pakowania

Aplikacja do zapisu treningu na telefonie (działa bez internetu) i skrypt, który przenosi dane do arkusza Google.

## 1. Skrypt w arkuszu (raz, około 5 minut)

1. W arkuszu otwórz Rozszerzenia → Apps Script.
2. Zawartość pliku `Code.gs` w edytorze zastąp plikiem `apps-script/Code.gs`.
3. W ustawieniach projektu (koło zębate) zaznacz „Pokaż plik manifestu appsscript.json w edytorze”,
   potem zastąp jego treść plikiem `apps-script/appsscript.json`.
4. Z listy funkcji wybierz `ustawToken` i kliknij Uruchom. Zaakceptuj uprawnienia.
   Token pojawi się w dzienniku wykonania; skopiuj go.
5. Wdróż → Nowe wdrożenie → typ „Aplikacja internetowa”.
   Wykonuj jako: ja. Dostęp: każdy. Skopiuj adres kończący się na `/exec`.

Dostęp „każdy” jest potrzebny, bo telefon wysyła dane bez logowania do Google.
Bez tokenu skrypt odrzuca każde zapytanie.

## 2. Aplikacja

Aplikacja jest publikowana przez GitHub Pages z katalogu głównego tego repozytorium:
https://marcin477.github.io/strefa_pakowania/

## 3. Telefon

1. Otwórz adres w Chrome, menu → „Dodaj do ekranu głównego” (albo „Zainstaluj aplikację”).
2. W zakładce Ustawienia wklej adres `/exec` i token, kliknij Zapisz.
3. Na siłowni wszystko zapisuje się w telefonie. Po wyjściu, gdy wróci internet,
   kolejka wysyła się sama (albo dotknij licznika u góry).

## Co gdzie trafia

| W aplikacji | W arkuszu |
|---|---|
| serie z treningu | Serie (kolumny A i C–L; B, M, N liczą formuły) |
| ćwiczenie: plan, status, notatka | Ćwiczenia w sesji |
| notatka do całego treningu | Ćwiczenia w sesji, wiersz „(sesja)” |
| waga | Waga (nadpisuje wpis z tego samego dnia, sama oznacza dni zaburzone) |
| „dieta trzymana?” | Makrocykl, kolumna „Dieta trzymana” w bieżącym tygodniu |

Aplikacja pobiera z arkusza: zakładkę Plan (od tygodnia wstecz), słownik ćwiczeń,
ostatni wynik każdego ćwiczenia, ostatnie 14 dni wagi i aktualne założenia diety.

Każda operacja ma własny identyfikator zapisany w ukrytej zakładce `_sync`,
więc ponowna wysyłka po zerwanym połączeniu niczego nie dubluje.
