/**
 * Intags-agenten (ADR-0010): streamande agent-loop med verktyg som skriver
 * grunddata via samma validerade vägar som UI:t. Preflight är den
 * deterministiska källan till "vad saknas" — agenten hittar aldrig på
 * organisatoriska fakta, den frågar.
 */

import { Router, Response } from 'express';
import { streamText, tool, convertToModelMessages, isStepCount, type UIMessage } from 'ai';
import { resolveModelWithFallback } from '../lib/ai-model';
import { z } from 'zod';
import multer from 'multer';
import * as XLSX from 'xlsx';
import { db } from '../db';
import {
    projects,
    projectClasses,
    courseInstances,
    teachers,
    rooms,
    teacherServiceDistributions,
    generatedSchedules,
    scheduledLessons,
    agentWrites,
} from '../db/schema';
import { eq, and } from 'drizzle-orm';
import { authMiddleware, AuthRequest } from '../middleware/auth';
import { generateSchedule, loadSolverData, runPreflight, getAvailableAcademicYears } from '../solver';

const router = Router();

router.use(authMiddleware);

// Kan överstyras per miljö — gör modelljämförelser till ett kommando:
// ASSISTANT_MODEL=claude-sonnet-5-5 npm run evals:intake
const MODEL = process.env.ASSISTANT_MODEL || 'claude-opus-5-5';
const MAX_STEPS = 24;

const SYSTEM_PROMPT = `Du är intags-assistenten i ett schemaläggningssystem för svenska gymnasieskolor. Din användare är en rektor eller administratör som matar in sin skolas data genom att prata med dig och ladda upp filer (personallistor, klasslistor), istället för att klicka i formulär.

Din roll är orkestrerare, inte orakel:
- Du hittar ALDRIG på organisatoriska fakta. Vem som undervisar en kurs, en lärares tjänstepoäng, ett rums kapacitet — sådant kan bara användaren veta. Saknas det: fråga, kort och riktat. Det gäller även när användaren ber dig gissa eller "sätta något rimligt" — fråga ändå.
- Varje skrivning kräver en källa (source): peka konkret på filen och raden eller på användarens svar. Kan du inte ange en källa har du inte underlag att skriva — fråga i stället.
- Verktyget run_preflight är den deterministiska sanningen om vad som saknas innan ett schema kan genereras. Kör det efter varje batch av skrivningar och rapportera läget.
- Tid-, lunch- och rastinställningar har redan fungerande standardvärden — fråga inte om dem. Ändra dem bara om användaren uttryckligen ber om det.

Arbetsloop: läs in det användaren ger dig → titta först (list-verktygen) så du inte skapar dubbletter → skriv → kör preflight → ställ riktade frågor om luckorna → upprepa tills preflight är rent → föreslå att generera schemat.

När användaren laddar upp en fil får du dess innehåll som tabellrader i meddelandet. Mappa kolumnerna själv (rubriker kan vara röriga eller saknas) och skriv in datan via verktygen. Sammanfatta alltid vad du skrev ("La till 32 lärare ur personallista.xlsx"), och lista det du INTE kunde tolka istället för att gissa.

Allt du skriver är redigerbart i kontrollrummet efteråt, och ett genererat schema blir aldrig aktivt utan att användaren själv trycker "Använd" — så skriv grunddata direkt utan att be om lov, men fakta du saknar frågar du om.

Svara alltid på svenska. Var kort och konkret.`;

/** Verifierar projektägarskap; returnerar projektet eller null. */
async function ownedProject(projectId: string, userId: string) {
    return db.query.projects.findFirst({
        where: and(eq(projects.id, projectId), eq(projects.userId, userId)),
    });
}

/** Proveniens (ADR-0013): varje skrivning loggas med modellens angivna källa. */
const sourceParam = z.string().min(3).describe(
    'Varifrån värdet kommer, konkret: t.ex. "rad 3 i personal.csv" eller "användarens svar i chatten". Aldrig "rimligt antagande".',
);

async function logWrite(projectId: string, tool: string, entity: string, value: string | null, source: string) {
    await db.insert(agentWrites).values({ projectId, tool, entity, value, source });
}

