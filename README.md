# Schemaplanering

En webbplattform som gör det enkelt att lägga schema på gymnasiet.

## Vad

Schemaläggaren (eller skoladministratören) lägger in skolans grunddata — klasser, kursplaner kopplade till Skolverkets program och kurser, lärare med tjänstegrad, salar och läsårets termindatum — och genererar sedan ett schemaförslag automatiskt. Grunddatan kan också matas in genom att chatta med en AI-assistent och ladda upp filer (Excel/CSV).

Lärare, elever och vårdnadshavare loggar inte in. De ser schemat i skolans befintliga plattform (export till Skola24 är planerad).

## Varför

Många mindre skolor lägger idag schemat mer eller mindre manuellt. Det tar mycket administrativ tid, det är dyrt, och det är svårt att få till ett schema utan krockar — och ännu svårare att ändra det under läsåret. Plattformen genererar ett schema där:

- ingen klass, lärare eller sal dubbelbokas
- varje klass får sin lunch inom lunchfönstret
- deltidslärare får lediga dagar enligt sin tjänstegrad
- klassernas håltimmar minimeras (solverns optimeringsmål)

Hela kravbilden — intressenter, behov, krav och arkitekturella drivkrafter — finns i [docs/arkitektur/arbetsdokument.md](docs/arkitektur/arbetsdokument.md).

## Hur det fungerar

### Systemet i sitt sammanhang (C4: System Context)

```mermaid
flowchart TB
    user["👤 Schemaläggare<br/>[Person]<br/>Lägger in grunddata, genererar<br/>och justerar skolans schema"]

    system["Schemaplanering<br/>[Software System]<br/>Genererar gymnasieskolans schema<br/>utifrån klasser, lärare och salar"]

    skolverket["Skolverkets API<br/>[Externt system]<br/>Program, inriktningar, kurser"]
    ai["AI-tjänst / LLM-leverantör<br/>[Externt system]<br/>Idag Anthropic, ej låst"]
    skola24["Skola24<br/>[Externt system, PLANERAT]<br/>Där lärare och elever ser schemat"]

    user -->|"Lägger in data, genererar schema<br/>HTTPS"| system
    system -->|"Hämtar program och kurser<br/>REST/JSON"| skolverket
    system -->|"Tolkar uppladdade filer och chatt<br/>HTTPS"| ai
    system -.->|"Exporterar färdigt schema<br/>(planerat)"| skola24
```

### Byggstenarna (C4: Container) — målarkitekturen

```mermaid
flowchart TB
    user["👤 Schemaläggare<br/>[Person]"]

    subgraph sp["Schemaplanering [Software System]"]
        frontend["Frontend<br/>[Container: Next.js / React]<br/>Kontrollrummet: schema, resurser, AI-chatt<br/>Azure App Service / Static Web Apps"]
        api["API<br/>[Container: Express + TypeScript]<br/>Äger all data. Auth (JWT), grunddata,<br/>intags-agent, lägger solverjobb<br/>Azure App Service, ≥ 2 instanser"]
        bus["Kö<br/>[Container: Azure Service Bus]<br/>jobb-kö + resultat-kö"]
        solver["Solver<br/>[Container: Python + OR-Tools CP-SAT]<br/>Räknar fram schemat<br/>Azure Container Apps, skalar ut"]
        db[("Databas<br/>[Container: PostgreSQL]<br/>Projekt, klasser, lärare, salar, scheman<br/>Azure Database for PostgreSQL")]
    end

    skolverket["Skolverkets API<br/>[Externt system]"]
    ai["AI-tjänst / LLM<br/>[Externt system]"]
    skola24["Skola24<br/>[Externt system, PLANERAT]"]

    user -->|"Använder<br/>HTTPS"| frontend
    frontend -->|"Anropar<br/>HTTPS/JSON"| api
    api -->|"Läser och skriver<br/>SQL"| db
    api -->|"Lägger genereringsjobb"| bus
    bus -->|"Hämtar jobb (peek-lock)"| solver
    solver -->|"Lägger resultat"| bus
    bus -->|"Hämtar resultat"| api
    api -->|"REST/JSON"| skolverket
    api -->|"HTTPS"| ai
    api -.->|"Export (planerat)"| skola24
```

