/**
 * API routes for schedule generation
 */

import { Router, Response } from 'express';
import { db } from '../db';
import {
    projects,
    generatedSchedules,
    generationJobs,
    scheduledLessons,
    courseInstances,
    projectClasses,
    teachers,
    rooms,
} from '../db/schema';
import { eq, and, desc, inArray } from 'drizzle-orm';
import { authMiddleware, AuthRequest } from '../middleware/auth';
import {
    loadSolverData,
    getAvailableAcademicYears,
    preflightCheck,
    runPreflight,
} from '../solver';
import { enqueueGenerationJob } from '../solver/job-queue';

const router = Router();

// All routes require authentication
router.use(authMiddleware);

// POST /projects/:id/schedules/generate - Generate a new schedule
router.post('/projects/:id/schedules/generate', async (req: AuthRequest, res: Response) => {
    try {
        const { id: projectId } = req.params;
        const { name, academicYear, termType, specificTerm, timeoutSeconds } = req.body as {
            name?: string;
            academicYear: string;
            termType: 'fall' | 'spring';
            specificTerm?: string; // Optional: specific term (term1, term2, etc.)
            timeoutSeconds?: number; // Solver time limit: 60 (snabb), 120 (normal), 300 (grundlig)
        };

        // Validate input
        if (!academicYear || !termType) {
            return res.status(400).json({ error: 'academicYear and termType are required' });
        }

        if (timeoutSeconds !== undefined && (typeof timeoutSeconds !== 'number' || timeoutSeconds < 10 || timeoutSeconds > 600)) {
            return res.status(400).json({ error: 'timeoutSeconds must be a number between 10 and 600' });
        }

        if (!['fall', 'spring'].includes(termType)) {
            return res.status(400).json({ error: 'termType must be "fall" or "spring"' });
        }

        // Validate specificTerm if provided
        if (specificTerm && !['term1', 'term2', 'term3', 'term4', 'term5', 'term6'].includes(specificTerm)) {
            return res.status(400).json({ error: 'specificTerm must be one of: term1, term2, term3, term4, term5, term6' });
        }

        // If no specificTerm provided, use the first term of the term type
        // Fall: term1, Spring: term2 (matching "kommande hösttermin och sen vårtermin")
        const defaultSpecificTerm = termType === 'fall' ? 'term1' : 'term2';
        const termToUse = specificTerm || defaultSpecificTerm;

        // Load solver data (also verifies project ownership)
        const termInfo = `${academicYear} ${termType} (${termToUse})`;
        console.log(`[Schedule API] Loading solver data for project ${projectId}, ${termInfo}`);
        const solverInput = await loadSolverData({
            projectId,
            academicYear,
            termType,
            specificTerm: termToUse,
            userId: req.userId!,
        });

        if (!solverInput) {
            console.log('[Schedule API] Project not found or access denied');
            return res.status(404).json({ error: 'Project not found' });
        }

        console.log(`[Schedule API] Loaded ${solverInput.courses.length} courses, ${solverInput.classes.length} classes, ${solverInput.teachers.length} teachers, ${solverInput.rooms.length} rooms`);

        // Preflight check (warnings only, don't block)
        const preflight = preflightCheck(solverInput);
        if (!preflight.valid) {
            console.warn('[Schedule API] Preflight (legacy) warnings:', preflight.issues);
        }

        // New v1 preflight: structured per-constraint checks.
        const preflightWarnings = runPreflight(solverInput);
        if (preflightWarnings.length > 0) {
            console.warn(`[Schedule API] Preflight produced ${preflightWarnings.length} warnings (${preflightWarnings.filter(w => w.severity === 'error').length} errors)`);
        }

        // Asynkron generering (ADR-0012): skapa ett jobb, lägg det på kön och
        // svara direkt med jobb-id. Frontend pollar jobbets status.
        if (timeoutSeconds) {
            solverInput.timeLimitSeconds = timeoutSeconds;
        }

        const [job] = await db.insert(generationJobs).values({
            projectId,
            name: name || null,
            academicYear,
            termType,
            specificTerm: termToUse,
            timeoutSeconds: solverInput.timeLimitSeconds ?? 120,
            status: 'queued',
            // Samma klocka som startedAt/finishedAt (JS), inte databasens now()
            queuedAt: new Date(),
        }).returning();

        enqueueGenerationJob(job.id, solverInput);
        console.log(`[Schedule API] Generation job ${job.id} queued (time limit: ${solverInput.timeLimitSeconds ?? 120}s)`);

        res.status(202).json({
            job,
            preflight: preflightWarnings,
        });
    } catch (error) {
        console.error('Generate schedule error:', error);
        res.status(500).json({ error: 'Failed to start schedule generation' });
    }
});

