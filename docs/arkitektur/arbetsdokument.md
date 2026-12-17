# Arbetsdokument – Systemarkitektur Schemaplanering

En plattform som gör det enkelt att lägga schema på gymnasiet. Eget case, godkänt av Robert.

Det här dokumentet växer fram övning för övning och blir sedan rapporten för Uppgift 1.
Kolumnen "Rapportdel" visar vart innehållet tar vägen i rapporten.

| Övning | Vad du gör | Rapportdel |
|---|---|---|
| 2 | Verksamhet → intressenter → behov → krav → drivkrafter | 1. Kravanalys |
| 3 | Jämför arkitekturstilar, fatta beslut, trade-offs | 2. Arkitekturen, 8. ADR |
| 4 | C4 System Context + första Container, minst 2 ADR | 6. C4, 8. ADR |
| 5 | Data → val av lagring, delad databas eller en per tjänst | 3. Teknik, 2. dataägande |
| 6 | Synkron/asynkron kommunikation, felhantering | 2. kommunikation, 4. robusthet |
| – (egen) | Hosting, secrets, övervakning, skalning, säkerhet, best practices | 3, 4, 5, 7 |

---

## Nuläge – det som redan är byggt

Kod: `~/Documents/Projects/upskilling/schema-planering` (GitHub: simple-educational-planner)

| Del | Teknik | Kommentar |
|---|---|---|
| Frontend | Next.js 16, React 19, TypeScript, shadcn/ui | "Kontrollrum": schemat i mitten, resurserna i paneler runt om |
| API | Express 4 + TypeScript, Drizzle ORM | REST, JWT-autentisering (bearer-token i localStorage) |
| Databas | PostgreSQL | Projekt, klasser, kursplaner, lärare, salar, tjänstefördelning, genererade scheman |
| Solver | Python + Google OR-Tools (CP-SAT) | Startas som **barnprocess i API:t** per körning. Körs **synkront i HTTP-anropet** i 60/120/300 s |
| AI-intag | Vercel AI SDK + Anthropic | Chatt och filuppladdning (Excel/CSV) som skriver grunddata via verktyg |
| Externt system | Skolverkets API | Program, inriktningar, kurser. Anropas via en proxy i backend |
| Domänbeslut | `docs/adr/0001–0010` | Solverns ansvar, lunch, rum per lektion, schemalivscykel draft→active→superseded |

Observationer som är värda att ta med till drivkrafterna:
- Solvern är CPU-tung och kan ta upp till 5 minuter. Den körs i samma process som API:t och håller HTTP-anropet öppet hela tiden.
- Hela systemet är en driftsättningsenhet för frontend och en för backend. Någon molndrift finns inte än.
- Personuppgifter: lärares namn och tjänstegrad. Elevdata? (Ta reda på om systemet hanterar enskilda elever eller bara klasser.)
- Ett projekt ägs av **en användare**. Det finns ingen skola, organisation eller roll i datamodellen.
- Det finns ingen export av schemat än.
- Två externa beroenden: Skolverkets API och Anthropic.
- Secrets (`DATABASE_URL`, `JWT_SECRET`, `ANTHROPIC_API_KEY`) ligger i `.env`, som git ignorerar.
- Inga automatiska tester hittades.

---

## Övning 1 – Casebeskrivning
*Källa: Gruppövning 1, steg 3 "Diskutera projekt". Rubrikerna följer Freaky Fashion-caset i Uppgift 1, så att det syns att komplexiteten motsvarar det (Uppgift 1 → FAQ "eget projekt").*

### Bakgrund
Schemaplanering är en webbplattform som gör det enkelt att lägga schema på gymnasiet. Plattformen ska säljas till många skolor: kommunala och fristående gymnasier, både enskilda skolor och huvudmän med flera skolor.

Många mindre skolor lägger idag schemat mer eller mindre manuellt. Det tar lång tid, och det är svårt att få till ett schema utan krockar. Hur konkurrenterna och deras eventuella AI-lösningar ser ut är inte undersökt. *(Antagande, kan kompletteras med en marknadsanalys.)*

### Verksamheten
Plattformen används av **schemaläggare och skoladministratörer**. Lärare, elever och vårdnadshavare loggar inte in. De ser schemat i skolans befintliga plattform, till exempel Skola24.

Varje skola har ett **projekt som innehåller skolans schemaläggning för läsåret**. I projektet kan schemaläggaren:
- lägga in grunddata: klasser, kursplaner (kopplade till Skolverkets program och kurser), lärare med tjänstegrad, salar och läsårets termindatum
- mata in grunddata genom att chatta och ladda upp filer (Excel/CSV), som AI-assistenten läser in
- se vad som saknas innan ett schema kan genereras (preflight)
- generera ett schemaförslag automatiskt, så att lärare, klasser och salar inte krockar
- granska förslaget och välja att använda det. Det tidigare schemat sparas som historik
- på ett enkelt sätt ändra det nuvarande schemat under läsåret
- **exportera schemat** i ett format som kan läsas in i vilken schemaplattform som helst *(planerat, inte byggt än)*

### Tillväxt och belastning
Målet är att nå så många gymnasieskolor i Sverige som möjligt. Det finns i storleksordningen 1 300 gymnasieskolor *(kontrollera siffran i Skolverkets statistik)*. Skolorna varierar från cirka 400 till 3 000 elever, och de har olika utmaningar när schemat ska läggas.

Belastningen är **säsongsbunden**. Schemaläggarna arbetar mest i slutet av vårterminen, när nästa läsår planeras, och i början av höstterminen. Under de perioderna arbetar många skolor i plattformen samtidigt. Under resten av året är användningen låg, med enstaka justeringar.

Svarstider:
- En första generering av en skolas schema får ta upp till **5 minuter**.
- **Små justeringar** av ett befintligt schema ska gå betydligt snabbare. *(Idag körs solvern om för hela schemat. Att låsa delar och bara räkna om resten är planerat till v2 i ADR-0008.)*

### Tillgänglighet och fel
Under topperioderna, i slutet av vårterminen och i början av höstterminen, måste plattformen vara tillgänglig. Då har schemaläggarna mycket att göra och ont om tid att få klart schemat. Ett driftstopp just då slår hårt mot kunderna.

Alla funktioner är kritiska för att tjänsten ska fungera: att se och ändra schemat, generering, AI-chatten och hämtningen från Skolverket.
- Om **Skolverkets API** ligger nere kan användaren själv leta upp kursuppgifterna och skriva in dem i AI-chatten. Det är en reservväg, men den är jobbigare.
- **AI-chatten** är den primära inmatningsvägen. Den finns för att användaren ska slippa ett krångligt gränssnitt. Det finns ingen bra reservväg om den ligger nere.

**Öppna frågor (tas vidare till Övning 2–3 och 6):**
- AI-chatten är beroende av en extern leverantör (Anthropic), som vi inte kontrollerar. Vad gör plattformen när den svarar långsamt eller inte alls? *(Enligt ADR-0010 finns kontrollrummets tabeller kvar som granskningsyta. Kan de fungera som reserv för inmatning?)*
- Vad händer med se, ändra och exportera när genereringen är överbelastad under toppen?

Ett genererat schemaförslag kan alltid tas fram igen från inställningarna och grunddatan. Om en körning avbryts är förlusten alltså tid, inte data. Grunddatan och ett schema som har tagits i bruk får däremot inte gå förlorade. *(Obs: en ny körning ger ett giltigt schema, men inte nödvändigtvis samma schema som förra gången.)*

### Säkerhet
**Personuppgifter:** Den enda personuppgiften i plattformen är lärarnas namn, tillsammans med deras tjänstegrad. Elevdata och personnummer ska inte förekomma. Om användaren försöker ladda upp eller skriva in personnummer ska AI-chatten varna.