Diagrammens källor ligger i [docs/arkitektur/diagram/](docs/arkitektur/diagram/).

### Varför den ser ut så

Två arkitekturella drivkrafter drar åt olika håll: solverkörningarna är CPU-tunga (upp till 5 minuter) och får inte ta kraft från resten av plattformen — men systemet utvecklas och förvaltas av en enda person, vilket drar mot så få delar som möjligt. Besluten och avvägningarna finns i ADR:erna:

- **[ADR-0011](docs/adr/0011-separera-api-och-solver.md)** — API och solver körs som separata containrar. Tunga körningar stör inte API:t, solvern kan skalas ut för sig under topperioderna (terminsstart) och skalas in resten av året.
- **[ADR-0012](docs/adr/0012-asynkron-kommunikation-via-koer.md)** — API och solver pratar via en jobb-kö och en resultat-kö, inte via HTTP. En körning får aldrig gå förlorad för att en instans startas om: jobbet ligger kvar i kön tills det är bekräftat, och resultatet ligger kvar tills API:t har hämtat det. Solvern har ingen databasåtkomst — API:t äger all data.
- **[ADR-0001–0010](docs/adr/)** — domänbesluten: vad solvern ansvarar för, lunchhantering, sal per lektion, schemats livscykel (utkast → aktivt → ersatt) med mera.

### Så här går en generering till (dagens kod)

Genereringen är asynkron: API:t svarar direkt med ett jobb-id och frontend pollar jobbets status, som sparas i PostgreSQL (tabellen `generation_jobs`). Därför kan sidan laddas om mitt under en körning utan att något tappas, och ett jobb som avbryts av en serveromstart markeras som `aborted` så att schemaläggaren ser det.

```
Frontend ── POST /schedules/generate ──► API ── jobb ──► kö ──► Solver (OR-Tools CP-SAT)
    ▲              (svar: 202 + jobb-id)   │                        │
    └── pollar GET /generation-jobs/:id ───┘◄── resultat ◄──────────┘
                                           └── sparar schema + status i PostgreSQL
```

Lokalt är kön in-process (en FIFO i API-processen) och solvern startas som en Python-barnprocess. Hela kömekaniken ligger bakom en söm i `server/src/solver/job-queue.ts`: jobbmeddelandet bär all indata, precis som ett Service Bus-meddelande ska göra. När solvern bryts ut till en egen container byts bara den modulens insida ut.

### AI-intaget: agenten som matar systemet

Grunddata matas inte in via formulär utan genom att **prata och ladda upp filer**. I kontrollrummets chattpanel laddar schemaläggaren upp en personallista (CSV/XLSX, hur rörig som helst) eller skriver i fritext — en agent läser in datan, skriver den till databasen och frågar om det som saknas. Designen är beslutad i [ADR-0010](docs/adr/0010-ai-intake-agent.md).

**Principen: orkestrerare, inte orakel.** Agenten får aldrig hitta på organisatoriska fakta — vem som undervisar en kurs, en lärares tjänstegrad, en sals kapacitet kan bara människan veta. Saknas det frågar den, kort och riktat. Och sanningen om *vad* som saknas kommer inte från modellens omdöme utan från **preflight**, den deterministiska kontroll som räknar ut vad som krävs innan ett schema kan genereras. Agentens arbetsloop:

```
läs in det användaren gav → titta först (list-verktyg, inga dubbletter) → skriv
→ kör preflight → ställ riktade frågor om luckorna → upprepa tills preflight är rent
```

**Arbetsfördelningen språk/UI:** chatten är en bra *inmatningsyta* (bulk, röriga filer, "Vera tar matten i båda ekonomiklasserna") men en dålig *granskningsyta*. Därför ersätter agenten inte kontrollrummet — allt den skriver är redigerbart i tabellerna, och ett genererat schema blir aldrig aktivt utan att användaren själv trycker "Använd".

**Var i koden:**

