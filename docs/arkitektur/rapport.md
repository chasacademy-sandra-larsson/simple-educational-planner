# Schemaplanering — systemarkitektur
### Uppgift 1: Planera och designa systemarkitekturen

**Kurs:** Systemarkitektur och systemuppbyggnad, ITHS
**Student:** Sandra Larsson
**Case:** Schemaplanering — en plattform för schemaläggning på gymnasiet (eget case, godkänt av Robert Tublén; arbetet utfört enskilt enligt överenskommelse)
**Datum:** 2026-12-17

> Rapporten bygger på kursens gruppövningar 1–6, dokumenterade steg för steg i
> `docs/arkitektur/arbetsdokument.md` i projektets repo. Hänvisningar till
> "Övning N" pekar dit. Systemet är delvis byggt; rapporten skiljer genomgående
> på det som är implementerat och det som är designat för Uppgift 2.

---

## 1. Kravanalys

### Verksamhetskrav
Schemaplanering säljs till gymnasieskolor — kommunala och fristående, enskilda
skolor och huvudmän. Verksamhetsmålet: minska skolornas kostnad och tid för
schemaläggning, och ge lärare och elever en bättre skoldag (färre håltimmar).
Av det följer kraven:
- Många skolor ska kunna arbeta i plattformen samtidigt — belastningen är
  **säsongsbunden** med toppar i slutet av vårterminen och vid läsårsstart,
  och då måste plattformen vara tillgänglig.
- En skola får **aldrig** se en annan skolas data.
- Schemat ska gå att justera löpande under läsåret.
- Plattformen ska drivas av **en person** till låg kostnad.

### Tekniska krav och designbegränsningar
| Id | Begränsning |
|---|---|
| D1 | Driftsätts i Microsoft Azure *(kursens krav)* |
| D2 | Versionshanteras i Azure Repos, byggs och driftsätts med Azure Pipelines *(kursens krav)* |
| D3 | Utvecklas och förvaltas av en enda person |
| D4 | Kursdata kommer från Skolverkets API — format, innehåll och tillgänglighet styrs inte av oss |
| D5 | GDPR: lärarnas namn är personuppgifter; plattformen är personuppgiftsbiträde, datan bör stanna inom EU, underleverantörer (t.ex. AI-leverantören) omfattas; dataminimering |

### Funktionella krav
- **F2** Solvern minimerar klassernas håltimmar *(ADR 0007)*
- **F3** Deltidslärare får lediga dagar enligt tjänstegrad — hårt villkor *(ADR 0002)*
- **F4** Schemat ska fungera för hela skolan: aldrig dubbelbokningar, lektioner utanför skoldagen, borttagen lunch, fel sal för ämnet, för korta raster eller samma kurs två gånger samma dag *(hard constraints 1–11, används som testfall)*
- **F5** Uppskattning av hur många salar som behövs
- **F6** Visa vilka salar som står tomma eller ofta är lediga
- **F1** *(v2)* Generera om delar av schemat utan att hela körs om

### Icke-funktionella krav (kvalitetsegenskaper)
- **Prestanda:** generera ett schema för en skola med 2 000 elever på högst 5 minuter, även under toppen.
- **Säkerhet:** en användare kan aldrig läsa eller ändra en annan skolas data — gäller gränssnittet och direkta API-anrop. *Test: inloggad som skola A, anropa skola B:s projekt → nekas.*
- **Övervakning:** larm inom 5 minuter vid driftstopp eller överbelastning, dygnet runt.
- **Korrekthet:** ett schema blir aktivt bara när genereringen körts klart; en avbruten körning ger aldrig ett ofullständigt schema utan visas som avbruten.

### Arkitekturella drivkrafter
De krav som faktiskt formar arkitekturen (Övning 2, steg 5):

| Drivkraft | Varför den påverkar arkitekturen |
|---|---|
| **K1 Prestanda/skalbarhet** | Tunga solverkörningar får inte ta CPU från resten; solvern behöver köras separat och skalas för sig |
| **K3 Säkerhet** | Varje anrop måste veta vilken skola datan tillhör — påverkar datamodell och hela API:t |
| **K4 Övervakning** | Kräver en övervakningstjänst som ser systemet utifrån |
| **K5 Korrekthet** | Körningarnas status måste finnas utanför processen, annars försvinner den vid omstart |
| **D1 Azure** | Bestämmer var allt körs och vilka tjänster som finns |
| **D3 En utvecklare** | Begränsar hur många delar som rimligen kan byggas och driftas |