**Åtkomst:** En skola kan skapa flera projekt, till exempel olika scenarier för läsåret, och flera personer från skolan kan ha tillgång till samma projekt. En skola får **aldrig** kunna se en annan skolas data. *(Idag ägs ett projekt av en enda användare, och det finns inget begrepp för skola i datamodellen.)*

**AI och tredjepartsleverantör:** Data som skickas till AI-modellen behöver ses över ur GDPR-perspektiv, till exempel var datan behandlas och vilket personuppgiftsbiträdesavtal som gäller. Lösningen driftsätts i Azure, och valet av AI-modell och leverantör är öppet. Det ska diskuteras och utvärderas. *(Öppen fråga.)*

Hemligheter som lösenord, API-nycklar och anslutningssträngar får inte ligga i källkoden. Det är ett krav i Uppgift 1.

### Förvaltning och vidareutveckling
Plattformen utvecklas och förvaltas av **en person**, eventuellt med hjälp av ett team av AI-agenter längre fram. Lösningen måste därför vara möjlig för en ensam utvecklare att bygga, driftsätta, övervaka och felsöka.

Planerad vidareutveckling, i prioritetsordning:
1. Låsa delar av schemat och räkna om resten (snabba justeringar)
2. Integration med Skola24
3. Stöd för grundskolan

### Drift och övervakning
Utvecklaren vill själv upptäcka problem innan skolorna hör av sig, till exempel fel, körningar som misslyckas eller tar för lång tid och överbelastning under topperioderna.

### Intressenter
*Tas fram i Övning 2, steg 2.*

---

## Övning 2 – Från verksamhetens behov till arkitekturella drivkrafter

### Steg 1 – Verksamhetens mål och behov
**Verksamhetsmål:** Skolorna vill minska kostnaderna för schemaläggning och ge lärare och elever en bättre skoldag, till exempel med färre håltider.

**Problem som ska lösas:**
- Schemaläggningen tar mycket administrativ tid.
- Det är dyrt att lägga schema.
- Det är svårt att ändra schemat under läsåret.

### Steg 2 – Intressenter
| Intressent | Vad de bryr sig om |
|---|---|
| Rektor | Att schemat fungerar för hela skolan, alltså elever, lärare och salar. Att det blir klart i tid och kan uppdateras med små ändringar under året |
| Schemaläggare/skoladministratör | Att det är lätt att ändra i schemat utan att andra delar påverkas. Påverkas också av att jobbet förändras: tiden för schemaläggning frigörs till andra uppgifter, och på större skolor (över 1 500 elever) kan rollen bli mer ansvarig för att effektivisera verksamheten. Det kan finnas ett motstånd mot förändringen |
| Friskolekoncern/huvudman | Att spara pengar genom effektiv schemaläggning |
| Lärare | Mer sammanhängande planeringstid |
| Elever | Fler sovmorgnar och färre håltimmar |
| Lokalansvariga | Att lokalerna används effektivt och inte står tomma i onödan, så att fler kan använda dem |
| Utvecklare och driftansvarig (jag) | Att solvern kan generera scheman, att driften fungerar och att CPU-belastningen hålls under kontroll |
| Ägare av företaget (jag) | Att de övriga intressenterna är nöjda med systemet |

### Steg 3 – De viktigaste behoven
1. Rektorn behöver ett schema som fungerar för hela skolan: elever, lärare och salar.
2. Rektorn och schemaläggaren behöver kunna göra små ändringar under läsåret.
3. Schemaläggaren behöver kunna ändra en del av schemat utan att resten påverkas.
4. Lärarna behöver sammanhängande planeringstid. *(Justerat: tillgodoses i v1 bara genom lediga dagar för deltidslärare, se F3.)*
5. Eleverna behöver färre håltimmar. *(Sovmorgnar optimeras inte, medvetet val.)*
6. De lokalansvariga behöver att salarna används effektivt.
7. Skolan behöver kunna lita på att ingen annan skola kan se deras data.
8. Utvecklaren behöver upptäcka driftstörningar och överbelastning innan skolorna hör av sig.
9. ~~Utvecklaren behöver att pågående körningar överlever omstarter och driftsättningar.~~ → Omformulerat: Schemaläggaren och utvecklaren behöver att en körning som avbryts, till exempel av en omstart eller driftsättning, upptäcks och visas tydligt, så att schemaläggaren kan starta om den själv.
   *Avvägning: användaren startar om i stället för att systemet gör det automatiskt. Motivering: det är enklare att bygga och driva för en ensam utvecklare, och användaren har kontroll över när ett schema genereras. Konsekvens: vid driftsättning under toppen kan flera skolor behöva starta om. → Kandidat till ADR.*

### Steg 4 – Krav och begränsningar
**Funktionella krav** (vad systemet ska kunna göra)
- F2 (behov 5): Solvern ska minimera klassernas håltimmar. *(ADR-0007)*
- F3 (behov 4): Deltidslärare ska få lediga dagar enligt sin tjänstegrad, till exempel en ledig dag i veckan vid 80 %. Det är ett hårt villkor. *(ADR-0002)*
  *Avvägning: lärarnas håltider optimeras inte i v1. Att minimera klassernas och lärarnas håltider samtidigt kan krocka (eleverna mot lärarna), och flera mål samtidigt gör solvern svårare att kalibrera och felsöka. Klassernas håltider prioriteras.*
- F4 (behov 1): Schemat ska fungera för hela skolan. Solvern får aldrig
  - dubbelboka en klass, en lärare eller en sal
  - lägga lektioner utanför skoldagens ramar
  - ta bort en klass lunch, som ska ligga inom lunchfönstret
  - lägga en lektion i en sal som inte passar ämnet (till exempel kemi i en sal utan labb)
  - ge kortare rast än inställt, för klass respektive lärare
  - lägga samma kurs två gånger samma dag för en klass
  *(Fullständig lista: hard constraints 1–11 i schema-planering/docs/SCHEDULER-V1-PLAN.md. Används som testfall.)*
- F5 (behov 6): Schemaläggaren ska få en uppskattning av hur många salar som behövs för att lägga schemat, utifrån de klasser och lärare som finns.
- F6 (behov 6): Schemaläggaren ska kunna se vilka salar som står helt tomma eller ofta är lediga i det aktiva schemat.
- F1 (behov 2 och 3) *(planerat till v2)*: Schemaläggaren ska kunna generera om schemat utifrån att vissa poster har ändrats, utan att hela det befintliga schemat körs om. *I v1 görs ändringar genom att hela schemat genereras om.*

**Krav på kvalitetsegenskaper** (hur väl – gör dem mätbara, t.ex. "svarstid under X ms vid Y användare")
- Prestanda: Att generera ett schema för en skola med 2 000 elever ska under topperioden ta högst 5 minuter.
- Säkerhet (behov 7): En användare ska aldrig kunna läsa eller ändra data som tillhör en annan skola. Det gäller både i webbgränssnittet och vid direkta anrop till API:t. Ett sådant försök ska nekas, och ingen data får visas. *Test: inloggad som skola A, anropa ett projekt som tillhör skola B → nekas.*
- Övervakning (behov 8): Utvecklaren ska få ett larm inom 5 minuter när plattformen ligger nere eller är överbelastad, när som helst på dygnet och särskilt under topperioderna. *(Att definiera: vad betyder "överbelastad", till exempel svarstid eller CPU?)*
- Prestanda, ändringar (behov 2): I v1 får en ändring ta högst 5 minuter, eftersom hela schemat genereras om. Målet för v2 är att ändringar ska gå betydligt snabbare när delar av schemat är låsta.
- Korrekthet (behov 9): Ett schema blir aktivt bara om hela genereringen har körts klart. En körning som avbryts av en omstart eller driftsättning ska aldrig ge ett ofullständigt schema. Den ska i stället visas som "avbruten" för schemaläggaren, som kan starta om den.

