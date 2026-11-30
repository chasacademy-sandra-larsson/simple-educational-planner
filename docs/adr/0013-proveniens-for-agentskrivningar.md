# ADR-0013: Proveniens för agentens skrivningar

Datum: 2026-11-30

## Kontext
Intags-agenten ([ADR-0010](0010-ai-intake-agent.md)) skriver grunddata direkt i databasen. Principen "orkestrerare, inte orakel" — agenten får aldrig hitta på organisatoriska fakta — upprätthålls idag av fyra lager: systemprompten, den begränsade verktygsytan, preflight som deterministisk domare, och granskningsytan i kontrollrummet. Eval-sviten (`server/evals/intake/`) gör dessutom fabrikation **mätbar**: varje skrivet värde måste gå att härleda ur inputfiler eller rektorssvar.

Men fabrikationsdetektorn fungerar bara i evals, där ett facit finns. I produktion finns ingen spårbarhet per skrivning: när schemaläggaren undrar "varifrån kom 480 poäng på Karin?" finns inget svar i systemet. En språkmodell är probabilistisk — frågan är inte om den någon gång skriver ett ogrundat värde, utan hur det upptäcks när det händer.

## Alternativ
- **A: Ingen proveniens.** Lita på de fyra befintliga lagren. Ett ifrågasatt värde kan inte spåras; användaren får lita på eller skriva över.
- **B: Obligatorisk `source`-parameter på varje skrivverktyg + audit-tabell.** Modellen måste ange var värdet kommer ifrån ("rad 3 i personal.csv", "användarens svar i chatten"). Skrivningen loggas i en egen tabell.
- **C: Förslags-läge** (alla skrivningar godkänns av användaren före commit). Avvisades redan i ADR-0010 — återinför klickandet som intaget ska bort från.

## Beslut
Vi väljer **B**. Varje skrivverktyg (`add_teacher`, `set_service_points`, `assign_course_teacher`, `add_room`, `update_project_settings`) får en obligatorisk `source`-parameter, och varje skrivning loggas i tabellen `agent_writes` (verktyg, entitet, värde, källa, tidpunkt, projekt).

## Motivering
- Proveniens flyttar fabrikationskontrollen från eval-tid till **runtime**: ett värde utan angiven källa går inte att skriva, eftersom verktygsanropet inte validerar.
- Att tvinga modellen att formulera källan är i sig en skyddsmekanism: den måste "visa sitt arbete", vilket gör gissningar mer kostsamma än frågor.
- Granskningsytan kan visa källan ("varifrån kom det här?") — chatten förblir inmatningskanal, tabellerna förblir platsen där människan verifierar (ADR-0009/0010).
- `agent_writes` är append-only och påverkar inte domänmodellen: grunddatatabellerna ändras inte.

## Konsekvenser / trade-offs
Fördelar:
- Spårbarhet per skrivning i produktion, inte bara i evals.
- Evals kan skärpas: förutom sluttillståndet kan detektorn verifiera att varje logg-rad har en källa som faktiskt förekommer i konversationen.
- Underlag för framtida UI ("visa källa" på en tabellrad).

Nackdelar:
- Något större verktygsanrop (fler tokens per skrivning).
- Källan är **modellens egen utsaga** — den kan ange en källa som inte stämmer. Proveniens gör fel spårbara och ifrågasättbara, inte omöjliga. (Evalsens fabrikationsdetektor förblir den oberoende kontrollen.)
- En tabell till att förvalta; den växer med användningen (append-only, kan gallras per projekt).