Övriga krav (F2–F6) är logik som ryms i vilken arkitektur som helst och är
därför inte drivkrafter. **Kärnkonflikten:** K1 drar mot fler separata delar,
D3 mot färre — den avgörs i del 2.

---

## 2. Arkitekturen

### Uppdelning och stil
Systemet är en **modulär monolit med en utbruten beräkningstjänst**:
- **API** (Express + TypeScript) — äger all data och all affärslogik:
  autentisering, grunddata, AI-intag, schemaläsning.
- **Solver** (Python + OR-Tools CP-SAT) — tillståndslös beräkningstjänst som
  genererar scheman, utbruten ur API:t.
- **Kö** (Azure Service Bus) — jobb-kö och resultat-kö mellan dem.
- **Frontend** (Next.js) — kontrollrummet där schemaläggaren arbetar.
- **Databas** (PostgreSQL) — en databas, ägd av API:t ensamt.

Tre alternativ jämfördes mot drivkrafterna (Övning 3): **A** allt i en app,
**B** API och solver separat, **C** börja med A och bryt ut vid behov. A
faller på K1 och K5: solverkörningar på API:ts maskin gör hela plattformen
långsam under toppen, och när hälsokontrollen då inte svarar startar Azure om
instansen och avbryter alla pågående körningar — en ond cirkel. C var
seriöst övervägt (D3!) men **B valdes** (beslut B-b, ADR 0011): med en kö
emellan fås automatisk omkörning av avbrutna jobb utan egen kod, vilket
sänkte priset för att uppfylla K5 så mycket att utbrytningen blev motiverad
från dag ett.

**Varför inte mikrotjänster?** Fler tjänster än så motiveras inte av någon
drivkraft — och D3 (en utvecklare, låg budget) talar aktivt emot: varje del
kostar pipeline, driftsättning och övervakning. Tillväxtvägen är dokumenterad
i del 7 i stället för byggd i förväg.

### Dataägande
**En databas, en ägare** (Övning 5): bara API:t läser och skriver i
PostgreSQL. Solvern är tillståndslös — den får allt i jobbmeddelandet och
lämnar resultatet på resultat-kön; API:t skriver schemat i en transaktion
(allt eller inget, K5). Systemet följer därmed redan mönstret *databas per
tjänst*. Framtida konsumenter (Skola24-exporten) går mot API:t, aldrig mot
tabellerna — API:t är kontraktet, tabellerna kan ändras fritt.

### Kommunikation
| Mellan | Synkron/asynkron | Teknik | Motivering |
|---|---|---|---|
| Frontend → API | Synkron | HTTPS/JSON (REST) | Användaren vill se "Sparad ✓" direkt; anropet tar millisekunder |
| API → Skolverkets API | Synkron | HTTPS/JSON via proxy, 5 s timeout + dygnscache | Användaren väntar på listan |
| API → AI-tjänst | Synkron (streamande) | HTTPS (Vercel AI SDK) | Användaren väntar på svaret i chatten |
| API ↔ Solver | **Asynkron** | Service Bus: jobb-kö + resultat-kö | Körningar tar upp till 300 s; resultatet får inte försvinna vid omstart (ADR 0012) |

Resultatet går tillbaka **via resultat-kön, inte HTTP**: om API:t är nere
(t.ex. vid en driftsättning) när solvern blir klar ligger resultatet kvar i
kön — fem minuters räknande går aldrig förlorat. Statusövergångar
(`queued → running → succeeded/infeasible`) skickas på samma kö och sparas av
API:t i PostgreSQL, eftersom en kö inte går att slå upp i.

### Beroenden
Externa: Skolverkets API (D4), AI-leverantören (utbytbar, konfigstyrd) och
Skola24 (planerad export). Interna beroenden pekar åt ett håll:
frontend → API → databas/kö; solvern känner bara till kön. Hur systemet
beter sig när beroendena sviker: del 4.