**Designbegränsningar** (ramar lösningen måste hålla sig inom)
- D1: Lösningen ska driftsättas i Microsoft Azure. *(Kursens krav)*
- D2: Koden ska versionshanteras i Azure Repos och byggas och driftsättas med Azure Pipelines. *(Kursens krav)*
- D3: Plattformen utvecklas och förvaltas av en enda person.
- D4: Kursdata (program, inriktningar, kurser) kommer från Skolverkets API. Varken format, innehåll eller tillgänglighet styrs av oss.
- D5: GDPR. Lärarnas namn är personuppgifter. Plattformen är personuppgiftsbiträde åt skolorna, datan bör stanna inom EU, och underleverantörer, till exempel AI-leverantören, omfattas. Bara lärarnas namn lagras (dataminimering).

### Steg 5 – Arkitekturella drivkrafter
| Drivkraft | Varför den påverkar arkitekturen |
|---|---|
| **K1 Prestanda/skalbarhet:** generering ≤ 5 min under toppen | Tunga solverkörningar får inte ta CPU från resten av plattformen. Solvern behöver köras separat och kunna skalas horisontellt för sig |
| **K3 Säkerhet:** en skola ser aldrig en annan skolas data | Varje del, varje tabell och varje anrop måste veta vilken skola datan tillhör (till exempel via token). Påverkar datamodellen och hela API:t |
| **K4 Övervakning:** larm inom 5 min | Kräver en egen övervakningstjänst som ser systemet utifrån |
| **K5 Korrekthet:** avbrutna körningar upptäcks | Systemet måste hålla reda på körningarnas status utanför själva processen, annars försvinner informationen vid en omstart |
| **D1 Azure** | Bestämmer var och hur alla delar körs och vilka tjänster som finns att välja mellan |
| **D3 En utvecklare** | Begränsar hur många separata delar som rimligen kan byggas, driftsättas, övervakas och felsökas |

Krav som *inte* är drivkrafter: F2–F6 (logik i solvern eller nya endpoints, ryms i vilken arkitektur som helst).

**Konflikt att ta med till Övning 3:** K1 drar mot fler separata delar (solvern för sig). D3 drar mot färre delar.

---

## Övning 3 – Från drivkrafter till systemarkitektur

### Steg 1 – Vilka drivkrafter väger tyngst? Finns det konflikter mellan dem?
**Konflikt: K1 mot D3**
- K1 (prestanda och skalning) drar mot att solvern bryts ut till en egen körbar enhet, så att tunga körningar inte tar CPU från API:t och solvern kan skalas för sig.
- D3 (en utvecklare) drar mot så få delar som möjligt, eftersom varje separat del kräver en egen pipeline, driftsättning och övervakning.

### Steg 2 – Alternativ (minst två)
- A: Allt i en app (API + solver driftsätts som en enhet)
- B: API och solver som två separata delar som driftsätts var för sig
- C: Börja med A eftersom skalan är liten. Övervaka och ha en plan för att skala ut eller bryta ut solvern när problemen faktiskt börjar synas (Sandra, 26/11)

### Steg 3 – Jämförelse mot drivkrafterna
| Drivkraft | A: Allt i en app | B: API och solver separat | C: A nu, bryt ut vid behov |
|---|---|---|---|
| K1 Prestanda/skalbarhet | ❌ Solverkörningarna och API:t delar CPU på samma instans. Om tio körningar startar samtidigt räcker inte CPU:n, och alla anrop blir långsamma, även när en lärare bara läser sitt schema | ✅ (API-sidan) Inga solverprocesser körs på API:ts maskin. Läraren läser sitt schema (API → PostgreSQL) i normal fart och `/health` svarar. Solverns tunga körningar påverkar inte resten av plattformen. (Solversidan) Solvern kan skalas för sig. **Skala ut** (fler maskiner) i stället för upp: när man skalar upp startas maskinen om och pågående körningar avbryts, medan man kan skala ut mitt under toppen utan att röra det som redan körs. Varje körning är oberoende, så jobben går lätt att fördela. Resten av året kan man skala in för att spara pengar. Skala upp kan göras en gång före toppen, eftersom CP-SAT använder flera kärnor per körning | ⚠️ Som A tills varningssignalen (CPU) larmar, sedan som B. Vårtoppen ger förvarning före augusti |
| K5 Korrekthet | ❌ När `/health` inte svarar startar Azure om instansen. Solvern körs som barnprocesser, så alla pågående körningar avbryts | ✅ Med en kö mellan API och solver tas meddelandet bort först när körningen är klar. Om solvermaskinen kraschar mitt i en körning ligger meddelandet kvar i kön och körningen startas om automatiskt (i Service Bus: *peek-lock*, låset går ut och meddelandet levereras igen) | ⚠️ Som A (körningarna avbryts, B-a gäller) tills solvern bryts ut, sedan som B |
| D3 En utvecklare | ✅ 1 del att bygga, driftsätta och övervaka | ❌ 3 delar: API, solver och kö. Kön är en hanterad tjänst (ingen egen kod att driftsätta), men den ska konfigureras, övervakas och betalas | ✅ 1 del nu, 3 först när signalerna säger att det behövs |

*Scenario (26/11):* Toppen i augusti. Tio skolor startar en generering samtidigt på App Service B1 (1 kärna). Elva processer får dela på en kärna.
*Ond cirkel med A + B-a:* Överlast → `/health` svarar inte → omstart → körningarna avbryts → schemaläggarna startar om dem (B-a) → överlast igen. Om A väljs gör alltså B-a problemet värre.

**Förutsättningar för att C ska fungera:** (1) Problemen ska märkas i tid. (2) Utbrytningen ska vara lätt att göra.

*Signaler för att bryta ut solvern (Sandra, 26/11):*
| Vad | Mått | Situation |
|---|---|---|
| Körningar som avbryts av systemet | En enda körning räcker. En körning får bara avslutas utan resultat när problemet inte går att lösa (infeasible), aldrig för att systemet är överbelastat | En schemaläggare får en körning avbruten på grund av systemets prestanda och inte för att schemat är olösbart. Det kräver att körningarnas status skiljer på *olösbar* och *avbruten* |
| Långsamma svar från servern | Gränsvärden i stil med Core Web Vitals. INP mäter bara interaktionen i webbläsaren, så det som ska mätas är serverns svarstid (TTFB / p95 i Application Insights). TTFB räknas som bra upp till 0,8 s | Schemaläggaren märker långsamma svar från servern |
| **Varningssignal:** CPU-användning på instansen | Över 80 % | Under 5 minuter i sträck. Slår till innan användarna märker något, till skillnad från de två skadesignalerna ovan |

Belastningen är säsongsbunden. Toppen i slutet av vårterminen kommer före toppen i augusti, så ett larm i maj ger tid att bryta ut solvern före hösten.

*Utbrytningen ska vara lätt (förutsättning 2):* Idag startas solvern med `spawn` och kommunicerar via stdin/stdout, vilket bara fungerar på samma maskin. All den logiken ligger samlad i en funktion i `server/src/solver/index.ts` (indata in, `Promise` med resultatet ut). Den funktionen är **sömmen**. Vid en utbrytning byts bara dess insida ut: `spawn` ersätts med en **kö (message broker)** som solvern på den andra maskinen hämtar jobb från. Resten av koden påverkas inte. → Övning 6

### Steg 4 – Beslut
Beslut → vilken drivkraft det adresserar → varför

