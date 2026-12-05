# Struktura arkusza „Strefa pakowania - dane”

Ustawienia regionalne pl_PL, strefa czasowa Europe/Warsaw. Przecinek dziesiętny, średnik w formułach. Wiersz 1 każdej zakładki to nagłówki.

## Serie (jedna seria w wierszu)
A Data · B Tydzień (formuła tablicowa, nie pisać) · C Sesja (PULL/PUSH/LEGS) · D Kol. (kolejność ćwiczenia w sesji) · E Ćwiczenie · F Seria (nr) · G Ciężar · H Jednostka (kg, kg+BW, poz) · I Powt. · J RIR · K Typ · L Uwagi · M Obciążenie (kg) (formuła) · N e1RM (formuła)

Typy serii: R rozgrzewka, P robocza, D dobicie (lżejsza seria po roboczych), T test. e1RM liczy się tylko z P i T przy 1-12 powtórzeniach (wzór Epleya). Przy kg+BW obciążenie to dołożone kg plus masa ciała z zakładki Waga.

Dane trafiają tu z aplikacji. Trener w Serie nie pisze.

## Ćwiczenia w sesji (jedno ćwiczenie w wierszu)
A Data · B Tydzień (formuła) · C Sesja · D Kol. · E Ćwiczenie · F Plan (tekst planu) · G Status · H Uwagi

Statusy: wykonane, zrobione (akcesoria bez zapisu serii), przerwane, pominięte, pominięte (plan), wykonane (niepełny zapis), nie wykonano, sesja nieodbyta. Wiersz z Kol. 0 i nazwą „(sesja)” to notatka do całej sesji. Uwagi to najważniejsze źródło informacji o zmęczeniu, bólu i bieganiu.

## Waga
A Data · B Masa · C Uwagi · D Zaburzony (TAK, gdy dzień nietypowy: alkohol, sauna, choroba, święta) · E Średnia 7 dni (formuła, bez dni zaburzonych)

## Makrocykl (jeden tydzień w wierszu, od 7.12.2026 tydzień od poniedziałku, wcześniej od wtorku)
A Tydzień od · B Do · C Blok (np. „Mezocykl listopad”, „Redukcja”) · D Faza (akumulacja, intensyfikacja, deload, powrót) · E Nr tygodnia w bloku · F Opis (np. „Mezocykl listopad T4”, z niego bierze się kolumna Tydzień w Serie) · G Średnia masa (formuła) · H Zmiana kg (formuła) · I Dieta trzymana (tak/częściowo/nie, wpisuje aplikacja) · J kcal (formuła z Dieta – założenia) · K Uwagi

Nowy tydzień: dopisz wiersz z A-F i K jako wartościami, a w G, H, J skopiuj formuły z wiersza wyżej i zmień w nich numery wierszy.

## Dieta – założenia
A Od · B Do · C kcal trening · D kcal odpoczynek · E kcal średnio · F Białko (g) · G Węgle trening (g) · H Węgle odpoczynek (g) · I Tłuszcz (g) · J Uwagi

Zmiana diety to nowy wiersz od daty zmiany. Zapis tylko po akceptacji użytkownika.

## Ćwiczenia (słownik)
A Ćwiczenie · B Partia · C Rola (bój główny, pomocnicze, akcesoryjne, korekcyjne, aktywność dodatkowa) · D Jednostka · E Uwagi

Nazwy w Plan muszą się zgadzać z kolumną A co do znaku.

## Plan (jedna pozycja w wierszu)
A Tydzień od · B Data · C Dzień (pn, wt, śr, czw, pt, sob, nd) · D Sesja · E Kol. · F Ćwiczenie · G Serie (liczba) · H Powtórzenia (liczba albo zakres, np. 8-10) · I Ciężar (liczba, pusta gdy bez obciążenia) · J Jednostka · K RIR docelowy (np. 2 albo 3-4; kolumny H i K mają format tekstowy, zakres zapisuj z apostrofem: `'3-4`) · L Uwagi (numer zasady w formie „(z. 6)”, informacja o serii szczytowej)

Jedno ćwiczenie to jeden wiersz, bo aplikacja z każdego wiersza robi osobną kartę ćwiczenia. Przy serii szczytowej w kolumnach G-I wpisz serie zejściowe, a serię szczytową opisz w Uwagach, na przykład G 3, H 4, I 110, Uwagi „najpierw seria szczytowa 1 x 2, 127,5 kg (z. 3)”. Rozgrzewek nie planuj.

Aplikacja pobiera wiersze z datą od 7 dni wstecz. Starych wierszy nie usuwaj.

## Cele i rekordy
Wiersze 2-4: boje z celami (ciężar, powtórzenia, cel e1RM, najlepszy e1RM, data, brak w %, najcięższa seria robocza). Od wiersza 9: tabela „największy ciężar na co najmniej N powtórzeń” (kolumny 1, 2, 3, 4, 5, 6, 8), bez rozgrzewek i dobić. To podstawa kontroli zasady 6.

## Progres
Jeden tydzień w wierszu: Tydzień, Od, Średnia masa i najlepszy e1RM w tygodniu dla wyciskania, przysiadu, trap bara, RDL, OHP i podciągania. Pusta komórka oznacza, że ćwiczenia nie było.

## Zasady
A Nr · B Zasada · C Obszar · D Parametry · E Status · F Źródło

## Korekty
A Data · B Ćwiczenie · C Co zaplanował trener · D Uwaga użytkownika · E Wniosek · F Zasada

Korekty dotyczą konkretnego planu.

## Trener – zgłoszenia
A Data · B Co trener zrobił źle · C Przykład (cytat albo sytuacja) · D Gdzie poprawić (zasada / skill / arkusz) · E Proponowana poprawka · F Status (otwarte / wprowadzone / odrzucone) · G Wersja skilla

Zgłoszenia dotyczą sposobu pracy trenera. Ze statusu „otwarte” korzysta trener przy każdym uruchomieniu. Status „wprowadzone” ustawia się po wydaniu nowej wersji skilla z tą poprawką.
