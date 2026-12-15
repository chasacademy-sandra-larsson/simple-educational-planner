/**
 * Proxy routes for Skolverket Syllabus API
 *
 * This proxies requests to avoid CORS issues when calling from the frontend.
 */

import { Router, Request, Response } from 'express';
import { CourseCategory } from '../types';

const router = Router();
const BASE_URL = "https://api.skolverket.se/syllabus/v1";

// Råformat från Skolverkets syllabus-API
interface RawCourse {
    code: string;
    name?: string;
    points?: string | number;
}
interface RawSubject {
    code?: string;
    name?: string;
    courses?: RawCourse[];
}
interface RawOrientation {
    code: string;
    name?: string;
    subjects?: RawSubject[];
}
interface RawProgram {
    code: string;
    name?: string;
    category?: string;
    orientations?: RawOrientation[];
    foundationSubjects?: { subjects?: RawSubject[] };
    programmeSpecificSubjects?: { subjects?: RawSubject[] };
    specialization?: { subjects?: RawSubject[] };
    diplomaProject?: { code?: string; name?: string; points?: number };
    individualOption?: { points?: number };
}
interface RawProgramListItem {
    code: string;
    name?: string;
    category?: string;
    schoolTypes?: string[];
}

// Förenklade format som proxyn returnerar till frontend
interface SimplifiedCourse {
    code: string;
    name?: string;
    points: number;
    category: CourseCategory;
    subjectCode?: string;
    subjectName?: string;
}
interface SubjectWithCourses {
    code?: string;
    name?: string;
    courses: Omit<SimplifiedCourse, 'subjectCode' | 'subjectName'>[];
}

// No authentication required - Skolverket data is public

/**
 * Timeout + dygnscache med stale-while-error (Övning 6 i arbetsdokumentet).
 *
 * - Ett normalt svar tar < 1 s; utan timeout hänger anropet i ~4 min när
 *   Skolverket ligger nere och binder upp API:t (kaskadfel-risken).
 * - Program och kurser ändras någon gång per år, så ett dygns cache är säkert.
 * - Stale-while-error: vid timeout/fel returneras ett utgånget cachesvar om
 *   det finns — kurser från igår är bättre än ingenting.
 */
const TIMEOUT_MS = 5000;
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;

interface CacheEntry {
    data: unknown;
    fetchedAt: number;
}
const cache = new Map<string, CacheEntry>();

type SkolverketResult =
    | { ok: true; data: unknown; stale: boolean }
    | { ok: false; status: number; message: string };