**B-a: Användaren startar själv om avbrutna körningar** *(ersatt av B-b, 29/11)*
- Beslut: En körning som avbryts, till exempel av en omstart eller driftsättning, markeras som avbruten, och schemaläggaren startar om den själv. Systemet startar inte om den automatiskt.
- Drivkraft: D3, en ensam utvecklare (och K5, korrekthet)
- Varför: Det är enklare att bygga och driva när ingen automatisk omstart behövs. Användaren har kontroll och vet säkert vad som har körts klart.
- Trade-off: Användaren får ett extra steg. Vid driftsättning under toppen kan flera skolor behöva starta om samtidigt. Med ett större team hade automatisk omstart valts.
- ⚠️ *Omprövas (29/11):* Motiveringen gäller bara A (och C före utbrytningen). I B med en kö får man automatisk omstart utan egen kod, eftersom Service Bus levererar meddelandet igen. Den enda kod som behövs är att bekräfta meddelandet när körningen är klar, och den behövs ändå. B-a beror alltså på vilken arkitektur som väljs. Se upp för ett jobb som får solvern att krascha varje gång (*poison message*). Efter ett visst antal leveranser flyttas det till en *dead-letter queue*, och då ska användaren få veta det.

**B-b: API och solver som separata delar med Azure Service Bus emellan (alternativ B)**
- Beslut: Solvern bryts ut från API:t och körs som en egen del. API:t lägger genereringsjobb på en kö i Azure Service Bus, och solvern hämtar jobben därifrån.
- Drivkraft: K5 korrekthet (och K1 prestanda/skalbarhet)
- Varför (Sandra, 29/11): Med Service Bus startas en avbruten körning om automatiskt (peek-lock), och det kräver ingen egen kod. Det som gjorde automatisk omstart för dyrt i B-a (D3) gäller därför inte längre. Drivkraften K5 är densamma, men kostnaden för att uppfylla den har sjunkit. Jämfört med C får man automatisk omstart från dag ett och inte först efter en utbrytning.
- Ersätter B-a.

### Steg 5 – Trade-offs
- Kärnfrågan (Sandra, 26/11): Är väntetiden under toppen värd att driva två delar i stället för en?

**Vad B kostar (D3, en utvecklare), Sandra 29/11:**
- Mer att driva: tre delar (API, solver, Service Bus) i stället för en
- En pipeline till att underhålla (solvern driftsätts separat från API:t)

*Fler att överväga:* Det blir tre delar att övervaka (K4), och för att följa ett anrop genom API → kö → solver behövs korrelations-id i loggarna. Felsökningen blir svårare när ett fel kan sitta i vilken av delarna som helst. Service Bus och en extra maskin kostar pengar.

**Varför det är värt det:** Under toppen kan en lärare läsa sitt schema i normal fart även när solvern går för fullt (K1). Avbrutna körningar startas om automatiskt (K5). Solvern kan skalas ut för sig.

---

## Övning 4 – C4-diagram och ADR
- Skiss: Excalidraw (https://app.excalidraw.com/s/9THk15pMa6N/4Y2H88mtZkV). System Context och Container är ritade där (30/11) utifrån `diagram/*.mmd`, med svarskön inlagd.

### System Context (29/11)
| Element | Typ | Pil / relation |
|---|---|---|
| Schemaläggare | Person | Lägger in grunddata, genererar och justerar schemat |
| Schemaplanering | Vårt system (en låda) | |
| Skolverkets API | Externt system | Schemaplanering hämtar program, inriktningar och kurser (REST/JSON) |
| AI-tjänst (LLM-leverantör) | Externt system | Schemaplanering skickar uppladdade filer och chatt för att tolka dem till grunddata. Leverantören är inte låst (idag Anthropic via Vercel AI SDK) |
| Skola24 | Externt system, **planerat** (streckad pil) | Schemaplanering exporterar det färdiga schemat. Lärare och elever ser schemat där |

Användare och brukare: Bara schemaläggaren loggar in. Lärare, elever och rektor är *brukare* av schemat (via Skola24) och ritas inte som personer i v1.

- Container-diagram, första utkast: `arkitektur/diagram/`
- ADR:er: `docs/adr/` (0011 och 0012 är från kursen, 0001–0010 är domänbeslut)

### Container (29–30/11)
| Container | Teknik | Azure-tjänst (förslag, motiveras i del 3) |
|---|---|---|
| Frontend | Next.js 16 / React | App Service eller Static Web Apps |
| API | Express + TypeScript | App Service (≥ 2 instanser) |
| Solver | Python + OR-Tools CP-SAT | Container Apps (skalar ut och in, även till noll) |
| Kö | — | Azure Service Bus |
| Databas | PostgreSQL | Azure Database for PostgreSQL Flexible Server |

Pilar: Schemaläggare → Frontend → API → PostgreSQL. API → Service Bus → Solver. API → Skolverkets API, AI-tjänst och (planerat) Skola24.

**Resultatet från solvern går tillbaka via API:t, inte direkt till databasen (Sandra, 30/11).** API:t äger schemadatan, så all skrivning sker där (dataägande, Övning 5).
- Least Privilege: solvern behöver ingen åtkomst till databasen.
- Vägen tillbaka går via en **svarskö** i Service Bus och inte via HTTP. Om API:t är nere (till exempel vid en driftsättning) när solvern blir klar ligger resultatet kvar i kön, och inget behöver köras om. Med HTTP hade fem minuters räknande gått förlorat.
- Kostnad: en kö till (i samma Service Bus-namespace) och en lyssnare i API:t som tar emot resultaten.
- Pilar: API → `jobb`-kö → Solver → `resultat`-kö → API → PostgreSQL

### ADR:er för Övning 4 (valda 30/11)
Det här är frågorna en ny utvecklare skulle ställa om Container-diagrammet:
1. **ADR 0011 – Varför ligger API och Solver i separata containrar?** Underlaget finns i Övning 3 (alternativ B, beslut B-b).
2. **ADR 0012 – Varför pratar API och Solver via köer och inte via HTTP?** Problemet (Sandra, 30/11): Om API:t väntar på ett HTTP-anrop medan solvern räknar i upp till 5 min, och API-instansen startas om (till exempel vid en driftsättning), finns ingen kvar som tar emot svaret, och schemat försvinner. Dessutom avbryter App Service anrop som tar längre än 230 s, och den längsta körningen är 300 s.
   - **Alternativ** (30/11):
     - A) Polling: API:t får ett jobb-id och frågar Solvern med `GET /jobb/{id}` tills jobbet är klart. Det klarar att API:t startas om, men Solvern måste spara resultatet, och om den skalas ner till noll är resultatet borta.
     - B) Callback/webhook: Solvern anropar API:t när den är klar. Om API:t är nere just då försvinner resultatet (Sandra, 30/11), om man inte bygger egna omförsök.
     - **C) Vald lösning: Service Bus med jobb-kö och resultat-kö.** Resultatet ligger kvar i kön tills API:t hämtar det.
   - **Nackdelar med C** (30/11): API:t måste ha en lyssnare som hela tiden läser från resultat-kön, och det är ny kod att skriva, testa och övervaka (Sandra). Från Övning 3, Steg 5: Service Bus kostar pengar, och felsökningen blir svårare, eftersom ett jobb måste följas genom API → kö → solver med korrelations-id i loggarna.

- **GDPR och AI-intaget:** Lärarnas namn i uppladdade filer skickas idag oanonymiserade till AI-leverantören (`server/src/routes/assistant.ts`). Alternativ: anonymisera före anropet, eller kräv DPA och lagring inom EU hos leverantören. → ADR-kandidat (D5)
- Val av AI-leverantör är inte låst
- Ska lärare och elever få en egen vy eller export i v2? Då blir de personer i System Context
- Hur ska solvern hantera små ändringar (låsa delar och räkna om resten)? En ändring kan kräva att något annat flyttas. Vad ska få ge vika? → v2

---

## Övning 5 – Från databehov till datalagringslösning

### Vilken data hanterar systemet?
Sandras första lista (30/11): lärare, klasser, kurser, salar, inloggning, schemat