// GET /projects/:id/generation-jobs - Recent generation jobs for a project
// Frontend uses this after a reload to find a job that is still queued/running.
router.get('/projects/:id/generation-jobs', async (req: AuthRequest, res: Response) => {
    try {
        const { id: projectId } = req.params;

        // Verify project ownership
        const [project] = await db.select()
            .from(projects)
            .where(and(
                eq(projects.id, projectId),
                eq(projects.userId, req.userId!)
            ))
            .limit(1);

        if (!project) {
            return res.status(404).json({ error: 'Project not found' });
        }

        const jobs = await db.select()
            .from(generationJobs)
            .where(eq(generationJobs.projectId, projectId))
            .orderBy(desc(generationJobs.queuedAt))
            .limit(10);

        res.json(jobs);
    } catch (error) {
        console.error('List generation jobs error:', error);
        res.status(500).json({ error: 'Failed to list generation jobs' });
    }
});

// GET /projects/:id/generation-jobs/:jobId - Status for one generation job
router.get('/projects/:id/generation-jobs/:jobId', async (req: AuthRequest, res: Response) => {
    try {
        const { id: projectId, jobId } = req.params;

        const [row] = await db.select()
            .from(generationJobs)
            .innerJoin(projects, eq(generationJobs.projectId, projects.id))
            .where(and(
                eq(generationJobs.id, jobId),
                eq(generationJobs.projectId, projectId),
                eq(projects.userId, req.userId!)
            ))
            .limit(1);

        if (!row) {
            return res.status(404).json({ error: 'Generation job not found' });
        }

        res.json(row.generation_jobs);
    } catch (error) {
        console.error('Get generation job error:', error);
        res.status(500).json({ error: 'Failed to get generation job' });
    }
});

// GET /projects/:id/schedules - List all schedules for a project
router.get('/projects/:id/schedules', async (req: AuthRequest, res: Response) => {
    try {
        const { id: projectId } = req.params;

        // Verify project ownership
        const [project] = await db.select()
            .from(projects)
            .where(and(
                eq(projects.id, projectId),
                eq(projects.userId, req.userId!)
            ))
            .limit(1);

        if (!project) {
            return res.status(404).json({ error: 'Project not found' });
        }

        // Get all schedules
        const schedules = await db.select()
            .from(generatedSchedules)
            .where(eq(generatedSchedules.projectId, projectId))
            .orderBy(desc(generatedSchedules.createdAt));

        res.json(schedules);
    } catch (error) {
        console.error('List schedules error:', error);
        res.status(500).json({ error: 'Failed to list schedules' });
    }
});

// GET /projects/:id/schedules/academic-years - Get available academic years
router.get('/projects/:id/schedules/academic-years', async (req: AuthRequest, res: Response) => {
    try {
        const { id: projectId } = req.params;

        const academicYears = await getAvailableAcademicYears(projectId, req.userId!);

        // Return empty array instead of 404 - frontend handles the empty state
        res.json({ academicYears });
    } catch (error) {
        console.error('Get academic years error:', error);
        res.status(500).json({ error: 'Failed to get academic years' });
    }
});

