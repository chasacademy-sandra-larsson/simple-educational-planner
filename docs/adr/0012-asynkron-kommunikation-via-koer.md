# ADR-0012: API och solver kommunicerar via köer (jobb-kö och resultat-kö)

Datum: 2026-11-30

## Kontext
Enligt [ADR-0011](0011-separera-api-och-solver.md) körs API och solver som separata containrar och måste därför kommunicera över nätverket. En körning tar upp till 300 s.

Ett synkront HTTP-anrop fungerar inte:
- Om API-instansen startas om medan solvern räknar, till exempel vid en driftsättning, finns ingen kvar som tar emot svaret. Schemat försvinner, och fem minuters räknande går förlorat.
- Azure App Service avbryter HTTP-anrop som tar längre än 230 s.

Drivkrafter: **K5 Korrekthet** (en körning får inte försvinna på grund av systemet) och **D3 En utvecklare** (så lite egen kod som möjligt).

## Alternativ
- **A: Polling.** API:t får ett jobb-id direkt och frågar solvern med `GET /jobb/{id}` tills jobbet är klart. Det klarar att API:t startas om, men solvern måste spara resultatet. Om Container Apps skalar ner solvern till noll innan API:t har frågat är resultatet borta.
- **B: Callback/webhook.** Solvern anropar `POST /resultat/{id}` på API:t när den är klar. Om API:t är nere just då försvinner resultatet, om vi inte bygger egna omförsök.
- **C: Två köer i Azure Service Bus.** API → `jobb`-kö → solver → `resultat`-kö → API.

## Beslut
Vi väljer **C**. Båda riktningarna går via köer i samma Service Bus-namespace. Solvern skriver aldrig direkt till databasen. API:t tar emot resultatet från resultat-kön och sparar det i PostgreSQL.

Resultat-kön används även för **statusmeddelanden**. Solvern skickar `{ type: "started" }` när den börjar räkna och `{ type: "succeeded" | "infeasible" }` när den är klar. API:t sparar jobbets status (`queued` → `running` → `succeeded` / `infeasible` / `aborted`) i PostgreSQL, så att frontend kan visa den även efter en omladdning. Statusen kan inte läsas från kön, eftersom ett meddelande som har hämtats inte går att slå upp.

## Motivering
- **K5:** Resultatet ligger kvar i resultat-kön tills API:t har hämtat det. Om API:t är nere i 30 s under en driftsättning när solvern blir klar ligger resultatet och väntar, och inget behöver köras om. Peek-lock på jobb-kön ger automatisk omstart om solvern kraschar (se ADR-0011).
- **D3:** Omförsök och lagring av meddelanden sköts av Service Bus och inte av egen kod.
- **Dataägande och Least Privilege:** API:t äger schemadatan, så all skrivning sker där. Solvern behöver ingen åtkomst till databasen.
- Användaren får direkt ett svar med ett jobb-id och väntar inte i ett öppet anrop.

## Konsekvenser / trade-offs
**Fördelar:**
- Inga resultat försvinner vid omstart eller driftsättning.
- Gränsen på 230 s i App Service spelar ingen roll.
- Solvern behöver ingen databasåtkomst.

**Nackdelar:**
- API:t måste ha en **lyssnare** som hela tiden läser från resultat-kön, och det är ny kod att skriva, testa och övervaka.
- En kö till att konfigurera, och Service Bus kostar pengar.
- Svårare felsökning: ett jobb måste följas genom API → kö → solver → kö → API med korrelations-id i loggarna.
- Frontend måste få veta när jobbet är klart (till exempel genom polling mot API:t). Det tas upp i Övning 6.