Tillägg efter scenariot "måndag i augusti" (30/11):
- **Uppladdad fil (Excel/CSV):** Ligger bara i minnet under själva anropet (`multer.memoryStorage()` i `server/src/routes/assistant.ts`) och sparas aldrig. Det är bra för GDPR → del 5.
- **Genereringsjobb (Sandra):** Frontend måste kunna visa "Generering pågår" även efter en omladdning. Fält: `jobId`, `status` (`queued` | `running` | `succeeded` | `infeasible` | `aborted`), `startedAt`. Värdena är på engelska som resten av koden (Sandra, 30/11).
  - **Statusen kan inte läsas från kön (Sandra, 30/11):** När solvern har hämtat meddelandet är det borta från kön (låst och osynligt med peek-lock, och raderat när solvern bekräftar). En kö flyttar meddelanden men lagrar inget som går att slå upp. → Jobbets status sparas i **PostgreSQL**, som API:t äger.
  - **Hur får API:t veta att jobbet går från `queued` till `running`?** Solvern har ingen databasåtkomst (ADR 2). Om solvern skickade ett HTTP-anrop skulle uppdateringen försvinna när API:t är nere. Därför skickar solvern statusmeddelanden på **resultat-kön** (Sandra, 30/11): `{ type: "started" }` och sedan `{ type: "succeeded" | "infeasible", ... }`. API:ts lyssnare uppdaterar statusen i PostgreSQL.

### Val av lagring
| Typ av data | Vald lagringslösning | Motivering |
|---|---|---|
| Grunddata: lärare, klasser, kurser, salar, tjänstefördelning | PostgreSQL (Azure Database for PostgreSQL Flexible Server) | Datan hänger ihop med relationer (Sandra). Anna finns på ett ställe, och lektionerna pekar på henne. Med JSON-dokument per klass skulle hon kopieras överallt |
| Schemat (genererade lektioner) | PostgreSQL | Relationellt (lektion → lärare, sal, kurs). Allt eller inget ska sparas (Sandra): transaktion, ACID. Resultat-meddelandet bekräftas först när transaktionen är klar, så om API:t kraschar sparas resultatet igen (ADR 2) |
| Användare / inloggning | PostgreSQL | Hör ihop med projekten (ett projekt ägs av en användare) |
| Genereringsjobb + status | PostgreSQL | Kön går inte att slå upp i. Frontend måste kunna läsa statusen efter en omladdning |
| Uppladdad fil | Ingen (bara i minnet under anropet) | Behövs inte efter tolkningen. Inga personallistor ligger kvar (GDPR) |

### Delad databas eller databas per modul/tjänst?
- **Bara API:t behöver en databas** (Sandra, 30/11). Solvern är tillståndslös: den får allt i meddelandet och skickar tillbaka svaret. Service Bus lagrar meddelanden men är ingen databas.
- Systemet följer därför redan mönstret **databas per tjänst**. Det finns en databas, och den ägs av **en** tjänst. Ingen annan läser eller skriver direkt i den.
- **Framåt (v2, del 7):** En framtida exporttjänst till Skola24 ska hämta schemat via API:t (`GET /schedules/{id}`) och inte läsa `scheduled_lessons` direkt (Sandra). Om den läser direkt går den sönder när en kolumn byter namn. API:t är ett kontrakt, och tabellerna bakom kan ändras fritt.

**Övning 5 klar (30/11).**

---

## Övning 6 – Integration och kommunikation

### Kommunikationsflöden (minst tre)
| Kommunikation mellan | Synkron/asynkron | Teknik | Motivering |
|---|---|---|---|
| Frontend → API (till exempel spara en lärare) | Synkron | HTTPS/JSON (REST) | Användaren vill se "Sparad ✓" direkt, och anropet tar millisekunder (Sandra, 30/11) |
| API → Skolverkets API (hämta kurser för ett program) | Synkron | HTTPS/JSON (REST), proxy i API:t | Användaren väntar på listan medan hon tittar på skärmen (Sandra, 30/11) |
| API → AI-tjänst (tolka uppladdad fil, chatt) | Synkron | HTTPS (Vercel AI SDK) | Användaren väntar på tolkningen i chatten (Sandra, 30/11) |
| API ↔ Solver (generering) | Asynkron | Azure Service Bus: jobb-kö + resultat-kö | Tar upp till 300 s. Resultatet får inte försvinna vid omstart (ADR 2) |

*Begrepp (30/11):* `async`/`await` i koden är en programmeringsteknik, och då blockeras inte tråden. **Asynkron kommunikation** är ett arkitekturbegrepp: avsändaren väntar inte på svaret i samma anrop, utan svaret kommer senare på annat sätt (kö, notis eller polling).

*Parkerad lösningsidé från Övning 3 (26/11):* Att starta en generering sker asynkront. Användaren får direkt ett svar med en ungefärlig väntetid och väntar inte på att körningen blir klar.
*Parkerad lösningsidé från Övning 3 (26/11):* Solverkörningarna hanteras via en message broker (kö) mellan API:t och solvern.

### Felhantering och tillförlitlighet
1. Vad händer om en bakgrundstjänst (t.ex. notiser om schemaändringar) är nere?
   - **Solvern nere i 20 min (Sandra, 30/11):** Jobbet ligger kvar i jobb-kön med status `queued`. När solvern är uppe igen hämtas jobbet och körs, och inget försvinner.
   - Förbättringar: Frontend visar "Väntar längre än vanligt" om ett jobb har legat som `queued` länge (→ del 4). Larm i Azure Monitor på antal meddelanden i jobb-kön, till exempel > 10 i > 5 min, så att utvecklaren får veta innan kunderna hör av sig (→ del 3, övervakning).
2. Vad händer om en tjänst som anropas synkront inte svarar (t.ex. ett externt skolsystem)?
   - **I dag (kollat i `server/src/routes/skolverket.ts`, 30/11):** `fetch()` saknar timeout och det finns ingen cache. Om Skolverket ligger nere snurrar spinnern i cirka 4 minuter (App Service kapar anropet efter 230 s), och sedan kommer ett felmeddelande. Under tiden binder varje anrop resurser i API:t, och då finns risk för kaskadfel (se fråga 3).
   - **Åtgärd 1: Cache (Sandra, 30/11).** Program och kurser ändras någon gång per år, så Skolverkets svar kan cachas, till exempel ett dygn. Om Skolverket ligger nere hämtas listan från cachen. → Används även i caching-resonemanget i Uppgift 2.
   - **Åtgärd 2: Timeout på 5 s (Sandra, 30/11).** Ett normalt svar tar under 1 s. Efter 5 s visas "Skolverket svarar inte just nu, försök igen om en stund". Kod: `fetch(url, { signal: AbortSignal.timeout(5000) })`.
   - **Kombination:** Vid timeout visas ett utgånget svar från cachen, om det finns ett (*stale-while-error*). Kurser från förra veckan är bättre än ingenting.
   - *Implementerat (12/12)* i `server/src/routes/skolverket.ts`: 5 s timeout, dygnscache i minnet, stale-while-error, och 404 skickas vidare ocachat (att ett program inte finns är ett riktigt svar). Uppmätt: kallt anrop ~130 ms, cachat ~1 ms. Svar ur utgången cache markeras med headern `X-Skolverket-Cache: stale`.
3. Vilka beroenden kan ge en kedja av fel?
   - **API → Skolverket** och **API → AI-tjänsten** (Sandra, 30/11). Det är synkrona anrop utan timeout. Om tjänsten hänger sig binder anropen upp API:t, och då blir det långsamt för alla användare (kaskadfel). AI-anrop tar 10–30 s även normalt.
   - Åtgärd: timeout på båda. För AI: ett tydligt meddelande om att tjänsten inte svarar, så att schemaläggaren kan fylla i för hand.
   - **API → PostgreSQL:** Sprider inget fel vidare, men är en **single point of failure**. Om databasen är nere fungerar ingenting. → del 4
