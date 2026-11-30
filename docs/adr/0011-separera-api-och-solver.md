# ADR-0011: API och solver som separata containrar

Datum: 2026-11-30 (beslutet fattades 2026-11-29, Övning 3, beslut B-b). Ersätter B-a.

## Kontext
I dag startas solvern (Python + OR-Tools CP-SAT) som en barnprocess i API:t och körs synkront i HTTP-anropet i 60–300 s. Två arkitekturella drivkrafter drar åt olika håll:

- **K1 Prestanda och skalbarhet:** Solverkörningarna och API:t delar CPU. I augusti startar till exempel tio skolor en generering samtidigt på App Service B1 (1 kärna). Elva processer får dela på en kärna, och alla anrop blir långsamma, även när en lärare bara läser sitt schema.
- **K5 Korrekthet:** När `/health` inte svarar startar Azure om instansen, och då avbryts alla pågående körningar. Om schemaläggarna startar om körningarna blir det överlast igen. Det blir en ond cirkel.
- **D3 En utvecklare:** Drar mot så få delar som möjligt, eftersom varje del kräver en egen pipeline, driftsättning och övervakning.

## Alternativ
- **A: Allt i en app.** API och solver driftsätts som en enhet.
- **B: API och solver separat** med Azure Service Bus emellan.
- **C: Börja med A** och bryt ut solvern när signalerna visar att det behövs (CPU > 80 % i 5 min, långsamma svar från servern, körningar som avbryts av systemet).

## Beslut
Vi väljer **B**. Solvern körs som en egen container (Azure Container Apps). API:t (Azure App Service) lägger genereringsjobb på en kö i Azure Service Bus, och solvern hämtar jobben därifrån.

## Motivering
- **K5:** Med Service Bus startas en avbruten körning om automatiskt (*peek-lock*). Meddelandet tas bort först när körningen är klar. Om solvern kraschar går låset ut, och jobbet levereras igen. Det kräver ingen egen kod.
- **K1:** Inga solverprocesser körs på API:ts maskin. Läraren läser sitt schema i normal fart, och `/health` svarar. Solvern kan **skalas ut** för sig under toppen utan att pågående körningar avbryts, och **skalas in** resten av året för att spara pengar.
- **D3:** Det som gjorde automatisk omstart för dyr i det tidigare beslutet (B-a) gäller inte längre. Kön ger omstarten utan egen kod. Jämfört med C får vi den från dag ett och inte först efter en utbrytning.

## Konsekvenser / trade-offs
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
