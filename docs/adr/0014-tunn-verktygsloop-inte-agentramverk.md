# ADR-0014: Tunn verktygsloop i stället för agentramverk med orkestrering

Datum: 2026-12-16

## Kontext
Intags-agenten ([ADR-0010](0010-ai-intake-agent.md)) är byggd som en tunn loop: Vercel AI SDK:s `streamText` med typade tool calls, i samma Express-process som övriga API:t. Agentens verkliga skyddsmekanismer är egna och ramverksoberoende: grundning mot Skolverkets listor, proveniensloggen ([ADR-0013](0013-proveniens-for-agentskrivningar.md)), deterministisk preflight som domare, och eval-sviten som regressionsvakt.

I takt med att agenten fått fler ansvar (guidat intag i fast ordning: klasser → kursplaner → termindatum → lärare → kurstilldelning → salar) uppstår frågan om ett dedikerat agentramverk — smolagents (Hugging Face) eller LangGraph (LangChain) — vore en bättre grund. Intagsordningen ser ut som en tillståndsmaskin, vilket är exakt vad LangGraph modellerar.

## Alternativ
- **A: Vercel AI SDK, tunn loop (nuläget).** Verktygsloop, providerabstraktion (OpenRouter/Anthropic byts med en konfigrad) och streamingkedjan till React (`useChat`, UIMessage-protokollet, verktygsrader i panelen, persistens via `onEnd`) kommer från SDK:n. All sekvensering är mjuk vägledning i systemprompten; preflight avgör vad som är klart.
- **B: LangGraph.** Intagsordningen som explicit tillståndsgraf med checkpointing och avbrott för mänskligt godkännande. Finns i JS, så Express-processen kan behållas.
- **C: smolagents.** Python-bibliotek med *code agents*: modellen skriver kod som exekveras för att anropa verktyg. Skulle kräva en andra process (som solvern) och tool-definitioner utanför Drizzle-modellerna.

## Beslut
Vi behåller **A**: tunn verktygsloop på Vercel AI SDK, med sekvenseringen i prompten och preflight som enda domare.

## Motivering
- Komplexiteten som gör agenten pålitlig — grundning, proveniens, preflight, evals — bor i vår egen kod och följer med oavsett ramverk. Ett ramverksbyte köper inget på de punkterna; själva loopen är i princip ett funktionsanrop.
- Det AI SDK faktiskt levererar (typad streaming ända in i React-panelen) är dess hemmaplan och hade blivit handbygge med både B och C.
- En explicit graf (B) hade gjort intagsordningen stel. Dagens design är medvetet mjuk: användaren kan hoppa i ordningen (klistra in en lärarlista före klasserna) utan att en state machine bråkar, eftersom preflight — inte grafen — avgör vad som återstår. Eval-fallet med den frågvisa rektorn bygger på just den flexibiliteten.
- Code agents (C) är dessutom rakt emot principen att agenten bara skriver via samma validerade vägar som UI:t: modellskriven exekverbar kod är en helt annan säkerhetsyta än typvaliderade tool calls.

## Konsekvenser / trade-offs
Fördelar:
- Ett beroende mindre att förvalta; agentkoden är läsbar som vanlig route-kod.
- Modell- och leverantörsbyte förblir en konfigrad; eval-sviten kan jämföra modeller utan ramverkshänsyn.
- Ingen inlåsning i ett orkestreringsparadigm medan agentens form fortfarande ändras snabbt.

Nackdelar / omprövningsvillkor:
- Ingen checkpointing: en avbruten agenttur återupptas inte (chatthistoriken sparas, men mitt-i-turen-tillstånd försvinner). Acceptabelt så länge en tur är kort.
- Sekvensering i prompt är svagare än i kod — den upprätthålls av evals, inte av typer.
- **Omprövning:** om agenten växer till långlivade autonoma flerstegsflöden — flera samarbetande agenter, avbrott för mänskligt godkännande mitt i en körning, återupptagbara jobb som överlever omstarter (t.ex. obevakad schemaläggning av hela skolor) — är LangGraphs checkpointing och grafmodell rätt verktyg, och detta ADR ska omprövas.