4. Hur kan asynkron kommunikation förbättra tillförlitligheten, och vad kostar det?
   - **Sandra (30/11):** "Inget försvinner om något är nere, men det blir mer kod." Kostnaden i detalj: en lyssnare på resultat-kön, statushantering, korrelations-id för felsökning, och Service Bus kostar pengar (se ADR 2).

**Övning 6 klar (30/11).** De parkerade lösningsidéerna från Övning 3 (asynkron generering, en kö mellan API och solver) är nu beslutade i ADR 2.

---

## Utöver övningarna (krävs i rapporten)
- 3. Hosting, config/secrets, övervakning, skalning/lastbalansering → **utkast nedan (17/12)**
- 4. Skalbarhet, prestanda, robusthet → **utkast nedan (17/12)**
- 5. Säkerhet → **utkast nedan (17/12)**
- 7. Best practices och hur arkitekturen kan växa → **utkast nedan (17/12)**

## Rapportdel 3 – Teknik och Azure-tjänster (utkast 17/12, Claude — Sandra granskar)

Besluten om datalagring (Övning 5) och kommunikation (Övning 6, ADR 0011/0012)
är redan tagna. Det här avsnittet samlar dem och fyller på med hosting,
config/secrets, övervakning och skalning.

### Översikt
| Behov | Azure-tjänst | Från |
|---|---|---|
| Hosting API | App Service (Linux, Node 22), ≥ 2 instanser | Övning 4 |
| Hosting solver | Container Apps (egen container, Python + OR-Tools) | Övning 4 |
| Hosting frontend | App Service (beslutat 17/12) | Övning 4, del 3 |
| Datalagring | Azure Database for PostgreSQL Flexible Server | Övning 5 |
| Kommunikation | HTTPS/REST synkront + Service Bus (jobb- och resultatkö) | Övning 6, ADR 0012 |
| Config/secrets | App Settings + Key Vault med Managed Identity | nytt (del 3) |
| Övervakning | Application Insights + Azure Monitor-larm | nytt (del 3) |
| Skalning | Scale out API (inbyggd lastbalansering), KEDA för solvern | nytt (del 3) |

### Hosting
**API: App Service (Linux, Node 22).** Hanterad plattform: TLS, health checks,
inbyggd lastbalansering vid scale out — inget eget att drifta (D3, en
utvecklare). B1 räcker för manuell scale out till 2 instanser; autoscale kräver
S1 (→ skalning nedan).
*App Service förstärker ADR 0011:* Node-runtimen kan inte köra Python-solvern
(idag `spawn('python3')` på samma maskin), så utbrytningen är inte bara
motiverad av K1/K5 utan en förutsättning för den här hostingmodellen. Sömmen i
`server/src/solver/index.ts` (Övning 3, steg 3) byts från spawn till kö.

**Solver: Container Apps.** Solvern behöver en egen miljö (Python + ortools) —
en container beskriver den exakt. Container Apps skalar på kölängd via KEDA
(Service Bus-scaler): 0 instanser utanför säsong (lasten är säsongsbunden,
Övning 3), fler under toppen. CP-SAT använder flera kärnor per körning, så
hellre fler instanser med var sitt jobb än stora instanser (skala ut, inte upp
— Övning 3, steg 3). Solvern är tillståndslös (Övning 5) och behöver varken
databas eller inkommande trafik: bara Service Bus-anslutningen.

**Frontend: App Service (beslutat 17/12).** Next.js med App Router kräver en
Node-server (SSR). Static Web Apps är billigare men har mindre moget stöd för
Next.js hybrid-läge, och framför allt skulle det införa en andra driftsmodell.
App Service ger samma modell och pipelinemall som API:t — D3-argumentet (en
utvecklare: färre olikheter att förvalta) avgör.

### Transparens: parallella leveranskedjor
Projektet lever också utanför kursen: koden utvecklas mot GitHub, och
frontend kan driftsättas på Vercel privat. Kursens leveranskedja är
**Azure Repos → Azure Pipelines → App Service**, och det är den som
uppfyller Uppgift 2:s krav. Samma repo speglas till båda (git tillåter
flera remotes med full historik), och CI-definitionerna samsas i repot —
GitHub Actions läser bara `.github/workflows/`, Azure Pipelines bara
`azure-pipelines.yml`. Uppgiftens FAQ låser Azure, Azure Repos och Azure
Pipelines; övriga teknikval är fria, och att samma kodbas har flera
leveranskedjor är en medveten egenskap, inte en avvikelse.

### Datalagring
**Azure Database for PostgreSQL Flexible Server** (Burstable B1ms under
kursen). Motiverat i Övning 5: relationell grunddata, schemat sparas i en
transaktion (ACID, K5), jobbstatus måste gå att slå upp efter omladdning.
Hanterad tjänst ger backup och patchning utan drift (D3). Ingen Blob Storage
behövs: uppladdade filer lever bara i minnet under anropet (GDPR → del 5).

### Kommunikation
Från Övning 6: synkront HTTPS/REST där användaren väntar på svaret
(frontend → API, API → Skolverket med 5 s timeout + dygnscache,
API → AI-tjänst), asynkront via **Service Bus** där körningen är lång och
resultatet inte får försvinna (API ↔ solver, jobb- + resultatkö, ADR 0012).
Peek-lock ger automatisk omkörning (K5), dead-letter queue fångar poison
messages (Övning 3, B-a-omprövningen). SKU: Basic, eftersom lösningen bara
använder köer (topics kräver Standard) — verifieras vid provisioneringen i
Uppgift 2.

### Config och secrets
Konfiguration som inte är hemlig (portar, URL:er) ligger som **App Settings**.
Hemligheter (`DATABASE_URL`, `JWT_SECRET`, AI-nyckeln, Service Bus-anslutning)
ligger i **Key Vault**, och apparna läser dem med **Managed Identity** via Key
Vault references — ingen nyckel i kod, repo eller pipeline (Least Privilege →
del 5). Lokalt används `.env` som aldrig checkas in (så fungerar det redan
idag). Nästa steg i samma riktning: Entra-autentisering mot PostgreSQL och
Service Bus i stället för anslutningssträngar, så att även de hemligheterna
försvinner — tas som förbättring i del 5/Uppgift 2.

### Övervakning
**Application Insights** (`@azure/monitor-opentelemetry`) i API och solver,
samma resurs: requests, svarstider, fel, beroendeanrop (PostgreSQL, Skolverket,
AI-tjänsten, Service Bus). Ett anrop följs genom API → kö → solver med
**korrelations-id** i loggarna (kostnaden som identifierades i Övning 3,
steg 5 — nu är det en del av lösningen). Larm i **Azure Monitor**, direkt ur
signaltabellen i Övning 3 och felhanteringen i Övning 6:
| Larm | Gräns | Varför |
|---|---|---|
| CPU på API-instans | > 80 % i 5 min | Varningssignalen från Övning 3 — slår innan användarna märker något |
| Serverns svarstid | p95/TTFB över ~0,8 s | Skadesignalen från Övning 3 (Core Web Vitals-gränsen) |
| Meddelanden i jobb-kön | > 10 i > 5 min | Solvern hinner inte med eller är nere (Övning 6) — utvecklaren ska veta före kunderna |
| Dead-letter queue | ≥ 1 meddelande | Poison message: ett jobb som kraschar solvern varje gång, användaren ska informeras |