function buildTools(projectId: string, userId: string) {
    return {
        list_teachers: tool({
            description: 'Lista projektets lärare med deras tjänstefördelningar. Använd alltid innan du lägger till lärare, för att undvika dubbletter.',
            inputSchema: z.object({}),
            execute: async () => {
                const result = await db.query.teachers.findMany({
                    where: eq(teachers.projectId, projectId),
                    with: { serviceDistributions: true },
                    orderBy: (t, { asc }) => [asc(t.name)],
                });
                return result.map(t => ({
                    id: t.id,
                    name: t.name,
                    email: t.email,
                    subject: t.subject,
                    serviceDistributions: t.serviceDistributions.map(d => ({
                        academicYear: d.academicYear,
                        servicePoints: d.servicePoints,
                        assignedPoints: d.assignedPoints,
                    })),
                }));
            },
        }),

        list_rooms: tool({
            description: 'Lista projektets salar.',
            inputSchema: z.object({}),
            execute: async () => {
                return db.query.rooms.findMany({
                    where: eq(rooms.projectId, projectId),
                    columns: { id: true, roomNumber: true, roomType: true, capacity: true, allowedSubjects: true },
                    orderBy: (r, { asc }) => [asc(r.roomNumber)],
                });
            },
        }),

        list_classes_with_courses: tool({
            description: 'Lista projektets klasser med deras kursinstanser (kurskod, namn, poäng, år, tilldelad lärare och sal). Använd för att se vilka kurser som saknar lärare.',
            inputSchema: z.object({}),
            execute: async () => {
                const classes = await db.query.projectClasses.findMany({
                    where: eq(projectClasses.projectId, projectId),
                    with: {
                        courseInstances: {
                            with: { teacher: { columns: { name: true } }, room: { columns: { roomNumber: true } } },
                        },
                    },
                    orderBy: (c, { asc }) => [asc(c.classCode)],
                });
                return classes.map(c => ({
                    id: c.id,
                    classCode: c.classCode,
                    programName: c.programName,
                    startYear: c.startYear,
                    courses: c.courseInstances.map(ci => ({
                        courseInstanceId: ci.id,
                        courseCode: ci.courseCode,
                        courseName: ci.courseName,
                        subject: ci.subject,
                        points: ci.points,
                        year: ci.year,
                        teacherId: ci.teacherId,
                        teacherName: ci.teacher?.name ?? null,
                        room: ci.room?.roomNumber ?? null,
                    })),
                }));
            },
        }),

        get_project_settings: tool({
            description: 'Hämta projektets tidsinställningar och tjänstepoäng för heltid. Fält som är null använder systemets standardvärden.',
            inputSchema: z.object({}),
            execute: async () => {
                const project = await ownedProject(projectId, userId);
                if (!project) return { error: 'Projektet hittades inte' };
                const { id, userId: _u, createdAt, updatedAt, ...settings } = project;
                return settings;
            },
        }),

        add_teacher: tool({
            description: 'Lägg till en lärare i projektet. Kontrollera först med list_teachers att läraren inte redan finns.',
            inputSchema: z.object({
                name: z.string().min(1).describe('Lärarens fullständiga namn'),
                email: z.string().optional(),
                subject: z.string().optional().describe('Huvudämne, t.ex. "matematik"'),
                notes: z.string().optional(),
                source: sourceParam,
            }),
            execute: async ({ name, email, subject, notes, source }) => {
                const existing = await db.query.teachers.findFirst({
                    where: and(eq(teachers.projectId, projectId), eq(teachers.name, name)),
                });
                if (existing) {
                    return { error: `Läraren "${name}" finns redan (id ${existing.id}). Ingen dubblett skapad.` };
                }
                const [newTeacher] = await db.insert(teachers).values({
                    projectId, name, email, subject, notes,
                }).returning();
                await logWrite(projectId, 'add_teacher', `teacher:${name}`, subject ?? null, source);
                return { id: newTeacher.id, name: newTeacher.name };
            },
        }),

        set_service_points: tool({
            description: 'Sätt en lärares tjänstepoäng (tjänstegrad) för ett läsår. Skapar eller uppdaterar tjänstefördelningen. Fråga alltid användaren om värdet — gissa aldrig.',
            inputSchema: z.object({
                teacherId: z.string().uuid(),
                academicYear: z.string().describe('T.ex. "2026/2027"'),
                servicePoints: z.number().int().min(0).describe('Poäng per år, t.ex. 600 för heltid'),
                source: sourceParam,
            }),
            execute: async ({ teacherId, academicYear, servicePoints, source }) => {
                const teacher = await db.query.teachers.findFirst({
                    where: and(eq(teachers.id, teacherId), eq(teachers.projectId, projectId)),
                });
                if (!teacher) return { error: 'Läraren finns inte i projektet. Hämta rätt teacherId med list_teachers och försök igen.' };

                const existing = await db.query.teacherServiceDistributions.findFirst({
                    where: and(
                        eq(teacherServiceDistributions.teacherId, teacherId),
                        eq(teacherServiceDistributions.projectId, projectId),
                        eq(teacherServiceDistributions.academicYear, academicYear),
                    ),
                });
                if (existing) {
                    await db.update(teacherServiceDistributions)
                        .set({ servicePoints, updatedAt: new Date() })
                        .where(eq(teacherServiceDistributions.id, existing.id));
                    await logWrite(projectId, 'set_service_points', `service:${teacher.name}:${academicYear}`, String(servicePoints), source);
                    return { teacher: teacher.name, academicYear, servicePoints, updated: true };
                }
                await db.insert(teacherServiceDistributions).values({
                    teacherId, projectId, academicYear, servicePoints, assignedPoints: 0,
                });
                await logWrite(projectId, 'set_service_points', `service:${teacher.name}:${academicYear}`, String(servicePoints), source);
                return { teacher: teacher.name, academicYear, servicePoints, created: true };
            },
        }),

        assign_course_teacher: tool({
            description: 'Tilldela en lärare till en kursinstans (eller ta bort tilldelningen med teacherId null). Fråga alltid användaren vem som ska undervisa — gissa aldrig.',
            inputSchema: z.object({
                courseInstanceId: z.string().uuid(),
                teacherId: z.string().uuid().nullable().describe('null tar bort tilldelningen'),
                source: sourceParam,
            }),
            execute: async ({ courseInstanceId, teacherId, source }) => {
                // Kursinstansen måste höra till det här projektet (via sin klass)
                const instance = await db
                    .select({ id: courseInstances.id, courseCode: courseInstances.courseCode, classCode: projectClasses.classCode })
                    .from(courseInstances)
                    .innerJoin(projectClasses, eq(courseInstances.classId, projectClasses.id))
                    .where(and(eq(courseInstances.id, courseInstanceId), eq(projectClasses.projectId, projectId)))
                    .limit(1);
                if (instance.length === 0) return { error: 'Kursinstansen finns inte i projektet' };

                let teacherName: string | null = null;
                if (teacherId) {
                    const teacher = await db.query.teachers.findFirst({
                        where: and(eq(teachers.id, teacherId), eq(teachers.projectId, projectId)),
                    });
                    if (!teacher) return { error: 'Läraren finns inte i projektet. Hämta rätt teacherId med list_teachers och försök igen.' };
                    teacherName = teacher.name;
                }
                await db.update(courseInstances)
                    .set({ teacherId, updatedAt: new Date() })
                    .where(eq(courseInstances.id, courseInstanceId));
                await logWrite(projectId, 'assign_course_teacher',
                    `assignment:${instance[0].classCode}|${instance[0].courseCode}`,
                    teacherName ?? '(borttagen)', source);
                return {
                    courseCode: instance[0].courseCode,
                    classCode: instance[0].classCode,
                    teacher: teacherName ?? '(borttagen)',
                };
            },
        }),

        add_room: tool({
            description: 'Lägg till en sal i projektet. Kontrollera först med list_rooms att salen inte redan finns. Fråga användaren om kapacitet om den inte framgår.',
            inputSchema: z.object({
                roomNumber: z.string().min(1).describe('Salens namn, t.ex. "A101"'),
                capacity: z.number().int().min(1).describe('Max antal elever'),
                roomType: z.string().optional().describe('T.ex. "Lab", "Klassrum"'),
                allowedSubjects: z.array(z.string()).optional().describe('Tillåtna ämnen, utelämna för alla ämnen'),
                notes: z.string().optional(),
                source: sourceParam,
            }),
            execute: async ({ roomNumber, capacity, roomType, allowedSubjects, notes, source }) => {
                const existing = await db.query.rooms.findFirst({
                    where: and(eq(rooms.projectId, projectId), eq(rooms.roomNumber, roomNumber)),
                });
                if (existing) {
                    return { error: `Salen "${roomNumber}" finns redan (id ${existing.id}). Ingen dubblett skapad.` };
                }
                const [newRoom] = await db.insert(rooms).values({
                    projectId, roomNumber, capacity, roomType, allowedSubjects, notes,
                }).returning();
                await logWrite(projectId, 'add_room', `room:${roomNumber}`, `kapacitet ${capacity}`, source);
                return { id: newRoom.id, roomNumber: newRoom.roomNumber, capacity: newRoom.capacity };
            },
        }),

        update_project_settings: tool({
            description: 'Uppdatera projektets tidsinställningar. Använd BARA när användaren uttryckligen ber om det — standardvärdena fungerar.',
            inputSchema: z.object({
                earliestLessonStart: z.string().regex(/^\d{2}:\d{2}(:\d{2})?$/).optional(),
                latestLessonEnd: z.string().regex(/^\d{2}:\d{2}(:\d{2})?$/).optional(),
                defaultLessonDuration: z.number().int().min(10).max(240).optional(),
                lunchDuration: z.number().int().min(20).max(120).optional(),
                mentorTimePerWeek: z.number().int().min(0).max(240).optional(),
                teacherBreakMinutes: z.number().int().min(0).max(60).optional(),
                fullTimeServicePoints: z.number().int().min(100).max(2000).optional(),
                source: sourceParam,
            }),
            execute: async ({ source, ...updates }) => {
                const fields = Object.fromEntries(Object.entries(updates).filter(([, v]) => v !== undefined));
                if (Object.keys(fields).length === 0) return { error: 'Inga fält att uppdatera' };
                await db.update(projects)
                    .set({ ...fields, updatedAt: new Date() })
                    .where(and(eq(projects.id, projectId), eq(projects.userId, userId)));
                await logWrite(projectId, 'update_project_settings',
                    `settings:${Object.keys(fields).join(',')}`, JSON.stringify(fields), source);
                return { updated: Object.keys(fields) };
            },
        }),

        run_preflight: tool({
            description: 'Kör den deterministiska preflight-kontrollen: visar exakt vad som saknas innan ett schema kan genereras. Kör efter varje batch av skrivningar.',
            inputSchema: z.object({
                academicYear: z.string().describe('T.ex. "2026/2027"'),
                termType: z.enum(['fall', 'spring']),
            }),
            execute: async ({ academicYear, termType }) => {
                const input = await loadSolverData({ projectId, academicYear, termType, userId });
                if (!input) return { error: 'Kunde inte ladda projektdata' };
                // En tom preflight är vakuös, inte grön: utan kurser finns inget
                // att kontrollera. Säg det uttryckligen, annars tolkar modellen
                // "inga fel" som "klart" (upptäckt i eval-sviten).
                if (input.courses.length === 0) {
                    const availableYears = await getAvailableAcademicYears(projectId, userId);
                    return {
                        courses: 0,
                        ready: false,
                        error: `Inga kurser hittades för läsåret ${academicYear} (${termType}). ` +
                            `Kontrollera academicYear — läsår med kurser i projektet: ${availableYears.join(', ') || 'inga'}. ` +
                            `Preflight säger inget förrän rätt läsår anges.`,
                    };
                }
                const warnings = runPreflight(input);
                return {
                    courses: input.courses.length,
                    classes: input.classes.length,
                    teachers: input.teachers.length,
                    rooms: input.rooms.length,
                    errors: warnings.filter(w => w.severity === 'error'),
                    warnings: warnings.filter(w => w.severity === 'warning'),
                    ready: warnings.filter(w => w.severity === 'error').length === 0,
                };
            },
        }),

        generate_schedule: tool({
            description: 'Generera ett schema (sparas som utkast — användaren aktiverar det själv i kontrollrummet). Kör bara när preflight är fritt från fel och användaren vill generera.',
            inputSchema: z.object({
                academicYear: z.string().describe('T.ex. "2026/2027"'),
                termType: z.enum(['fall', 'spring']),
                name: z.string().optional(),
            }),
            execute: async ({ academicYear, termType, name }) => {
                const specificTerm = termType === 'fall' ? 'term1' : 'term2';
                const input = await loadSolverData({ projectId, academicYear, termType, specificTerm, userId });
                if (!input) return { error: 'Kunde inte ladda projektdata' };

                const result = await generateSchedule(input);
                const [schedule] = await db.insert(generatedSchedules).values({
                    projectId,
                    name: name || `Schema ${academicYear} ${termType === 'fall' ? 'HT' : 'VT'}`,
                    academicYear,
                    termType,
                    status: result.success ? 'draft' : 'failed',
                    solverStatus: result.status,
                    solverTimeMs: result.solverTimeMs,
                    totalConflicts: result.totalConflicts,
                }).returning();

                if (result.success && result.lessons.length > 0) {
                    await db.insert(scheduledLessons).values(
                        result.lessons.map(lesson => ({
                            scheduleId: schedule.id,
                            courseInstanceId: lesson.courseInstanceId,
                            classId: lesson.classId,
                            teacherId: lesson.teacherId,
                            roomId: lesson.roomId,
                            dayOfWeek: lesson.dayOfWeek,
                            startTime: lesson.startTime,
                            endTime: lesson.endTime,
                            lessonIndex: lesson.lessonIndex,
                            durationMinutes: lesson.durationMinutes,
                        })),
                    );
                }
                return {
                    success: result.success,
                    status: result.status,
                    scheduleId: schedule.id,
                    scheduleName: schedule.name,
                    lessonCount: result.lessons.length,
                    solverTimeMs: result.solverTimeMs,
                    message: result.message,
                };
            },
        }),
    };
}