| Del | Fil |
|---|---|
| Agent-loopen: systemprompt, 11 verktyg (läsa, skriva grunddata, preflight, generera — inga destruktiva), streamande route | `server/src/routes/assistant.ts` |
| Filintaget: CSV/XLSX parsas server-side i minnet och sparas aldrig på disk (GDPR) | samma fil, `/assistant/files` |
| Chattpanelen: verktygsanrop renderas som händelser ("La till 32 lärare ur personallista.xlsx") | `app/components/panels/assistant-panel.tsx` |

**Agenten mäts, inte bedöms.** Eftersom slutmålet är deterministiskt (preflight 0 fel + korrekt databasinnehåll) betygsätts agenten programmatiskt mot sluttillståndet, aldrig mot transkriptet: en eval-svit kör riktiga API:t mot en engångsdatabas, med en simulerad rektor som bara svarar ur facit och en **fabrikationsdetektor** som underkänner varje skrivet värde som inte går att härleda ur inputfiler eller rektorssvar. Se [server/evals/intake/](server/evals/intake/README.md) — körs med `npm run evals:intake`.

Kräver `ANTHROPIC_API_KEY` i `server/.env` (endast server-side).

### Repots delar

| Del | Var | Teknik |
|---|---|---|
| Frontend | `/` (rot) | Next.js 16, React 19, TypeScript, Tailwind v4, shadcn/ui |
| API | `/server` | Express 4, Drizzle ORM, JWT-auth |
| Solver | `/server/src/solver/python` | Python, Google OR-Tools (CP-SAT) |
| Databas | PostgreSQL | migrationer i `/server/drizzle` |
| Arkitekturdokumentation | `/docs` | arbetsdokument, C4-diagram, ADR:er |
| Designdokument för datamodellen | `/server/*.md` | läs innan schemaändringar |

## Komma igång

### Förutsättningar

- Node.js 22+
- PostgreSQL som kör lokalt
- Python 3 (för solvern)

### 1. Installera beroenden

```bash
npm install            # frontend (repots rot)
cd server && npm install && cd ..   # backend
```

Solverns Python-beroenden (helst i en venv i `server/.venv` — den hittas automatiskt):

```bash
cd server
python3 -m venv .venv
.venv/bin/pip install -r src/solver/python/requirements.txt
cd ..
```

### 2. Konfigurera miljön

Backend — kopiera `server/env.example` till `server/.env` och fyll i:

```
DATABASE_URL=postgresql://...localhost:5432/educational_planner
JWT_SECRET=...
JWT_EXPIRES_IN=7d
PORT=3001
ALLOWED_ORIGINS=http://localhost:3000
```

Frontend — skapa `.env.local` i repots rot:

```
NEXT_PUBLIC_API_URL=http://localhost:3001
```

AI-chatten behöver dessutom `ANTHROPIC_API_KEY` i `server/.env`. Hemligheter ligger aldrig i källkoden — `.env`-filerna ignoreras av git.

### 3. Skapa databasen och ladda testdata

```bash
cd server
npm run db:migrate     # applicera migrationerna
npm run db:seed        # litet exempelgymnasium
npm run db:seed-27     # eller: stort gymnasium med 27 klasser
```

Seedningen skapar testanvändaren `admin@example.com` / `admin123`.

### 4. Starta

Två terminaler:

```bash
# Terminal 1 — API på http://localhost:3001
cd server && npm run dev

# Terminal 2 — frontend på http://localhost:3000
npm run dev
```

Logga in, öppna ett projekt och klicka **Generera schema** i kontrollrummet. Utan `ortools` installerat svarar genereringen med ett tydligt felmeddelande i stället för att krascha.

### Bra att ha

```bash
cd server
npm run db:studio      # Drizzle Studio — titta i databasen
npm run erd            # regenerera DBML-diagram från schemat
npm run db:reset       # nollställ databasen
```

## Vidare läsning

- [docs/arkitektur/arbetsdokument.md](docs/arkitektur/arbetsdokument.md) — kravanalys, drivkrafter, alternativjämförelser och trade-offs (växer fram övning för övning i kursen Systemarkitektur med Azure)
- [docs/adr/](docs/adr/) — alla arkitektur- och domänbeslut
- [docs/SCHEDULER-V1-PLAN.md](docs/SCHEDULER-V1-PLAN.md) — solverns hårda och mjuka villkor
- `server/*.md` — designresonemang för datamodellen