### Skalning och lastbalansering
**API: scale out till ≥ 2 instanser.** App Service lastbalanserar inbyggt
(round-robin) — kravet är att API:t är **tillståndslöst**, och det är det:
sessioner ligger i JWT, chatthistoriken i PostgreSQL (inte i processminnet),
inga sticky sessions behövs. Skolverket-cachen är per instans, vilket bara
betyder en extra cache-miss per instans (~130 ms kallt, Övning 6) —
acceptabelt; delad cache (Redis) är en framtida förbättring → del 4.
Manuell scale out på B1 under kursen; autoscale på CPU kräver S1 och är rätt
nivå i drift, eftersom lasten är säsongsbunden med förvarning (vårtoppen före
augustitoppen, Övning 3).
**Solver: KEDA-skalning på kölängd** (0–N instanser). Jobben är oberoende
(Övning 3), så fler instanser ger linjär genomströmning under toppen och noll
kostnad utanför säsong.
**PostgreSQL** skalas vertikalt vid behov; en enda databas är en single point
of failure (Övning 6, fråga 3) — resonemanget om det hör till del 4.

## Rapportdel 4 – Skalbarhet, prestanda och robusthet (utkast 17/12, Claude — Sandra granskar)

Lastprofilen styr allt i det här avsnittet: den är **säsongsbunden med
förvarning** (Övning 3) — toppen i augusti när alla skolor schemalägger,
en mindre topp i maj, nästan ingenting däremellan. Vårtoppen fungerar som
generalrepetition inför augustitoppen.

### Vad skalas, och åt vilket håll?
| Del | Skalning | Varför |
|---|---|---|
| API | **Horisontellt** (scale out, ≥ 2 instanser) | Instanser kan läggas till mitt under toppen utan att röra det som kör; att skala upp startar om maskinen och avbryter pågående arbete (Övning 3). Lastbalanseringen är inbyggd i App Service |
| Solver | **Horisontellt, 0–N** (KEDA på kölängd) | Jobben är oberoende, så genomströmningen växer linjärt med antalet instanser. Noll instanser utanför säsong = noll kostnad |
| PostgreSQL | **Vertikalt** vid behov | En relationell databas skalas enklast uppåt; läsvolymen är låg (en skola läser sitt schema, inte tusentals elever — brukarna läser via Skola24 i v1) |

**Förutsättningen för horisontell skalning är att API:t är tillståndslöst**,
och det är verifierat i kod: sessioner ligger i JWT (ingen server-session),
chatthistoriken i PostgreSQL (`assistant_chats`, inte processminne),
genereringsjobbens status i PostgreSQL (`generation_jobs`, Övning 5). Vilken
instans som helst kan ta vilket anrop som helst — inga sticky sessions.

### Lastbalansering
App Service-planens inbyggda lastbalanserare fördelar anropen (round-robin)
över instanserna; med en **health check-path** (`/health`) tas en sjuk instans
ur rotation automatiskt. Det räcker för v1 — en separat lastbalanserare
(Application Gateway/Front Door) vore en komponent till att drifta utan
motsvarande vinst (D3).

### Caching
- **Skolverkets API är redan cachat** (implementerat 12/12, Övning 6):
  dygnscache i minnet, 5 s timeout, *stale-while-error*. Uppmätt: kallt anrop
  ~130 ms, cachat ~1 ms. Programstrukturer ändras någon gång per år, så ett
  dygns TTL är konservativt.
- **Cachen är per instans.** Vid 2 instanser betyder det som mest en extra
  cache-miss per instans och dygn — inte värt en delad cache (Redis) i dag.
  Beslutsregeln: delad cache blir motiverad först när instanserna är många
  eller cachen används för data som måste vara samstämmig mellan instanser.
- **Schemat genereras, inte beräknas per läsning**: färdiga scheman ligger i
  PostgreSQL och läses med en enkel fråga. Det är systemets viktigaste
  "cache" — den dyra beräkningen (CP-SAT, upp till 300 s) görs en gång och
  resultatet återanvänds.

### Robusthet — när beroenden är sega eller nere
Kursens krav är formulerat för en betaltjänst; casets motsvarigheter är
Skolverkets API, AI-tjänsten och den egna solvern.

| Beroende nere/segt | Vad händer | Status |
|---|---|---|
| **Skolverkets API** | Timeout 5 s → svar ur cachen även om det är utgånget (*stale-while-error*, markeras med header). Kurser från förra veckan är bättre än ingenting. Utan cache och timeout: spinner i ~4 min och risk för kaskadfel när anropen binder API:ts resurser | ✅ Implementerat (12/12) |
| **AI-tjänsten (LLM)** | Tvåstegsskydd: modellupplösaren provar primärmodellen med ett 1-token-anrop och faller tillbaka på en billigare reservmodell hos en annan vendor (provas om efter 10 min). Är hela leverantören nere får schemaläggaren ett tydligt besked — och **intaget är aldrig blockerat**: samma grunddata kan alltid matas in för hand i tabellerna. AI:n är ett bekvämlighetslager, inte en kritisk väg | ✅ Fallback implementerad (16/12); timeout per anrop → åtgärd |
| **Solvern** | Jobbet ligger kvar i jobb-kön (`queued`) tills solvern är uppe igen — inget försvinner (Övning 6: "solvern nere i 20 min"). Kraschar solvern mitt i en körning släpper peek-lock-låset och jobbet körs om automatiskt (ADR 0012). Ett jobb som kraschar solvern varje gång hamnar i dead-letter-kön i stället för att snurra för evigt | ✅ Designat (ADR 0012); byggs i Uppgift 2 |
| **API:t** (t.ex. driftsättning) när solvern blir klar | Resultatet ligger kvar på resultat-kön tills API:t hämtar det — fem minuters räknande går aldrig förlorat (ADR 0012, svarskön) | ✅ Designat; byggs i Uppgift 2 |
| **PostgreSQL** | **Single point of failure** (Övning 6): utan databas fungerar ingenting. Medveten acceptans i v1: hanterad tjänst med automatisk backup, och zonredundant HA finns som tillval när driftskraven motiverar kostnaden. Säsongsprofilen gör risken hanterbar — ett avbrott i oktober är inget avbrott alls | ⚠️ Accepterad risk, dokumenterad |

### Prestanda under toppen — hur vet vi att det håller?
Siffrorna från Övning 3 blir driftens gränsvärden: TTFB/p95 under ~0,8 s,
CPU-larm vid 80 % i 5 min (slår före användarna märker något), kölängdslarm
när solvern inte hinner med. Lasttest före augusti (k6/autocannon i Uppgift 2)
mot 2 instanser ger baslinjen. Skulle API:t ändå bli trångt är nästa steg
redan beslutat och billigt: fler instanser i samma plan — inte en omskrivning.

## Rapportdel 5 – Säkerhet (utkast 17/12, Claude — Sandra granskar)

### Autentisering och auktorisering
- **Autentisering**: e-post + lösenord, hashat med bcrypt (cost 10) — aldrig
  lösenord i klartext i databasen (`server/src/routes/auth.ts`). Inloggning
  ger en **JWT** som skickas som Bearer-token; middleware verifierar signaturen
  och sätter användarens id på anropet (`server/src/middleware/auth.ts`).
  Ingen serversession behövs — en förutsättning för skalningen i del 4.
- **Auktorisering**: ägarskapskontroll på varje skyddad route — ett projekt
  nås bara av sin ägare (parkerad idé från Övning 2, i dag implementerad som
  mönster i alla routes). Skolverket-proxyn är den enda oautentiserade ytan,
  ett medvetet val: datan är offentlig och proxyn finns bara för CORS.
- **Roller**: i v1 finns en roll — schemaläggaren. Lärare och elever är
  *brukare* via Skola24 (System Context, Övning 4) och har inga konton. En
  rollmodell (rektor läser, schemaläggare skriver) är ett v2-behov och ritas
  in i System Context först när den finns — inga döda rättigheter i förväg.

### Personuppgifter och GDPR
- Systemet hanterar **lärares** namn och tjänstgöring. **Elevdata finns inte**:
  klasser är grupper (TE26A), inga elevnamn eller personnummer — den största
  GDPR-risken i skolsystem är bortvald på datamodellnivå.
- **Uppladdade filer** (personallistor) lever bara i minnet under anropet
  (`multer.memoryStorage()`, Övning 5) och skrivs aldrig till disk.