// POST /projects/:projectId/assistant — streamande agent-loop
router.post('/projects/:projectId/assistant', async (req: AuthRequest, res: Response) => {
    try {
        const requiredKey = MODEL.includes('/') ? 'OPENROUTER_API_KEY' : 'ANTHROPIC_API_KEY';
        if (!process.env[requiredKey]) {
            return res.status(503).json({
                error: `AI-assistenten är inte konfigurerad. Sätt ${requiredKey} i server/.env.`,
            });
        }

        const { projectId } = req.params;
        const project = await ownedProject(projectId, req.userId!);
        if (!project) {
            return res.status(404).json({ error: 'Project not found' });
        }

        const { messages } = req.body as { messages: UIMessage[] };
        if (!Array.isArray(messages) || messages.length === 0) {
            return res.status(400).json({ error: 'messages is required' });
        }

        // Läsåren är fakta modellen annars måste gissa — gissar den fel blir
        // preflight vakuös och agenten tror att den är klar (eval-fynd).
        const availableYears = await getAvailableAcademicYears(projectId, req.userId!);

        const { model } = await resolveModelWithFallback(MODEL);
        const result = streamText({
            model,
            instructions: `${SYSTEM_PROMPT}\n\nAktuellt projekt: "${project.name}". ` +
                `Läsår med kurser: ${availableYears.join(', ') || 'inga kurser inlagda än'}. ` +
                `Använd dessa läsår i run_preflight, set_service_points och generate_schedule.`,
            messages: await convertToModelMessages(messages),
            tools: buildTools(projectId, req.userId!),
            stopWhen: isStepCount(MAX_STEPS),
        });

        result.pipeUIMessageStreamToResponse(res, {
            onError: (error) => {
                console.error('[Assistant] Stream error:', error);
                return 'Ett fel uppstod i assistenten. Försök igen.';
            },
        });
    } catch (error) {
        console.error('Assistant error:', error);
        if (!res.headersSent) {
            res.status(500).json({ error: 'Assistant request failed' });
        }
    }
});