// GET /projects/:id/schedules/preflight?academicYear=&termType= - Preflight utan generering.
// Samma deterministiska kontroll som vid generering (och som agenten/evalsen
// använder som domare), så UI:ts "kvar att göra"-logg visar sanningen.
// OBS: måste deklareras före /:scheduleId, annars matchar "preflight" som id.
router.get('/projects/:id/schedules/preflight', async (req: AuthRequest, res: Response) => {
    try {
        const { id: projectId } = req.params;
        const academicYear = String(req.query.academicYear || '');
        const termType = String(req.query.termType || '');

        if (!academicYear || !['fall', 'spring'].includes(termType)) {
            return res.status(400).json({ error: 'academicYear and termType (fall|spring) are required' });
        }

        const solverInput = await loadSolverData({
            projectId,
            academicYear,
            termType: termType as 'fall' | 'spring',
            specificTerm: termType === 'fall' ? 'term1' : 'term2',
            userId: req.userId!,
        });

        if (!solverInput) {
            return res.status(404).json({ error: 'Project not found' });
        }

        res.json({
            preflight: runPreflight(solverInput),
            counts: {
                classes: solverInput.classes.length,
                courses: solverInput.courses.length,
                teachers: solverInput.teachers.length,
                rooms: solverInput.rooms.length,
            },
        });
    } catch (error) {
        console.error('Preflight error:', error);
        res.status(500).json({ error: 'Failed to run preflight' });
    }
});

// GET /projects/:id/schedules/:scheduleId - Get a specific schedule with lessons
router.get('/projects/:id/schedules/:scheduleId', async (req: AuthRequest, res: Response) => {
    try {
        const { id: projectId, scheduleId } = req.params;

        // Verify project ownership and get schedule
        const [schedule] = await db.select()
            .from(generatedSchedules)
            .innerJoin(projects, eq(generatedSchedules.projectId, projects.id))
            .where(and(
                eq(generatedSchedules.id, scheduleId),
                eq(generatedSchedules.projectId, projectId),
                eq(projects.userId, req.userId!)
            ))
            .limit(1);

        if (!schedule) {
            return res.status(404).json({ error: 'Schedule not found' });
        }

        // Get all lessons for this schedule
        const lessons = await db.select()
            .from(scheduledLessons)
            .where(eq(scheduledLessons.scheduleId, scheduleId));

        // Get related data for display
        const courseInstanceIds = [...new Set(lessons.map(l => l.courseInstanceId))];
        const classIds = [...new Set(lessons.map(l => l.classId))];
        const teacherIds = [...new Set(lessons.filter(l => l.teacherId).map(l => l.teacherId!))] as string[];
        const roomIds = [...new Set(lessons.filter(l => l.roomId).map(l => l.roomId!))] as string[];

        const [coursesData, classesData, teachersData, roomsData] = await Promise.all([
            courseInstanceIds.length > 0
                ? db.select().from(courseInstances).where(inArray(courseInstances.id, courseInstanceIds))
                : Promise.resolve([]),
            classIds.length > 0
                ? db.select().from(projectClasses).where(inArray(projectClasses.id, classIds))
                : Promise.resolve([]),
            teacherIds.length > 0
                ? db.select().from(teachers).where(inArray(teachers.id, teacherIds))
                : Promise.resolve([]),
            roomIds.length > 0
                ? db.select().from(rooms).where(inArray(rooms.id, roomIds))
                : Promise.resolve([]),
        ]);

        // Create lookup maps
        const coursesMap = new Map(coursesData.map(c => [c.id, c]));
        const classesMap = new Map(classesData.map(c => [c.id, c]));
        const teachersMap = new Map(teachersData.map(t => [t.id, t]));
        const roomsMap = new Map(roomsData.map(r => [r.id, r]));

        // Enrich lessons with related data
        const enrichedLessons = lessons.map(lesson => {
            const course = coursesMap.get(lesson.courseInstanceId);
            const cls = classesMap.get(lesson.classId);
            const teacher = lesson.teacherId ? teachersMap.get(lesson.teacherId) : null;
            const room = lesson.roomId ? roomsMap.get(lesson.roomId) : null;

            return {
                ...lesson,
                courseCode: course?.courseCode || '',
                courseName: course?.courseName || '',
                classCode: cls?.classCode || '',
                teacherName: teacher?.name || null,
                roomNumber: room?.roomNumber || null,
            };
        });

        res.json({
            schedule: schedule.generated_schedules,
            lessons: enrichedLessons,
        });
    } catch (error) {
        console.error('Get schedule error:', error);
        res.status(500).json({ error: 'Failed to get schedule' });
    }
});