- **Öppen punkt (ADR-kandidat D5, från Övning 4):** lärarnamn i filer och
  chatt skickas i dag oanonymiserade till LLM-leverantören. Alternativ:
  anonymisera före anropet, eller kräva DPA och EU-lagring hos leverantören.
  Modellvalet är redan konfigstyr­t, så ett leverantörsbyte av GDPR-skäl är
  en konfigrad — men beslutet om anonymisering är inte taget.

### Secrets
- **Lokalt**: `.env`, aldrig i repot. **I Azure**: Key Vault, och apparna
  läser med **Managed Identity** (rollen *Key Vault Secrets User* — läsa
  hemligheter, inget mer). Inga nycklar i kod, repo, pipeline eller
  app-inställningar i klartext (del 3).
- Pipelinens koppling till Azure görs med **workload identity federation**:
  ingen service principal-nyckel som kan läcka, och anslutningen är begränsad
  till resursgruppen. (→ underlag för VG-analysen av CI/CD-säkerhet.)

### Kommunikation
- All trafik i Azure går över **HTTPS** (App Service terminerar TLS).
  **Åtgärd hittad vid hello-testet (17/12):** webappen skapas med
  `httpsOnly: false` som standard — ska sättas till `true` (+ minsta
  TLS-version) vid riktiga driftsättningen, annars svarar den även på http.
- **CORS** är en allowlist (`ALLOWED_ORIGINS`), inte `*`.
- Solvern tar inga inkommande anrop alls (del 3): dess enda yta är
  Service Bus-anslutningen. API ↔ solver har därmed ingen öppen port.

### Åtkomst till Azure-resurser — Least Privilege i praktiken
| Vem | Har | Har INTE |
|---|---|---|
| Sandras konto | Contributor + RBAC Admin på **resursgruppen** | Något alls på prenumerationen (det stoppade t.o.m. DevOps-org-skapandet — Least Privilege är på riktigt i den här miljön) |
| API:ts Managed Identity | Key Vault Secrets User, Service Bus-sändare/-mottagare | Åtkomst till andra resurser |
| Solverns identitet | Service Bus-mottagare (jobb) + -sändare (resultat) | **Ingen databasåtkomst** — resultatet går via API:t som äger datan (Övning 4: dataägande styr, API:t skriver) |
| Pipelinens service connection | Begränsad till resursgruppen, federerad identitet | Prenumerationsbred åtkomst, lagrade nycklar |

### Agentsäkerhet — casets egen yta
AI-intaget är en attackyta som klassiska skolsystem saknar, och den är
hanterad i flera lager (ADR 0010, 0013, 0014):
- **Begränsad verktygsyta**: modellen kan bara skriva via typvaliderade
  verktyg som går genom samma valideringsvägar som UI:t — den kan inte köra
  kod, läsa filer eller nå databasen fritt (ADR 0014 förkastade code
  agents-paradigmet av just det skälet).
- **Prompt injection**: uppladdade filer är opålitlig indata som går till
  modellen. En instruktion gömd i en personallista kan i värsta fall få
  modellen att anropa fel verktyg — men aldrig något utanför verktygsytan,
  och varje skrivning loggas.
- **Proveniens**: varje skrivverktyg kräver en källhänvisning och loggas i
  `agent_writes` (ADR 0013) — "varifrån kom 480 poäng på Karin?" har ett svar.
- **Deterministisk domare**: om intaget är komplett avgörs av preflight
  (ren kod), aldrig av modellens egen bedömning.
- **Mätbarhet**: eval-sviten mäter fabrikation mot facit och körs som
  regressionsvakt vid prompt- och verktygsändringar (fångade en riktig
  regression 16/12).

### Indata och injektioner
All databasåtkomst går genom Drizzle ORM med parametriserade frågor — ingen
SQL-sammanslagning av användarindata. API:t validerar ägarskap före varje
operation; agentens verktygsanrop valideras dessutom mot scheman (typ, format,
obligatoriska fält) innan de når databasen.

## Rapportdel 7 – Best practices och långsiktiga behov (utkast 17/12, Claude — Sandra granskar)

### Principer som arkitekturen följer
Strukturerat mot Azure Well-Architected Frameworks fem pelare, med casets
konkreta uttryck för varje:

| Pelare | Så syns den här |
|---|---|
| **Tillförlitlighet** | Kö-baserad kommunikation där arbete inte får försvinna (ADR 0012); peek-lock ger automatisk omkörning utan egen kod; stale-while-error mot Skolverket; LLM-fallback till reservmodell; deterministisk preflight stoppar omöjliga körningar innan de startar |
| **Säkerhet** | Least Privilege på varje nivå (del 5); dataägande — bara API:t rör databasen; ingen elevdata i systemet; agentens skrivningar går genom validerade vägar och loggas med källa |
| **Kostnadsoptimering** | Säsongsprofilen utnyttjas: solvern skalar till noll utanför säsong; minsta SKU:er med dokumenterade uppgraderingsvillkor; D3 (en utvecklare, låg budget) är en uttalad drivkraft som vägt i varje beslut |
| **Driftsäkerhet (Operational Excellence)** | Larm med gränsvärden beslutade i förväg (del 3-tabellen, direkt ur Övning 3:s signaler); korrelations-id genom API → kö → solver; eval-sviten som regressionsvakt för agenten; IaC-ambition i Uppgift 2 (resurser skapas skriptat, inte klickade) |
| **Prestanda** | Skala ut, inte upp; tillståndslöst API verifierat i kod; dyra beräkningar görs en gång och läses billigt (schemat i PostgreSQL); cache där data är stabil (Skolverket) |

Två arbetsprinciper utanför ramverket som burit projektet:
- **Beslut dokumenteras när de fattas** (ADR 0001–0014): varje större val har
  problem, alternativ, motivering och omprövningsvillkor. En ny utvecklare
  (eller examinator) kan läsa *varför*, inte bara *vad*.
- **Sömmar i stället för förtida generalisering** (Övning 3): den dyra
  flexibiliteten byggs som en tydlig söm i koden (solver-anropet), inte som
  spekulativ abstraktion. Utbrytningen till kö byter en funktions insida.

### Hur arkitekturen växer — med beslutsregler, inte gissningar
Varje tillväxtsteg har ett i förväg dokumenterat villkor som utlöser det:

| Nästa steg | Utlöses av | Grund |
|---|---|---|
| Autoscale (S1) i stället för manuell scale out | Vårtoppen visar CPU-larm trots 2 instanser | Övning 3:s signaltabell |
| Delad cache (Redis) | Många instanser, eller cache som kräver samstämmighet | del 4 |
| Zonredundant PostgreSQL | Driftskrav som motiverar kostnaden (betalande skolor med SLA) | del 4, accepterad SPOF |
| Fler tjänster (mikrotjänster) | En del av systemet behöver egen skalning/livscykel — som solvern redan fick | Övning 3-mönstret återanvänds |
| Eventdriven arkitektur | Fler konsumenter av samma händelser (notiser, export, statistik) | Service Bus finns redan — topics i stället för köer är steget |
| Agentramverk (LangGraph) | Långlivade autonoma flerstegsflöden | ADR 0014:s omprövningsvillkor |
| Rollmodell + lärar-/elevvyer | Skolor efterfrågar det; då blir brukarna personer i System Context | Övning 4, del 5 |
| Skola24-export | Byggs mot API:t, aldrig mot tabellerna — kontraktet skyddar | Övning 5 |

Poängen med tabellen: systemet är **en modulär monolit med en utbruten
beräkningstjänst** i dag, och det är rätt storlek för en utvecklare och noll
betalande kunder. Men varje framtida steg är redan skissat, prissatt och
försett med sin utlösande signal — tillväxt är en serie små, reversibla beslut
i stället för en stor omskrivning.
