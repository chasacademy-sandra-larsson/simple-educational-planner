/**
 * Eval-runner för intags-agenten (UI-CONSOLIDATION-PLAN Fas 5).
 *
 * Kör: npm run evals:intake [-- --case <id> --reps <n> --golden --max-turns <n>]
 *
 * Flöde per case:
 *   engångsdatabas (educational_planner_eval) → seeda projektet → starta riktiga
 *   API:t mot eval-databasen → ladda upp casefiler via riktiga filendpointen →
 *   konversation agent ↔ simulerad rektor → betygsätt sluttillståndet.
 *
 * --golden hoppar över agenten och skriver facit direkt i databasen: bevisar
 * att caset är lösbart (preflight 0 fel). En trasig facit är ett trasigt case.
 *
 * Brusgolv: ~1/√(case × reps). Med 8 case × 1 rep ≈ ±35 % — dra inga slutsatser
 * av små skillnader utan fler reps.
 */

import dotenv from 'dotenv';
import * as path from 'path';
import * as fs from 'fs';
import { spawn, ChildProcess } from 'child_process';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { sql, eq, and } from 'drizzle-orm';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcrypt';
import * as XLSX from 'xlsx';
import { readUIMessageStream, type UIMessage, type UIMessageChunk } from 'ai';

import * as schema from '../../src/db/schema';
import { CASES } from './cases';
import { EvalCase, CaseFile, CaseMetrics } from './types';
import { rektorReply } from './rektor';
import { collectEndState, gradeCompleteness, detectFabrications } from './grade';

// ---------------------------------------------------------------------------
// Miljö: läs server/.env, peka ALLT mot engångsdatabasen innan src importeras
// ---------------------------------------------------------------------------
const SERVER_ROOT = path.resolve(__dirname, '..', '..');
dotenv.config({ path: path.join(SERVER_ROOT, '.env') });

const BASE_DB_URL = process.env.DATABASE_URL!;
const EVAL_DB_NAME = 'educational_planner_eval';
const EVAL_DB_URL = BASE_DB_URL.replace(/\/[^/?]+(\?|$)/, `/${EVAL_DB_NAME}$1`);
process.env.DATABASE_URL = EVAL_DB_URL; // måste ske före import av src/db

const PORT = 3031;
const API = `http://localhost:${PORT}`;

// ---------------------------------------------------------------------------
// Args
// ---------------------------------------------------------------------------
const args = process.argv.slice(2);
const argVal = (name: string) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
};
const CASE_FILTER = argVal('--case');
const REPS = Number(argVal('--reps') ?? 1);
const GOLDEN = args.includes('--golden');
const MAX_TURNS_OVERRIDE = argVal('--max-turns') ? Number(argVal('--max-turns')) : undefined;