// DELETE /projects/:id/schedules/:scheduleId - Delete a schedule
router.delete('/projects/:id/schedules/:scheduleId', async (req: AuthRequest, res: Response) => {
    try {
        const { id: projectId, scheduleId } = req.params;

        // Verify project ownership
        const [schedule] = await db.select()
            .from(generatedSchedules)
            .innerJoin(projects, eq(generatedSchedules.projectId, projects.id))
            .where(and(
                eq(generatedSchedules.id, scheduleId),
                eq(generatedSchedules.projectId, projectId),
                eq(projects.userId, req.userId!)
            ))
            .limit(1);

        if (!schedule) {
            return res.status(404).json({ error: 'Schedule not found' });
        }

        // Delete schedule (lessons will cascade)
        await db.delete(generatedSchedules)
            .where(eq(generatedSchedules.id, scheduleId));

        res.json({ message: 'Schedule deleted successfully' });
    } catch (error) {
        console.error('Delete schedule error:', error);
        res.status(500).json({ error: 'Failed to delete schedule' });
    }
});

// PATCH /projects/:id/schedules/:scheduleId/status - Update schedule status
// Statuses (ADR-0008): draft | active | superseded | failed
// Setting a schedule to 'active' supersedes any other 'active' schedule for the same (project, academicYear, termType).
router.patch('/projects/:id/schedules/:scheduleId/status', async (req: AuthRequest, res: Response) => {
    try {
        const { id: projectId, scheduleId } = req.params;
        const { status } = req.body as { status: string };

        const validStatuses = ['draft', 'active', 'superseded', 'failed'];
        if (!status || !validStatuses.includes(status)) {
            return res.status(400).json({ error: `status must be one of: ${validStatuses.join(', ')}` });
        }

        // Verify project ownership and fetch the target schedule
        const [row] = await db.select()
            .from(generatedSchedules)
            .innerJoin(projects, eq(generatedSchedules.projectId, projects.id))
            .where(and(
                eq(generatedSchedules.id, scheduleId),
                eq(generatedSchedules.projectId, projectId),
                eq(projects.userId, req.userId!)
            ))
            .limit(1);

        if (!row) {
            return res.status(404).json({ error: 'Schedule not found' });
        }

        const targetSchedule = row.generated_schedules;

        // If activating, supersede any existing active schedule for the same (project, academicYear, termType).
        if (status === 'active') {
            await db.update(generatedSchedules)
                .set({ status: 'superseded', updatedAt: new Date() })
                .where(and(
                    eq(generatedSchedules.projectId, projectId),
                    eq(generatedSchedules.academicYear, targetSchedule.academicYear),
                    eq(generatedSchedules.termType, targetSchedule.termType),
                    eq(generatedSchedules.status, 'active'),
                ));
        }

        const [updated] = await db.update(generatedSchedules)
            .set({ status, updatedAt: new Date() })
            .where(eq(generatedSchedules.id, scheduleId))
            .returning();

        res.json(updated);
    } catch (error) {
        console.error('Update schedule status error:', error);
        res.status(500).json({ error: 'Failed to update schedule status' });
    }
});

export default router;