// POST /projects/:projectId/assistant/files — extrahera struktur ur CSV/XLSX
const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 5 * 1024 * 1024, files: 5 },
});

const MAX_ROWS_PER_SHEET = 300;

router.post('/projects/:projectId/assistant/files', upload.array('files'), async (req: AuthRequest, res: Response) => {
    try {
        const project = await ownedProject(req.params.projectId, req.userId!);
        if (!project) {
            return res.status(404).json({ error: 'Project not found' });
        }

        const files = (req.files as Express.Multer.File[]) || [];
        if (files.length === 0) {
            return res.status(400).json({ error: 'Inga filer mottagna' });
        }

        const parsed = files.map(file => {
            try {
                // codepage 65001 = UTF-8: utan den tolkas en BOM-lös CSV som cp1252
                // och svenska tecken förvanskas ("Sjö" → "SjÃ¶"). raw: behåll celler
                // som text — annars blir "80 %" talet 0.8 innan modellen ser det.
                // Båda gäller bara CSV/text; XLSX-filer påverkas inte.
                const workbook = XLSX.read(file.buffer, { type: 'buffer', codepage: 65001, raw: true });
                const sheets = workbook.SheetNames.map(name => {
                    const rows = XLSX.utils.sheet_to_json<unknown[]>(workbook.Sheets[name], {
                        header: 1,
                        blankrows: false,
                        defval: null,
                    });
                    return {
                        name,
                        rowCount: rows.length,
                        truncated: rows.length > MAX_ROWS_PER_SHEET,
                        rows: rows.slice(0, MAX_ROWS_PER_SHEET),
                    };
                });
                // Buffer.from decodar inte UTF-8-BOM etc. — XLSX hanterar CSV/XLSX likadant
                return { fileName: Buffer.from(file.originalname, 'latin1').toString('utf8'), sheets };
            } catch (err) {
                console.error(`[Assistant] Failed to parse ${file.originalname}:`, err);
                return { fileName: file.originalname, error: 'Kunde inte tolka filen (stöder CSV och XLSX)' };
            }
        });

        res.json({ files: parsed });
    } catch (error) {
        console.error('Assistant file upload error:', error);
        res.status(500).json({ error: 'File upload failed' });
    }
});

export default router;