### Trade-offs
Vad B-b kostar (D3): **tre delar i stället för en** — API, solver och kö —
med var sin driftsättning och övervakning, en pipeline till, korrelations-id
i loggarna för att kunna följa ett jobb genom API → kö → solver, och Service
Bus kostar pengar. Det är priset för att under toppen kunna läsa sitt schema
i normal fart medan solvern går för fullt (K1), och för att avbrutna
körningar startas om automatiskt utan egen kod (K5).

---

## 3. Teknologier och Azure-tjänster

Besluten om datalagring och kommunikation är tagna i del 2; det här avsnittet
samlar dem per Azure-tjänst och fyller på med hosting, config/secrets,
övervakning och skalning.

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

---

## 4. Skalbarhet, prestanda och robusthet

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

---

## 5. Säkerhet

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

---

## 6. C4-diagram

### System Context
![C4 System Context](diagram/c4-system-context.svg)

Schemaläggaren är systemets enda inloggade användare. Lärare, elever och
rektor är *brukare* av schemat via Skola24 (planerad export, streckad pil)
och ritas inte som personer i v1. Externa system: Skolverkets API
(programstrukturer) och AI-tjänsten (tolkning av filer och chatt;
leverantören är inte låst).

### Container
![C4 Container](diagram/c4-container.svg)

Containrarna med Azure-tjänster (motiveras i del 3): Frontend (App Service),
API (App Service, ≥ 2 instanser), kön (Service Bus, jobb + resultat), Solver
(Container Apps) och databasen (PostgreSQL Flexible Server). Pilarna visar
dataägandet från del 2: all skrivning går genom API:t, solvern rör aldrig
databasen.

### Komplement: kodgrundat arkitekturdiagram
Som komplement finns ett interaktivt diagram genererat ur kodbasen
(`docs/arkitektur/diagram/systemarkitektur.html`, statisk bild i
`systemarkitektur.svg`), där varje komponent bär verifierade källhänvisningar
till fil och radintervall i repot. Det visar **nuläget** (solvern som
barnprocess) medan C4-diagrammen visar **målarkitekturen** med kön — skillnaden
är exakt det Uppgift 2 bygger.

---

## 7. Best practices och långsiktiga behov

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

---

## 8. Arkitekturella beslut (ADR)

Projektet dokumenterar beslut som ADR:er i `docs/adr/` (0001–0010 är
domänbeslut om själva schemaläggningen; 0011–0014 är arkitekturbeslut).
De fyra viktigaste återges här i sin helhet:

| ADR | Beslut | Drivkraft |
|---|---|---|
| 0011 | API och solver som separata containrar | K1, K5 |
| 0012 | Asynkron kommunikation via jobb- och resultatkö | K5 |
| 0013 | Proveniens för agentens skrivningar | K3, korrekthet i AI-intaget |
| 0014 | Tunn verktygsloop i stället för agentramverk | D3, säkerhet i AI-intaget |

---

### ADR-0011: API och solver som separata containrar

Datum: 2026-11-30 (beslutet fattades 2026-11-29, Övning 3, beslut B-b). Ersätter B-a.

#### Kontext
I dag startas solvern (Python + OR-Tools CP-SAT) som en barnprocess i API:t och körs synkront i HTTP-anropet i 60–300 s. Två arkitekturella drivkrafter drar åt olika håll:

- **K1 Prestanda och skalbarhet:** Solverkörningarna och API:t delar CPU. I augusti startar till exempel tio skolor en generering samtidigt på App Service B1 (1 kärna). Elva processer får dela på en kärna, och alla anrop blir långsamma, även när en lärare bara läser sitt schema.
- **K5 Korrekthet:** När `/health` inte svarar startar Azure om instansen, och då avbryts alla pågående körningar. Om schemaläggarna startar om körningarna blir det överlast igen. Det blir en ond cirkel.
- **D3 En utvecklare:** Drar mot så få delar som möjligt, eftersom varje del kräver en egen pipeline, driftsättning och övervakning.

#### Alternativ
- **A: Allt i en app.** API och solver driftsätts som en enhet.
- **B: API och solver separat** med Azure Service Bus emellan.
- **C: Börja med A** och bryt ut solvern när signalerna visar att det behövs (CPU > 80 % i 5 min, långsamma svar från servern, körningar som avbryts av systemet).