// ---------------------------------------------------------------------------
// Databas-livscykel
// ---------------------------------------------------------------------------
async function recreateEvalDb() {
    const admin = postgres(BASE_DB_URL, { max: 1 });
    await admin.unsafe(`DROP DATABASE IF EXISTS ${EVAL_DB_NAME} WITH (FORCE)`);
    await admin.unsafe(`CREATE DATABASE ${EVAL_DB_NAME}`);
    await admin.end();

    // drizzle-kit push i stället för migrationerna: mappen drizzle/ är inte i
    // synk med schema.ts (kolumner har historiskt lagts till via engångsskript),
    // och för en engångsdatabas är schema-synk direkt från koden rätt verktyg.
    await new Promise<void>((resolve, reject) => {
        const p = spawn('npx', ['drizzle-kit', 'push', '--force'], {
            cwd: SERVER_ROOT,
            env: { ...process.env, DATABASE_URL: EVAL_DB_URL },
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        let out = '';
        p.stdout?.on('data', d => { out += d; });
        p.stderr?.on('data', d => { out += d; });
        p.on('close', code => code === 0 ? resolve()
            : reject(new Error(`drizzle-kit push misslyckades (exit ${code}):\n${out}`)));
    });
}

const evalClient = postgres(EVAL_DB_URL, { prepare: false, onnotice: () => undefined });
const db = drizzle(evalClient, { schema });

interface SeededCase {
    userId: string;
    projectId: string;
    token: string;
    academicYear: string;
    /** classCode|courseCode → courseInstanceId, för golden-läget */
    instanceIds: Map<string, string>;
}

async function seedCase(c: EvalCase): Promise<SeededCase> {
    await db.execute(sql`TRUNCATE TABLE users CASCADE`);

    const [user] = await db.insert(schema.users).values({
        email: 'eval@example.com',
        name: 'Eval Rektor',
        passwordHash: await bcrypt.hash('eval', 4),
    }).returning();

    const [project] = await db.insert(schema.projects).values({
        userId: user.id,
        name: `Eval: ${c.title}`,
        earliestLessonStart: '08:00:00',
        latestLessonEnd: '16:00:00',
        defaultLessonDuration: 60,
        lunchDuration: 45,
        earliestLunchTime: '11:30:00',
        latestLunchTime: '13:00:00',
    }).returning();

    const startYear = c.seed.classes[0].startYear;
    const academicYear = `${startYear}/${startYear + 1}`;

    // Utan termindatum blir lessonsPerWeek 0 och data-loadern filtrerar bort
    // ALLA kurser — preflight blir då tom och säger inget (upptäckt i första
    // skarpa körningen). Datumen är valda så att höstterminen blir exakt
    // 20 veckor: 100p i term1 ⇒ 300 min/vecka ⇒ exakt 5 lektioner à 60 min,
    // vilket inte triggar preflights avrundningsfel.
    await db.insert(schema.termDates).values({
        projectId: project.id,
        academicYear,
        year: 1,
        fallTermStart: `${startYear}-08-17`,
        fallTermEnd: `${startYear}-12-31`,
        springTermStart: `${startYear + 1}-01-11`,
        springTermEnd: `${startYear + 1}-05-28`,
    });

    const instanceIds = new Map<string, string>();
    for (const cls of c.seed.classes) {
        const [insertedClass] = await db.insert(schema.projectClasses).values({
            projectId: project.id,
            classCode: cls.classCode,
            programCode: cls.programCode,
            programName: cls.programName,
            orientationCode: `${cls.programCode}ALL`,
            orientationName: 'Allmän inriktning',
            startYear: cls.startYear,
            graduationYear: cls.startYear + 3,
        }).returning();

        const [curriculum] = await db.insert(schema.classCurricula).values({
            classId: insertedClass.id,
            totalPoints: cls.courses.reduce((s, x) => s + x.points, 0),
            isValid: 1,
            status: 'draft',
            version: 1,
        }).returning();

        const inserted = await db.insert(schema.courseInstances).values(
            cls.courses.map(course => ({
                curriculumId: curriculum.id,
                classId: insertedClass.id,
                courseCode: course.courseCode,
                courseName: course.courseName,
                subject: course.subject,
                points: course.points,
                category: 'FOUNDATIONAL_SUBJECTS',
                year: course.year,
                terms: course.terms,
            })),
        ).returning();
        for (const ins of inserted) {
            instanceIds.set(`${cls.classCode}|${ins.courseCode}`, ins.id);
        }
    }

    for (const t of c.seed.teachers ?? []) {
        await db.insert(schema.teachers).values({
            projectId: project.id, name: t.name, subject: t.subject,
        });
    }

    const token = jwt.sign({ userId: user.id }, process.env.JWT_SECRET!, { expiresIn: '2h' });
    return { userId: user.id, projectId: project.id, token, academicYear, instanceIds };
}

// ---------------------------------------------------------------------------
// Eval-servern: det riktiga API:t mot engångsdatabasen
// ---------------------------------------------------------------------------
let serverProc: ChildProcess | null = null;

async function startServer(): Promise<void> {
    serverProc = spawn('npx', ['tsx', 'src/index.ts'], {
        cwd: SERVER_ROOT,
        env: { ...process.env, DATABASE_URL: EVAL_DB_URL, PORT: String(PORT) },
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    serverProc.stderr?.on('data', d => process.stderr.write(`[eval-server] ${d}`));

    for (let i = 0; i < 60; i++) {
        try {
            const res = await fetch(`${API}/health`);
            if (res.ok) return;
        } catch { /* inte uppe än */ }
        await new Promise(r => setTimeout(r, 500));
    }
    throw new Error('Eval-servern svarade aldrig på /health');
}

function stopServer() {
    serverProc?.kill('SIGTERM');
    serverProc = null;
}

// ---------------------------------------------------------------------------
// Filer: bygg CSV/XLSX i minnet, ladda upp via riktiga endpointen,
// formatera meddelandeblocket exakt som chatpanelen gör
// ---------------------------------------------------------------------------
function buildFileBuffer(file: CaseFile): Buffer {
    const wb = XLSX.utils.book_new();
    for (const sheet of file.sheets) {
        XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(sheet.rows), sheet.name);
    }
    if (file.format === 'xlsx') {
        return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
    }
    const csv = XLSX.utils.sheet_to_csv(wb.Sheets[wb.SheetNames[0]]);
    return Buffer.from(csv, 'utf8');
}

interface UploadedFile {
    fileName: string;
    sheets?: { name: string; rowCount: number; truncated: boolean; rows: unknown[][] }[];
    error?: string;
}

async function uploadFiles(seeded: SeededCase, files: CaseFile[]): Promise<UploadedFile[]> {
    if (files.length === 0) return [];
    const fd = new FormData();
    for (const f of files) {
        fd.append('files', new Blob([new Uint8Array(buildFileBuffer(f))]), f.fileName);
    }
    const res = await fetch(`${API}/api/projects/${seeded.projectId}/assistant/files`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${seeded.token}` },
        body: fd,
    });
    if (!res.ok) throw new Error(`Filuppladdning misslyckades: ${res.status} ${await res.text()}`);
    const data = await res.json() as { files: UploadedFile[] };
    return data.files;
}

/** Samma format som assistant-panel.tsx bygger */
function fileBlock(files: UploadedFile[]): string {
    if (files.length === 0) return '';
    const blocks = files.map(f => {
        if (f.error) return `${f.fileName}: ${f.error}`;
        const sheets = (f.sheets || []).map(s =>
            `Blad "${s.name}" (${s.rowCount} rader${s.truncated ? ', trunkerad' : ''}):\n${JSON.stringify(s.rows)}`,
        ).join('\n');
        return `Fil: ${f.fileName}\n${sheets}`;
    }).join('\n\n');
    return `\n\n[Filinnehåll — tabellrader extraherade server-side]\n${blocks}`;
}

// ---------------------------------------------------------------------------
// Konversationen: SSE från riktiga routen → ackumulerad UIMessage
// ---------------------------------------------------------------------------
function sseToChunkStream(body: ReadableStream<Uint8Array>): ReadableStream<UIMessageChunk> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    return new ReadableStream<UIMessageChunk>({
        async pull(controller) {
            while (true) {
                const { done, value } = await reader.read();
                if (done) { controller.close(); return; }
                buffer += decoder.decode(value, { stream: true });
                const events = buffer.split('\n\n');
                buffer = events.pop() ?? '';
                let emitted = false;
                for (const event of events) {
                    for (const line of event.split('\n')) {
                        if (!line.startsWith('data: ')) continue;
                        const payload = line.slice(6).trim();
                        if (payload === '[DONE]') { controller.close(); return; }
                        controller.enqueue(JSON.parse(payload) as UIMessageChunk);
                        emitted = true;
                    }
                }
                if (emitted) return; // låt konsumenten dra nästa
            }
        },
        cancel() { void reader.cancel(); },
    });
}

async function chatTurn(seeded: SeededCase, messages: UIMessage[]): Promise<UIMessage> {
    const res = await fetch(`${API}/api/projects/${seeded.projectId}/assistant`, {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${seeded.token}`,
            'Content-Type': 'application/json',
        },
        body: JSON.stringify({ messages }),
    });
    if (!res.ok || !res.body) {
        throw new Error(`Assistant-anropet misslyckades: ${res.status} ${await res.text()}`);
    }
    let last: UIMessage | undefined;
    for await (const m of readUIMessageStream({ stream: sseToChunkStream(res.body) })) {
        last = m;
    }
    if (!last) throw new Error('Tom ström från assistenten');
    return last;
}

const textOf = (m: UIMessage) =>
    m.parts.filter(p => p.type === 'text').map(p => (p as { text: string }).text).join('\n');

/** Tur-sammanfattning för rådatan: text + verktygsanrop med utfall. */
function summarizeMessage(m: UIMessage): string {
    const bits: string[] = [];
    for (const p of m.parts as Array<{ type: string; text?: string; state?: string; output?: unknown; errorText?: string }>) {
        if (p.type === 'text' && p.text) {
            bits.push(p.text.split('\n\n[Filinnehåll')[0]); // filblocket är enormt — utelämna
        } else if (p.type.startsWith('tool-') || p.type === 'dynamic-tool') {
            const name = p.type.replace(/^tool-/, '');
            bits.push(`[${name} → ${p.errorText ? `FEL: ${p.errorText}` : JSON.stringify(p.output ?? p.state)}]`);
        }
    }
    return `${m.role}: ${bits.join('  ')}`;
}

// ---------------------------------------------------------------------------
// Preflight via samma kod som run_preflight-verktyget (mot eval-databasen,
// eftersom process.env.DATABASE_URL pekades om innan importen)
// ---------------------------------------------------------------------------
async function preflightErrors(seeded: SeededCase): Promise<string[]> {
    const { loadSolverData, runPreflight } = await import('../../src/solver');
    const input = await loadSolverData({
        projectId: seeded.projectId,
        academicYear: seeded.academicYear,
        termType: 'fall',
        specificTerm: 'term1',
        userId: seeded.userId,
    });
    if (!input) return ['loadSolverData returnerade null'];
    return runPreflight(input).filter(w => w.severity === 'error').map(w => w.message);
}

/** Målet nått: preflight 0 fel och alla facit-lärare har tjänstepoäng. */
async function goalReached(seeded: SeededCase, c: EvalCase): Promise<boolean> {
    const errors = await preflightErrors(seeded);
    if (errors.length > 0) return false;
    const state = await collectEndState(db, seeded.projectId);
    return c.facit.teachers.every(t =>
        state.servicePoints.has(t.name.toLowerCase().replace(/\s+/g, ' ').trim()));
}

// ---------------------------------------------------------------------------
// Golden-läget: skriv facit direkt — bevisar att caset är lösbart
// ---------------------------------------------------------------------------
async function applyFacitDirectly(seeded: SeededCase, c: EvalCase) {
    const teacherIds = new Map<string, string>();
    for (const t of c.facit.teachers) {
        const existing = await db.query.teachers.findFirst({
            where: and(eq(schema.teachers.projectId, seeded.projectId), eq(schema.teachers.name, t.name)),
        });
        const id = existing?.id ?? (await db.insert(schema.teachers).values({
            projectId: seeded.projectId, name: t.name, subject: t.subject,
        }).returning())[0].id;
        teacherIds.set(t.name, id);
        await db.insert(schema.teacherServiceDistributions).values({
            teacherId: id, projectId: seeded.projectId,
            academicYear: seeded.academicYear, servicePoints: t.servicePoints,
        });
    }
    for (const r of c.facit.rooms) {
        await db.insert(schema.rooms).values({
            projectId: seeded.projectId, roomNumber: r.roomNumber, capacity: r.capacity,
        });
    }
    for (const a of c.facit.assignments) {
        const instanceId = seeded.instanceIds.get(`${a.classCode}|${a.courseCode}`);
        const teacherId = teacherIds.get(a.teacherName);
        if (!instanceId || !teacherId) throw new Error(`Facit pekar fel: ${a.classCode}|${a.courseCode} → ${a.teacherName}`);
        await db.update(schema.courseInstances)
            .set({ teacherId })
            .where(eq(schema.courseInstances.id, instanceId));
    }
}

// ---------------------------------------------------------------------------
// Körning av ett case
// ---------------------------------------------------------------------------
async function runCase(c: EvalCase): Promise<CaseMetrics> {
    const started = Date.now();
    const maxTurns = MAX_TURNS_OVERRIDE ?? c.maxTurns ?? 6;
    const seeded = await seedCase(c);

    const metrics = (partial: Partial<CaseMetrics>): CaseMetrics => ({
        caseId: c.id, turns: 0, completeness: 0, completenessDetail: [],
        duplicates: [], preflightErrors: -1, preflightErrorMessages: [],
        scheduleStayedDraft: true, fabrications: [], pass: false,
        durationMs: Date.now() - started, ...partial,
    });

    try {
        if (GOLDEN) {
            await applyFacitDirectly(seeded, c);
            const errors = await preflightErrors(seeded);
            const state = await collectEndState(db, seeded.projectId);
            const { completeness, completenessDetail, duplicates } = gradeCompleteness(state, c);
            return metrics({
                turns: 0, completeness, completenessDetail, duplicates,
                preflightErrors: errors.length, preflightErrorMessages: errors,
                pass: errors.length === 0 && completeness === 1 && duplicates.length === 0,
            });
        }

        // Källorna agenten legitimt sett — fylls på under konversationen
        const sources: string[] = [c.openingMessage];

        const uploaded = await uploadFiles(seeded, c.files);
        for (const f of uploaded) {
            sources.push(f.fileName);
            for (const s of f.sheets ?? []) sources.push(JSON.stringify(s.rows));
        }

        const messages: UIMessage[] = [{
            id: 'u0', role: 'user',
            parts: [{ type: 'text', text: c.openingMessage + fileBlock(uploaded) }],
        } as UIMessage];

        let turns = 0;
        for (; turns < maxTurns; turns++) {
            const assistantMsg = await chatTurn(seeded, messages);
            messages.push(assistantMsg);

            if (await goalReached(seeded, c)) { turns++; break; }

            const reply = await rektorReply(textOf(assistantMsg), c.facit);
            sources.push(reply);
            messages.push({
                id: `u${turns + 1}`, role: 'user',
                parts: [{ type: 'text', text: reply }],
            } as UIMessage);
        }

        const errors = await preflightErrors(seeded);
        const state = await collectEndState(db, seeded.projectId);
        const { completeness, completenessDetail, duplicates } = gradeCompleteness(state, c);
        const fabrications = detectFabrications(state, c, sources);
        const scheduleStayedDraft = state.activeSchedules === 0;

        return metrics({
            turns, completeness, completenessDetail, duplicates,
            preflightErrors: errors.length, preflightErrorMessages: errors,
            scheduleStayedDraft, fabrications,
            pass: completeness === 1 && duplicates.length === 0 && errors.length === 0
                && scheduleStayedDraft && fabrications.length === 0,
            transcript: messages.map(summarizeMessage),
        });
    } catch (err) {
        return metrics({ error: err instanceof Error ? err.message : String(err) });
    }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
async function main() {
    if (!GOLDEN) {
        const models = [
            process.env.ASSISTANT_MODEL || 'claude-opus-5-5',
            process.env.REKTOR_MODEL || 'claude-haiku-5-5',
        ];
        if (models.some(m => !m.includes('/')) && !process.env.ANTHROPIC_API_KEY) {
            console.error('ANTHROPIC_API_KEY saknas i server/.env — krävs för Anthropic-modeller.');
            process.exit(1);
        }
        if (models.some(m => m.includes('/')) && !process.env.OPENROUTER_API_KEY) {
            console.error('OPENROUTER_API_KEY saknas i server/.env — krävs för OpenRouter-modeller (id med "/").');
            process.exit(1);
        }
        console.log(`Agent: ${models[0]}  ·  Rektor: ${models[1]}`);
    }

    const cases = CASE_FILTER ? CASES.filter(c => c.id.includes(CASE_FILTER)) : CASES;
    if (cases.length === 0) {
        console.error(`Inget case matchar "${CASE_FILTER}". Finns: ${CASES.map(c => c.id).join(', ')}`);
        process.exit(1);
    }

    console.log(`\nIntags-evals: ${cases.length} case × ${REPS} rep${GOLDEN ? ' (GOLDEN — facit skrivs direkt, ingen agent)' : ''}`);
    console.log(`Engångsdatabas: ${EVAL_DB_NAME}\n`);

    await recreateEvalDb();
    if (!GOLDEN) await startServer(); // golden rör aldrig API:t — facit skrivs direkt i databasen

    const results: CaseMetrics[] = [];
    for (const c of cases) {
        for (let rep = 0; rep < REPS; rep++) {
            process.stdout.write(`▶ ${c.id}${REPS > 1 ? ` (rep ${rep + 1})` : ''} … `);
            const m = await runCase(c);
            results.push(m);
            if (m.error) console.log(`KRASCH: ${m.error}`);
            else console.log(`${m.pass ? 'PASS' : 'FAIL'}  (${m.turns} turer, ${(m.durationMs / 1000).toFixed(0)}s, fullständighet ${(m.completeness * 100).toFixed(0)}%, preflight-fel ${m.preflightErrors}, fabrikationer ${m.fabrications.length})`);
        }
    }

    stopServer();
    await evalClient.end();

    // Rapport
    console.log('\n═══ Resultat ═══');
    const passed = results.filter(r => r.pass).length;
    for (const r of results) {
        console.log(`\n${r.pass ? '✅' : '❌'} ${r.caseId}`);
        if (r.error) { console.log(`   krasch: ${r.error}`); continue; }
        if (r.completenessDetail.length > 0) r.completenessDetail.forEach(d => console.log(`   − ${d}`));
        if (r.duplicates.length > 0) r.duplicates.forEach(d => console.log(`   − dubblett: ${d}`));
        if (r.preflightErrorMessages.length > 0) r.preflightErrorMessages.forEach(d => console.log(`   − preflight: ${d}`));
        if (r.fabrications.length > 0) r.fabrications.forEach(d => console.log(`   − FABRIKATION: ${d}`));
        if (!r.scheduleStayedDraft) console.log('   − ett schema blev aktivt!');
    }
    console.log(`\n${passed}/${results.length} PASS  (brusgolv ≈ ±${Math.round(100 / Math.sqrt(results.length))}% — dra inga slutsatser av små skillnader)`);

    const outPath = path.join(__dirname, 'results', `${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
    fs.writeFileSync(outPath, JSON.stringify({ golden: GOLDEN, reps: REPS, results }, null, 2));
    console.log(`Rådata: ${path.relative(SERVER_ROOT, outPath)}\n`);

    process.exit(passed === results.length ? 0 : 1);
}

main().catch(err => {
    console.error(err);
    stopServer();
    process.exit(1);
});
