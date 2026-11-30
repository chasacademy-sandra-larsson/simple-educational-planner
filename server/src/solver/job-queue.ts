/**
 * Jobbkö för schemagenerering — "sömmen" mellan API och solver (ADR-0011, ADR-0012).
 *
 * Lokalt är kön in-process: enqueueGenerationJob lägger jobbet i en FIFO och en
 * worker kör ett jobb i taget (CP-SAT använder flera kärnor per körning).
 * Jobbmeddelandet bär hela SolverInput, precis som ett Service Bus-meddelande
 * ska göra när solvern bryts ut till en egen container. Vid en utbrytning byts
 * bara insidan av den här modulen ut: enqueue → skicka till jobb-kön,
 * worker → solverns lyssnare, statusuppdateringarna → resultat-kön.
 *
 * Jobbets status lever i PostgreSQL (tabellen generation_jobs), aldrig i kön:
 * frontend måste kunna läsa den efter en omladdning (Övning 5).
 */

import { db } from '../db';
import { generationJobs, generatedSchedules, scheduledLessons } from '../db/schema';
import { eq, inArray } from 'drizzle-orm';
import { generateSchedule } from './index';
import { SolverInput } from './types';

interface QueuedJob {
    jobId: string;
    input: SolverInput;
}

const queue: QueuedJob[] = [];
let working = false;

/**
 * Lägg ett genereringsjobb på kön. Jobbraden (status 'queued') ska redan
 * finnas i generation_jobs. Returnerar direkt — resultatet hämtas via jobbets
 * status i databasen.
 */
export function enqueueGenerationJob(jobId: string, input: SolverInput): void {
    queue.push({ jobId, input });
    console.log(`[JobQueue] Job ${jobId} queued (${queue.length} in queue)`);
    void processQueue();
}

async function processQueue(): Promise<void> {
    if (working) return;
    working = true;
    try {
        let job: QueuedJob | undefined;
        while ((job = queue.shift())) {
            await runJob(job);
        }
    } finally {
        working = false;
    }
}

async function runJob({ jobId, input }: QueuedJob): Promise<void> {
    // Motsvarar solverns { type: "started" }-meddelande på resultat-kön (ADR-0012)
    const [job] = await db.update(generationJobs)
        .set({ status: 'running', startedAt: new Date() })
        .where(eq(generationJobs.id, jobId))
        .returning();

    if (!job) {
        console.error(`[JobQueue] Job ${jobId} not found, skipping`);
        return;
    }

    console.log(`[JobQueue] Job ${jobId} running (time limit: ${input.timeLimitSeconds ?? 120}s)`);

    try {
        const result = await generateSchedule(input);

        if (result.success) {
            // Allt eller inget: schema + lektioner + jobbstatus i en transaktion (Övning 5).
            // Kraschar API:t mitt i sparas inget halvfärdigt schema.
            const scheduleName = job.name
                || `Schema ${job.academicYear} ${job.termType === 'fall' ? 'HT' : 'VT'}`;

            await db.transaction(async (tx) => {
                const [newSchedule] = await tx.insert(generatedSchedules).values({
                    projectId: job.projectId,
                    name: scheduleName,
                    academicYear: job.academicYear,
                    termType: job.termType,
                    status: 'draft',
                    solverStatus: result.status,
                    solverTimeMs: result.solverTimeMs,
                    totalConflicts: result.totalConflicts,
                }).returning();

                if (result.lessons.length > 0) {
                    await tx.insert(scheduledLessons).values(
                        result.lessons.map(lesson => ({
                            scheduleId: newSchedule.id,
                            courseInstanceId: lesson.courseInstanceId,
                            classId: lesson.classId,
                            teacherId: lesson.teacherId,
                            roomId: lesson.roomId,
                            dayOfWeek: lesson.dayOfWeek,
                            startTime: lesson.startTime,
                            endTime: lesson.endTime,
                            lessonIndex: lesson.lessonIndex,
                            durationMinutes: lesson.durationMinutes,
                        }))
                    );
                }

                await tx.update(generationJobs)
                    .set({
                        status: 'succeeded',
                        scheduleId: newSchedule.id,
                        message: result.message ?? null,
                        finishedAt: new Date(),
                    })
                    .where(eq(generationJobs.id, jobId));
            });

            console.log(`[JobQueue] Job ${jobId} succeeded: ${result.lessons.length} lessons`);
        } else {
            // Skilj olösbart från fel: en körning får bara sluta utan resultat
            // när problemet inte går att lösa (Övning 3, signalerna).
            const status = result.status === 'INFEASIBLE' ? 'infeasible' : 'failed';
            await db.update(generationJobs)
                .set({ status, message: result.message ?? null, finishedAt: new Date() })
                .where(eq(generationJobs.id, jobId));
            console.warn(`[JobQueue] Job ${jobId} ${status}: ${result.message}`);
        }
    } catch (error) {
        console.error(`[JobQueue] Job ${jobId} crashed:`, error);
        await db.update(generationJobs)
            .set({
                status: 'failed',
                message: error instanceof Error ? error.message : 'Okänt fel i jobbköraren',
                finishedAt: new Date(),
            })
            .where(eq(generationJobs.id, jobId))
            .catch(() => undefined);
    }
}

/**
 * Körs vid serverstart. Den lokala kön lever i processen, så jobb som var
 * 'queued' eller 'running' när servern stängdes är borta. De markeras som
 * 'aborted' så att schemaläggaren ser det och kan starta om dem (K5, Övning 2
 * behov 9). Med Service Bus försvinner behovet: peek-lock levererar
 * meddelandet igen automatiskt (ADR-0011).
 */
export async function recoverInterruptedJobs(): Promise<void> {
    const aborted = await db.update(generationJobs)
        .set({
            status: 'aborted',
            message: 'Körningen avbröts av en omstart av servern. Starta en ny generering.',
            finishedAt: new Date(),
        })
        .where(inArray(generationJobs.status, ['queued', 'running']))
        .returning({ id: generationJobs.id });

    if (aborted.length > 0) {
        console.warn(`[JobQueue] Marked ${aborted.length} interrupted job(s) as aborted:`, aborted.map(j => j.id).join(', '));
    }
}