async function fetchSkolverket(path: string): Promise<SkolverketResult> {
    const cached = cache.get(path);
    if (cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) {
        return { ok: true, data: cached.data, stale: false };
    }

    try {
        const response = await fetch(`${BASE_URL}${path}`, {
            headers: { Accept: 'application/json' },
            signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        if (response.status === 404) {
            // Ett riktigt svar (resursen finns inte) — ska inte maskeras av cachen
            return { ok: false, status: 404, message: 'Hittades inte hos Skolverket' };
        }
        if (!response.ok) {
            throw new Error(`Skolverket svarade ${response.status}`);
        }
        const data = await response.json();
        cache.set(path, { data, fetchedAt: Date.now() });
        return { ok: true, data, stale: false };
    } catch (err) {
        if (cached) {
            console.warn(`[Skolverket] ${path}: ${err instanceof Error ? err.message : err} — använder utgånget cachesvar`);
            return { ok: true, data: cached.data, stale: true };
        }
        const timedOut = err instanceof Error && err.name === 'TimeoutError';
        console.error(`[Skolverket] ${path}:`, err);
        return {
            ok: false,
            status: 503,
            message: timedOut
                ? 'Skolverket svarar inte just nu (timeout). Försök igen om en stund.'
                : 'Kunde inte nå Skolverkets API. Försök igen om en stund.',
        };
    }
}

/**
 * GET /api/skolverket/programs
 * Get all programs from Skolverket
 */
router.get('/programs', async (req: Request, res: Response) => {
    try {
        const result = await fetchSkolverket('/programs');
        if (!result.ok) {
            return res.status(result.status).json({ error: result.message });
        }
        if (result.stale) res.set('X-Skolverket-Cache', 'stale');
        const data = result.data as { programs?: RawProgramListItem[] } | RawProgramListItem[];

        // Extract just the programs array
        const programs = Array.isArray(data) ? data : data.programs;

        if (!Array.isArray(programs)) {
            return res.status(500).json({ error: 'Unexpected response format from Skolverket' });
        }

        // Return simplified program list
        const simplifiedPrograms = programs.map((p) => ({
            code: p.code,
            name: p.name,
            category: p.category,
            schoolTypes: p.schoolTypes,
        }));

        res.json(simplifiedPrograms);
    } catch (error) {
        console.error('Error fetching programs from Skolverket:', error);
        res.status(500).json({ error: 'Failed to fetch programs from Skolverket' });
    }
});

/**
 * GET /api/skolverket/programs/:code
 * Get detailed program info including orientations
 */
router.get('/programs/:code', async (req: Request, res: Response) => {
    try {
        const { code } = req.params;

        const result = await fetchSkolverket(`/programs/${encodeURIComponent(code)}`);
        if (!result.ok) {
            return res.status(result.status).json({ error: result.message });
        }
        if (result.stale) res.set('X-Skolverket-Cache', 'stale');
        const data = result.data as { program?: RawProgram };
        const program = data.program;

        if (!program) {
            return res.status(404).json({ error: 'Program not found' });
        }

        // Extract orientations
        const orientations = (program.orientations || []).map((o) => ({
            code: o.code,
            name: o.name,
            programCode: code,
        }));

        // Extract foundational subjects with courses
        const foundationSubjects = extractSubjectsWithCourses(
            program.foundationSubjects?.subjects || [],
            'FOUNDATIONAL_SUBJECTS'
        );

        // Extract programme-specific subjects with courses
        const programmeSpecificSubjects = extractSubjectsWithCourses(
            program.programmeSpecificSubjects?.subjects || [],
            'PROGRAMME_SPECIFIC_SUBJECTS'
        );

        // Extract orientation subjects with courses for each orientation
        const orientationsWithCourses = (program.orientations || []).map((o) => ({
            code: o.code,
            name: o.name,
            subjects: extractSubjectsWithCourses(o.subjects || [], 'ORIENTATION'),
        }));

        // Extract specialization (programfördjupning) subjects
        const specializationSubjects = extractSubjectsWithCourses(
            program.specialization?.subjects || [],
            'PROGRAMME_SPECIALIZATION'
        );

        // Get diploma project info
        const diplomaProject = program.diplomaProject ? {
            code: program.diplomaProject.code,
            name: program.diplomaProject.name || 'Gymnasiearbete',
            points: program.diplomaProject.points || 100,
        } : null;

        // Get individual option info
        const individualOption = program.individualOption ? {
            points: program.individualOption.points || 200,
        } : { points: 200 };

        res.json({
            code: program.code,
            name: program.name,
            category: program.category,
            orientations,
            foundationSubjects,
            programmeSpecificSubjects,
            orientationsWithCourses,
            specializationSubjects,
            diplomaProject,
            individualOption,
        });
    } catch (error) {
        console.error('Error fetching program from Skolverket:', error);
        res.status(500).json({ error: 'Failed to fetch program from Skolverket' });
    }
});

/**
 * GET /api/skolverket/programs/:code/orientations
 * Get orientations for a specific program
 */
router.get('/programs/:code/orientations', async (req: Request, res: Response) => {
    try {
        const { code } = req.params;

        const result = await fetchSkolverket(`/programs/${encodeURIComponent(code)}`);
        if (!result.ok) {
            return res.status(result.status).json({ error: result.message });
        }
        if (result.stale) res.set('X-Skolverket-Cache', 'stale');
        const data = result.data as { program?: RawProgram };
        const program = data.program;

        if (!program) {
            return res.status(404).json({ error: 'Program not found' });
        }

        // Extract orientations
        const orientations = (program.orientations || []).map((o) => ({
            code: o.code,
            name: o.name,
            programCode: code,
        }));

        res.json(orientations);
    } catch (error) {
        console.error('Error fetching orientations from Skolverket:', error);
        res.status(500).json({ error: 'Failed to fetch orientations from Skolverket' });
    }
});

/**
 * GET /api/skolverket/programs/:code/courses
 * Get all courses for a program (optionally filtered by orientation)
 */
router.get('/programs/:code/courses', async (req: Request, res: Response) => {
    try {
        const { code } = req.params;
        const orientationCode = req.query.orientation as string | undefined;

        const result = await fetchSkolverket(`/programs/${encodeURIComponent(code)}`);
        if (!result.ok) {
            return res.status(result.status).json({ error: result.message });
        }
        if (result.stale) res.set('X-Skolverket-Cache', 'stale');
        const data = result.data as { program?: RawProgram };
        const program = data.program;

        if (!program) {
            return res.status(404).json({ error: 'Program not found' });
        }

        const courses: SimplifiedCourse[] = [];

        // Add foundational subjects
        addCoursesFromSubjects(
            program.foundationSubjects?.subjects || [],
            'FOUNDATIONAL_SUBJECTS',
            courses
        );

        // Add programme-specific subjects
        addCoursesFromSubjects(
            program.programmeSpecificSubjects?.subjects || [],
            'PROGRAMME_SPECIFIC_SUBJECTS',
            courses
        );

        // Add orientation subjects if orientation is specified
        if (orientationCode && program.orientations) {
            const orientation = program.orientations.find((o) => o.code === orientationCode);
            if (orientation) {
                addCoursesFromSubjects(
                    orientation.subjects || [],
                    'ORIENTATION',
                    courses
                );
            }
        }

        // Add specialization subjects
        addCoursesFromSubjects(
            program.specialization?.subjects || [],
            'PROGRAMME_SPECIALIZATION',
            courses
        );

        res.json(courses);
    } catch (error) {
        console.error('Error fetching courses from Skolverket:', error);
        res.status(500).json({ error: 'Failed to fetch courses from Skolverket' });
    }
});

/**
 * Helper function to extract subjects with their courses
 */
function extractSubjectsWithCourses(subjects: RawSubject[], category: CourseCategory): SubjectWithCourses[] {
    const result: SubjectWithCourses[] = [];

    for (const subject of subjects) {
        if (subject.courses && Array.isArray(subject.courses)) {
            const subjectData = {
                code: subject.code,
                name: subject.name,
                courses: subject.courses.map((course) => ({
                    code: course.code,
                    name: course.name?.startsWith('Nivå ')
                        ? `${subject.name} ${course.name.replace('Nivå ', '')}`
                        : course.name,
                    points: parseInt(String(course.points), 10) || 0,
                    category,
                })),
            };
            result.push(subjectData);
        }
    }

    return result;
}

/**
 * Helper function to add courses from subjects array
 */
function addCoursesFromSubjects(subjects: RawSubject[], category: CourseCategory, courses: SimplifiedCourse[]): void {
    for (const subject of subjects) {
        if (subject.courses && Array.isArray(subject.courses)) {
            for (const course of subject.courses) {
                const courseName = course.name?.startsWith('Nivå ')
                    ? `${subject.name} ${course.name.replace('Nivå ', '')}`
                    : course.name;

                courses.push({
                    code: course.code,
                    name: courseName,
                    points: parseInt(String(course.points), 10) || 0,
                    category,
                    subjectCode: subject.code,
                    subjectName: subject.name,
                });
            }
        }
    }
}

export default router;