#### Beslut
Vi väljer **B**. Solvern körs som en egen container (Azure Container Apps). API:t (Azure App Service) lägger genereringsjobb på en kö i Azure Service Bus, och solvern hämtar jobben därifrån.

#### Motivering
- **K5:** Med Service Bus startas en avbruten körning om automatiskt (*peek-lock*). Meddelandet tas bort först när körningen är klar. Om solvern kraschar går låset ut, och jobbet levereras igen. Det kräver ingen egen kod.
- **K1:** Inga solverprocesser körs på API:ts maskin. Läraren läser sitt schema i normal fart, och `/health` svarar. Solvern kan **skalas ut** för sig under toppen utan att pågående körningar avbryts, och **skalas in** resten av året för att spara pengar.
- **D3:** Det som gjorde automatisk omstart för dyr i det tidigare beslutet (B-a) gäller inte längre. Kön ger omstarten utan egen kod. Jämfört med C får vi den från dag ett och inte först efter en utbrytning.

#### Konsekvenser / trade-offs
**Fördelar:**
- API:t påverkas inte av solverns tunga körningar.
- Avbrutna körningar startas om automatiskt.
- Solvern skalas oberoende av API:t.

**Nackdelar:**
- Tre delar att driva (API, solver, Service Bus) i stället för en.
- En pipeline till, eftersom solvern driftsätts separat.
- Tre delar att övervaka. För att följa ett jobb genom API → kö → solver behövs korrelations-id i loggarna.
- Service Bus och en extra maskin kostar pengar.
- Ett jobb som får solvern att krascha varje gång (*poison message*) hamnar efter ett antal leveranser i en *dead-letter queue*, och då ska användaren få veta det.

Se även [ADR-0012](0012-asynkron-kommunikation-via-koer.md) om hur API och solver kommunicerar.

---

### ADR-0012: API och solver kommunicerar via köer (jobb-kö och resultat-kö)

Datum: 2026-11-30

#### Kontext
Enligt [ADR-0011](0011-separera-api-och-solver.md) körs API och solver som separata containrar och måste därför kommunicera över nätverket. En körning tar upp till 300 s.

Ett synkront HTTP-anrop fungerar inte:
- Om API-instansen startas om medan solvern räknar, till exempel vid en driftsättning, finns ingen kvar som tar emot svaret. Schemat försvinner, och fem minuters räknande går förlorat.
- Azure App Service avbryter HTTP-anrop som tar längre än 230 s.

Drivkrafter: **K5 Korrekthet** (en körning får inte försvinna på grund av systemet) och **D3 En utvecklare** (så lite egen kod som möjligt).

#### Alternativ
- **A: Polling.** API:t får ett jobb-id direkt och frågar solvern med `GET /jobb/{id}` tills jobbet är klart. Det klarar att API:t startas om, men solvern måste spara resultatet. Om Container Apps skalar ner solvern till noll innan API:t har frågat är resultatet borta.
- **B: Callback/webhook.** Solvern anropar `POST /resultat/{id}` på API:t när den är klar. Om API:t är nere just då försvinner resultatet, om vi inte bygger egna omförsök.
- **C: Två köer i Azure Service Bus.** API → `jobb`-kö → solver → `resultat`-kö → API.

#### Beslut
Vi väljer **C**. Båda riktningarna går via köer i samma Service Bus-namespace. Solvern skriver aldrig direkt till databasen. API:t tar emot resultatet från resultat-kön och sparar det i PostgreSQL.

Resultat-kön används även för **statusmeddelanden**. Solvern skickar `{ type: "started" }` när den börjar räkna och `{ type: "succeeded" | "infeasible" }` när den är klar. API:t sparar jobbets status (`queued` → `running` → `succeeded` / `infeasible` / `aborted`) i PostgreSQL, så att frontend kan visa den även efter en omladdning. Statusen kan inte läsas från kön, eftersom ett meddelande som har hämtats inte går att slå upp.

