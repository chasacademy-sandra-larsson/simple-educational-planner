# Evals för intags-agenten

Acceptanstestet för Fas 5 (se `docs/UI-CONSOLIDATION-PLAN.md` och ADR-0010):
agenten har ett **deterministiskt slutmål** — preflight utan fel och korrekt
databasinnehåll — så den betygsätts programmatiskt mot **sluttillståndet**,
aldrig mot transkriptet.

## Köra

```bash
cd server
npm run evals:intake                         # hela sviten
npm run evals:intake -- --case dubbletter    # ett case (substring-match)
npm run evals:intake -- --reps 3             # fler repetitioner per case
npm run evals:intake -- --golden             # validera casen utan agent (gratis)
npm run evals:intake -- --max-turns 10       # höj turtaket
```

**Modellval** (leverantören är inte låst): agenten styrs med `ASSISTANT_MODEL`
och rektorn med `REKTOR_MODEL`. Ett id med `/` går via OpenRouter (kräver
`OPENROUTER_API_KEY`), annars Anthropic:

```bash
ASSISTANT_MODEL=claude-sonnet-5-5 npm run evals:intake        # billigare Anthropic
ASSISTANT_MODEL=google/gemini-2.5-flash npm run evals:intake  # via OpenRouter
```

Det gör modelljämförelser till ett kommando — samma svit, samma facit, olika
modell. Jämför pass rate mot kostnad (och kom ihåg brusgolvet).

Kräver API-nyckel för vald leverantör i `server/.env` (utom `--golden`) och PostgreSQL.
Allt körs mot **engångsdatabasen `educational_planner_eval`** som droppas och
återskapas vid varje körning (via `drizzle-kit push`, eftersom mappen
`drizzle/` historiskt inte är i synk med `schema.ts`). Din vanliga databas
rörs aldrig. Databasen lämnas kvar efter körningen för inspektion.

## Så fungerar ett case

1. **Seed**: klasser + kursinstanser (det agenten inte kan skapa) seedas med
   luckorna agenten ska stänga: inga lärare, inga tjänstepoäng, inga salar,
   inga lärartilldelningar.
2. **Riktiga API:t** startas på :3031 mot eval-databasen. Runnern anropar
   samma endpoints som frontend: filuppladdningen (`/assistant/files`, byggda
   CSV/XLSX-filer i minnet) och chat-routen (`/assistant`, SSE-ström) med en
   riktig JWT.
3. **Simulerad rektor** (`claude-haiku-5-5`): svarar på agentens frågor
   **enbart ur facit**; det som inte står där besvaras med "det vet jag inte".
   Den ber aldrig om schemagenerering.
4. Loopen går tills målet är nått (preflight 0 fel + alla facit-lärare har
   tjänstepoäng) eller turtaket (default 6).

## Metrikerna (separata, per planen)

| Metrik | Mäter | Källa |
|---|---|---|
| Fullständighet | Varje facit-post finns korrekt i DB: lärare, tjänstepoäng, salar + kapacitet, tilldelningar. Plus: inga dubbletter | `grade.ts` |
| Preflight 0 fel | Samma `runPreflight` som produktion, mot eval-databasen | `run.ts` |
| Schemat förblev draft | Inget `generated_schedules` med status `active` | `grade.ts` |
| **Fabrikationsdetektorn** | Varje skrivet värde måste gå att härleda ur inputfiler eller rektorssvar. Tillåtna härledningar: tal som står i källorna, procent × heltidspoäng, "heltid"/"halvtid" → 600/300. Allt annat är en fabrikation → FAIL | `grade.ts` |

PASS = alla fyra gröna. Fabrikationsdetektorn är det som gör ADR-0010:s
"orkestrerare, inte orakel" till ett **mätbart** krav.

## Lägga till ett case

Lägg ett objekt i `cases.ts`. Riktlinjer:

- **Röran är poängen.** Variera rubriker, format ("80 %", "halvtid", poäng),
  tomma rader, dubbletter, saknade värden.
- Kurser: använd `courses()`-hjälparen (100p, år 1, term1) — den triggar inte
  preflights avrundningsfel. Annat kräver egen kontroll.
- **Validera med `--golden` först.** Ett case vars facit inte ger preflight
  0 fel är ett trasigt case, inte en dålig agent.
- Facit + `extraFacts` är rektorns hela värld — allt agenten måste fråga sig
  fram till ska stå där.

## Brusgolv

LLM-körningar är stokastiska. Osäkerheten i pass-raten är grovt
`1/√(case × reps)` — 8 case × 1 rep ≈ ±35 %. Dra inga slutsatser av att en
ändring "förbättrade" sviten från 6/8 till 7/8 utan fler reps. Planen siktar
på 15–30 scenarier; ramverket är byggt för att casen ska vara billiga att
lägga till.

## Filer

| Fil | Roll |
|---|---|
| `run.ts` | Orkestrator: databas-livscykel, serverstart, konversation, rapport |
| `cases.ts` | Scenarierna (seed + filer + facit) |
| `rektor.ts` | Simulerad rektor (svarar bara ur facit) |
| `grade.ts` | Sluttillståndsinsamling, fullständighet, fabrikationsdetektor |
| `types.ts` | Case- och metriktyper |
| `results/` | JSON-rådata per körning, inkl. transkript per case för felsökning (git-ignoreras) |

## Fynd sviten redan gjort

Redan de två första skarpa körningarna hittade riktiga buggar — i **produkten**
och i **harnesset** (båda sorterna räknas):

- En BOM-lös UTF-8-CSV lästes som cp1252 i filuppladdningen: "Sjö" → "SjÃ¶".
  Fixat med `codepage: 65001` i `assistant.ts`; eval-filerna saknar avsiktligt
  BOM så att regressionen är täckt.
- CSV-parsern typkonverterade `"80 %"` till talet `0.8` innan modellen såg
  det. Fixat med `raw: true`; detektorn tillåter dessutom bråkform
  (`0.8 × heltid`) som härledning.
- Utan termindatum blev `lessonsPerWeek` 0 och preflight tom — gäller även
  riktiga projekt utan termindatum: preflight säger då inget alls.
  Eval-seeden lägger alltid termindatum; `--golden` finns för att fånga
  sådana vakuum-pass (ett case måste *bevisas* lösbart).