#### Motivering
- **K5:** Resultatet ligger kvar i resultat-kön tills API:t har hämtat det. Om API:t är nere i 30 s under en driftsättning när solvern blir klar ligger resultatet och väntar, och inget behöver köras om. Peek-lock på jobb-kön ger automatisk omstart om solvern kraschar (se ADR-0011).
- **D3:** Omförsök och lagring av meddelanden sköts av Service Bus och inte av egen kod.
- **Dataägande och Least Privilege:** API:t äger schemadatan, så all skrivning sker där. Solvern behöver ingen åtkomst till databasen.
- Användaren får direkt ett svar med ett jobb-id och väntar inte i ett öppet anrop.

#### Konsekvenser / trade-offs
**Fördelar:**
- Inga resultat försvinner vid omstart eller driftsättning.
- Gränsen på 230 s i App Service spelar ingen roll.
- Solvern behöver ingen databasåtkomst.

**Nackdelar:**
- API:t måste ha en **lyssnare** som hela tiden läser från resultat-kön, och det är ny kod att skriva, testa och övervaka.
- En kö till att konfigurera, och Service Bus kostar pengar.
- Svårare felsökning: ett jobb måste följas genom API → kö → solver → kö → API med korrelations-id i loggarna.
- Frontend måste få veta när jobbet är klart (till exempel genom polling mot API:t). Det tas upp i Övning 6.

---

### ADR-0013: Proveniens för agentens skrivningar

Datum: 2026-11-30

#### Kontext
Intags-agenten ([ADR-0010](0010-ai-intake-agent.md)) skriver grunddata direkt i databasen. Principen "orkestrerare, inte orakel" — agenten får aldrig hitta på organisatoriska fakta — upprätthålls idag av fyra lager: systemprompten, den begränsade verktygsytan, preflight som deterministisk domare, och granskningsytan i kontrollrummet. Eval-sviten (`server/evals/intake/`) gör dessutom fabrikation **mätbar**: varje skrivet värde måste gå att härleda ur inputfiler eller rektorssvar.

Men fabrikationsdetektorn fungerar bara i evals, där ett facit finns. I produktion finns ingen spårbarhet per skrivning: när schemaläggaren undrar "varifrån kom 480 poäng på Karin?" finns inget svar i systemet. En språkmodell är probabilistisk — frågan är inte om den någon gång skriver ett ogrundat värde, utan hur det upptäcks när det händer.

#### Alternativ
- **A: Ingen proveniens.** Lita på de fyra befintliga lagren. Ett ifrågasatt värde kan inte spåras; användaren får lita på eller skriva över.
- **B: Obligatorisk `source`-parameter på varje skrivverktyg + audit-tabell.** Modellen måste ange var värdet kommer ifrån ("rad 3 i personal.csv", "användarens svar i chatten"). Skrivningen loggas i en egen tabell.
- **C: Förslags-läge** (alla skrivningar godkänns av användaren före commit). Avvisades redan i ADR-0010 — återinför klickandet som intaget ska bort från.

#### Beslut
Vi väljer **B**. Varje skrivverktyg (`add_teacher`, `set_service_points`, `assign_course_teacher`, `add_room`, `update_project_settings`) får en obligatorisk `source`-parameter, och varje skrivning loggas i tabellen `agent_writes` (verktyg, entitet, värde, källa, tidpunkt, projekt).

#### Motivering
- Proveniens flyttar fabrikationskontrollen från eval-tid till **runtime**: ett värde utan angiven källa går inte att skriva, eftersom verktygsanropet inte validerar.
- Att tvinga modellen att formulera källan är i sig en skyddsmekanism: den måste "visa sitt arbete", vilket gör gissningar mer kostsamma än frågor.
- Granskningsytan kan visa källan ("varifrån kom det här?") — chatten förblir inmatningskanal, tabellerna förblir platsen där människan verifierar (ADR-0009/0010).
- `agent_writes` är append-only och påverkar inte domänmodellen: grunddatatabellerna ändras inte.

#### Konsekvenser / trade-offs
Fördelar:
- Spårbarhet per skrivning i produktion, inte bara i evals.
- Evals kan skärpas: förutom sluttillståndet kan detektorn verifiera att varje logg-rad har en källa som faktiskt förekommer i konversationen.
- Underlag för framtida UI ("visa källa" på en tabellrad).

Nackdelar:
- Något större verktygsanrop (fler tokens per skrivning).
- Källan är **modellens egen utsaga** — den kan ange en källa som inte stämmer. Proveniens gör fel spårbara och ifrågasättbara, inte omöjliga. (Evalsens fabrikationsdetektor förblir den oberoende kontrollen.)
- En tabell till att förvalta; den växer med användningen (append-only, kan gallras per projekt).

---

### ADR-0014: Tunn verktygsloop i stället för agentramverk med orkestrering

Datum: 2026-12-16

#### Kontext
Intags-agenten ([ADR-0010](0010-ai-intake-agent.md)) är byggd som en tunn loop: Vercel AI SDK:s `streamText` med typade tool calls, i samma Express-process som övriga API:t. Agentens verkliga skyddsmekanismer är egna och ramverksoberoende: grundning mot Skolverkets listor, proveniensloggen ([ADR-0013](0013-proveniens-for-agentskrivningar.md)), deterministisk preflight som domare, och eval-sviten som regressionsvakt.

I takt med att agenten fått fler ansvar (guidat intag i fast ordning: klasser → kursplaner → termindatum → lärare → kurstilldelning → salar) uppstår frågan om ett dedikerat agentramverk — smolagents (Hugging Face) eller LangGraph (LangChain) — vore en bättre grund. Intagsordningen ser ut som en tillståndsmaskin, vilket är exakt vad LangGraph modellerar.

#### Alternativ
- **A: Vercel AI SDK, tunn loop (nuläget).** Verktygsloop, providerabstraktion (OpenRouter/Anthropic byts med en konfigrad) och streamingkedjan till React (`useChat`, UIMessage-protokollet, verktygsrader i panelen, persistens via `onEnd`) kommer från SDK:n. All sekvensering är mjuk vägledning i systemprompten; preflight avgör vad som är klart.
- **B: LangGraph.** Intagsordningen som explicit tillståndsgraf med checkpointing och avbrott för mänskligt godkännande. Finns i JS, så Express-processen kan behållas.
- **C: smolagents.** Python-bibliotek med *code agents*: modellen skriver kod som exekveras för att anropa verktyg. Skulle kräva en andra process (som solvern) och tool-definitioner utanför Drizzle-modellerna.

#### Beslut
Vi behåller **A**: tunn verktygsloop på Vercel AI SDK, med sekvenseringen i prompten och preflight som enda domare.

#### Motivering
- Komplexiteten som gör agenten pålitlig — grundning, proveniens, preflight, evals — bor i vår egen kod och följer med oavsett ramverk. Ett ramverksbyte köper inget på de punkterna; själva loopen är i princip ett funktionsanrop.
- Det AI SDK faktiskt levererar (typad streaming ända in i React-panelen) är dess hemmaplan och hade blivit handbygge med både B och C.
- En explicit graf (B) hade gjort intagsordningen stel. Dagens design är medvetet mjuk: användaren kan hoppa i ordningen (klistra in en lärarlista före klasserna) utan att en state machine bråkar, eftersom preflight — inte grafen — avgör vad som återstår. Eval-fallet med den frågvisa rektorn bygger på just den flexibiliteten.
- Code agents (C) är dessutom rakt emot principen att agenten bara skriver via samma validerade vägar som UI:t: modellskriven exekverbar kod är en helt annan säkerhetsyta än typvaliderade tool calls.

#### Konsekvenser / trade-offs
Fördelar:
- Ett beroende mindre att förvalta; agentkoden är läsbar som vanlig route-kod.
- Modell- och leverantörsbyte förblir en konfigrad; eval-sviten kan jämföra modeller utan ramverkshänsyn.
- Ingen inlåsning i ett orkestreringsparadigm medan agentens form fortfarande ändras snabbt.

Nackdelar / omprövningsvillkor:
- Ingen checkpointing: en avbruten agenttur återupptas inte (chatthistoriken sparas, men mitt-i-turen-tillstånd försvinner). Acceptabelt så länge en tur är kort.
- Sekvensering i prompt är svagare än i kod — den upprätthålls av evals, inte av typer.
- **Omprövning:** om agenten växer till långlivade autonoma flerstegsflöden — flera samarbetande agenter, avbrott för mänskligt godkännande mitt i en körning, återupptagbara jobb som överlever omstarter (t.ex. obevakad schemaläggning av hela skolor) — är LangGraphs checkpointing och grafmodell rätt verktyg, och detta ADR ska omprövas.
