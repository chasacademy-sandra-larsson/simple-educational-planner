/**
 * Kursplaner från Skolverkets programstruktur — delad logik mellan
 * UI-routen (POST /:id/initialize-curricula) och intags-agentens verktyg
 * (initialize_curricula), så båda vägarna skriver exakt likadant.
 */

import { db } from '../db';
import { projectClasses, classCurricula, courseInstances } from '../db/schema';
import { eq, inArray } from 'drizzle-orm';
import { CourseCategory } from '../types';

// En komplett gymnasiekursplan omfattar alltid 2500 poäng
export const REQUIRED_TOTAL_POINTS = 2500;

const SKOLVERKET_BASE_URL = 'https://api.skolverket.se/syllabus/v1';

// Råformat från Skolverkets programstruktur-svar (syllabus v1)
interface SkolverketCourseNode {
    code: string;
    name?: string;
    points?: string | number;
}
interface SkolverketSubjectNode {
    name?: string;
    courses?: SkolverketCourseNode[];
}
interface SkolverketProgramStructure {
    program?: {
        foundationSubjects?: { subjects?: SkolverketSubjectNode[] };
        programmeSpecificSubjects?: { subjects?: SkolverketSubjectNode[] };
        orientations?: { code: string; name?: string; subjects?: SkolverketSubjectNode[] }[];
    };
}

export interface SkolverketProgram {
    code: string;
    name: string;
}

/** Nationella program (kod + namn) — grundar programval i Skolverkets lista. */
export async function fetchProgramsFromSkolverket(): Promise<SkolverketProgram[]> {
    const response = await fetch(`${SKOLVERKET_BASE_URL}/programs`, {
        headers: { Accept: 'application/json' },
    });
    if (!response.ok) {
        throw new Error(`Skolverket svarade ${response.status}`);
    }
    const data = await response.json() as { programs?: { code: string; name: string }[] } | { code: string; name: string }[];
    const programs = Array.isArray(data) ? data : data.programs;
    if (!Array.isArray(programs)) {
        throw new Error('Oväntat svarsformat från Skolverket');
    }
    return programs.map(p => ({ code: p.code, name: p.name }));
}

/** Ett programs inriktningar (kan vara tom lista). */
export async function fetchOrientationsFromSkolverket(programCode: string): Promise<{ code: string; name: string }[]> {
    const response = await fetch(`${SKOLVERKET_BASE_URL}/programs/${programCode}`, {
        headers: { Accept: 'application/json' },
    });
    if (!response.ok) {
        throw new Error(`Skolverket svarade ${response.status} för program ${programCode}`);
    }
    const data = await response.json() as SkolverketProgramStructure;
    return (data.program?.orientations ?? []).map(o => ({ code: o.code, name: o.name ?? o.code }));
}

export interface SkolverketCourse {
    courseCode: string;
    courseName: string;
    subject: string | null;
    points: number;
    category: CourseCategory;
    year: number;
    terms: string[];
}

/** Programmets kurser med en standardfördelning över årskurser (~833 p/år mot 2500 p). */
export async function fetchCoursesFromSkolverket(programCode: string, orientationCode: string): Promise<SkolverketCourse[]> {
    try {
        const response = await fetch(`${SKOLVERKET_BASE_URL}/programs/${programCode}`, {
            headers: { Accept: 'application/json' },
        });

        if (!response.ok) {
            throw new Error(`Failed to fetch program structure: ${response.statusText}`);
        }

        const data = await response.json() as SkolverketProgramStructure;
        const courses: SkolverketCourse[] = [];

        // Helper to add courses from a subject list
        const addCoursesFromSubjects = (subjects: SkolverketSubjectNode[] | undefined, category: CourseCategory) => {
            if (!subjects || !Array.isArray(subjects)) return;

            for (const subject of subjects) {
                if (subject.courses && Array.isArray(subject.courses)) {
                    for (const course of subject.courses) {
                        const courseName = course.name?.startsWith('Nivå ')
                            ? `${subject.name} ${course.name.replace('Nivå ', '')}`
                            : course.name ?? course.code;

                        courses.push({
                            courseCode: course.code,
                            courseName: courseName,
                            subject: subject.name ? String(subject.name).toLowerCase() : null,
                            points: parseInt(String(course.points), 10) || 0,
                            category: category,
                            year: 1, // Default to year 1, will be distributed later
                            terms: ['HT', 'VT'], // Default to full year (HT=hösttermin, VT=vårtermin)
                        });
                    }
                }
            }
        };

        // 1. Add foundational subjects
        addCoursesFromSubjects(
            data.program?.foundationSubjects?.subjects,
            'FOUNDATIONAL_SUBJECTS'
        );

        // 2. Add programme-specific subjects
        addCoursesFromSubjects(
            data.program?.programmeSpecificSubjects?.subjects,
            'PROGRAMME_SPECIFIC_SUBJECTS'
        );

        // 3. Add orientation-specific subjects
        if (data.program?.orientations && Array.isArray(data.program.orientations)) {
            const orientation = data.program.orientations.find((o) => o.code === orientationCode);
            if (orientation) {
                addCoursesFromSubjects(orientation.subjects, 'ORIENTATION');
            }
        }

        // Add Individual Choice courses (required: 200p)
        courses.push({
            courseCode: 'INDIVIDUAL_CHOICE_1',
            courseName: 'Individuellt val 1',
            subject: null,
            points: 100,
            category: 'INDIVIDUAL_CHOICE',
            year: 3,
            terms: ['HT'], // Fall term only
        });
        courses.push({
            courseCode: 'INDIVIDUAL_CHOICE_2',
            courseName: 'Individuellt val 2',
            subject: null,
            points: 100,
            category: 'INDIVIDUAL_CHOICE',
            year: 3,
            terms: ['VT'], // Spring term only
        });

        // Add Gymnasiearbete (required: 100p)
        courses.push({
            courseCode: 'GYMNASIEARBETE',
            courseName: 'Gymnasiearbete',
            subject: null,
            points: 100,
            category: 'GYMNASIEARBETE',
            year: 3,
            terms: ['HT', 'VT'], // Full year
        });

        // Distribute courses across years based on total points
        // Target: ~833p per year for 2500p total
        let year1Points = 0, year2Points = 0;
        const targetPerYear = 833;

        // First pass: assign foundation and programme-specific to year 1-2
        // Terms are always ['HT', 'VT'] - the data-loader converts based on course.year
        for (const course of courses) {
            if (course.category === 'FOUNDATIONAL_SUBJECTS' || course.category === 'PROGRAMME_SPECIFIC_SUBJECTS') {
                if (year1Points + course.points <= targetPerYear + 100) {
                    course.year = 1;
                    course.terms = ['HT', 'VT'];
                    year1Points += course.points;
                } else if (year2Points + course.points <= targetPerYear + 100) {
                    course.year = 2;
                    course.terms = ['HT', 'VT'];
                    year2Points += course.points;
                } else {
                    course.year = 3;
                    course.terms = ['HT', 'VT'];
                }
            }
        }

        // Second pass: assign orientation courses to year 2-3
        for (const course of courses) {
            if (course.category === 'ORIENTATION') {
                if (year2Points + course.points <= targetPerYear + 100) {
                    course.year = 2;
                    course.terms = ['HT', 'VT'];
                    year2Points += course.points;
                } else {
                    course.year = 3;
                    course.terms = ['HT', 'VT'];
                }
            }
        }

        // Calculate current total and add Programfördjupning courses to reach 2500p
        const currentTotal = courses.reduce((sum, c) => sum + c.points, 0);

        if (currentTotal < REQUIRED_TOTAL_POINTS) {
            const missingPoints = REQUIRED_TOTAL_POINTS - currentTotal;
            const numExtraCourses = Math.ceil(missingPoints / 100);

            for (let i = 0; i < numExtraCourses; i++) {
                const pointsNeeded = Math.min(100, REQUIRED_TOTAL_POINTS - courses.reduce((sum, c) => sum + c.points, 0));
                if (pointsNeeded <= 0) break;

                courses.push({
                    courseCode: `PROGRAMFORDJUPNING_${i + 1}`,
                    courseName: `Programfördjupning ${i + 1}`,
                    subject: null,
                    points: pointsNeeded,
                    category: 'ORIENTATION',
                    year: i < 2 ? 2 : 3,
                    terms: i < 2 ? ['term3', 'term4'] : ['term5', 'term6'],
                });
            }
        }

        return courses;
    } catch (error) {
        console.error('Error fetching courses from Skolverket:', error);
        return [];
    }
}

export interface InitializeCurriculaResult {
    message: string;
    initialized: number;
    results: { classCode: string; success: boolean; error?: string; courseCount?: number }[];
}

/**
 * Initiera kursplaner från Skolverkets programstruktur.
 * Default (UI-knappen): alla klasser utan komplett kursplan (färre än 20
 * kurser eller inte 2500 poäng) — ett uttryckligt användarval.
 * onlyEmptyClasses (agenten): bara klasser som helt saknar kurser, så att
 * ett medvetet kurerat kursutbud aldrig skrivs över autonomt (eval-fynd:
 * agenten ersatte seedade kursplaner och tappade en tilldelning på vägen).
 * Bevarar lärar-/saltilldelningar på kurser som redan fanns.
 * Anroparen ansvarar för ägarskapskontrollen av projektet.
 */
export async function initializeCurricula(
    projectId: string,
    opts: { onlyEmptyClasses?: boolean } = {},
): Promise<InitializeCurriculaResult> {
    // Get all classes for this project
    const classes = await db.select()
        .from(projectClasses)
        .where(eq(projectClasses.projectId, projectId));

    if (classes.length === 0) {
        return { message: 'No classes found in project', initialized: 0, results: [] };
    }

    // Get existing curricula
    const classIds = classes.map(c => c.id);
    const existingCurricula = await db.select()
        .from(classCurricula)
        .where(inArray(classCurricula.classId, classIds));

    // Find classes without curriculum (or with empty curriculum)
    const curriculaByClass = new Map(existingCurricula.map(c => [c.classId, c]));

    // Also check which curricula have course instances
    const curriculumIds = existingCurricula.map(c => c.id);
    const existingInstances = curriculumIds.length > 0
        ? await db.select()
            .from(courseInstances)
            .where(inArray(courseInstances.curriculumId, curriculumIds))
        : [];

    const instancesByCurriculum = new Map<string, number>();
    for (const instance of existingInstances) {
        const count = instancesByCurriculum.get(instance.curriculumId) || 0;
        instancesByCurriculum.set(instance.curriculumId, count + 1);
    }

    // Find classes that need initialization (no curriculum, incomplete courses, or not 2500 points)
    const MIN_COURSES_FOR_COMPLETE = 20;
    const classesNeedingInit = classes.filter(cls => {
        const curriculum = curriculaByClass.get(cls.id);
        if (!curriculum) return true;
        const instanceCount = instancesByCurriculum.get(curriculum.id) || 0;
        if (opts.onlyEmptyClasses) return instanceCount === 0;
        // Re-initialize if fewer than 20 courses OR if total points is not 2500
        return instanceCount < MIN_COURSES_FOR_COMPLETE || curriculum.totalPoints !== REQUIRED_TOTAL_POINTS;
    });

    if (classesNeedingInit.length === 0) {
        return { message: 'All classes already have curricula', initialized: 0, results: [] };
    }

    const results: InitializeCurriculaResult['results'] = [];

    for (const cls of classesNeedingInit) {
        try {
            // Fetch courses from Skolverket API
            const courses = await fetchCoursesFromSkolverket(cls.programCode, cls.orientationCode);

            if (courses.length === 0) {
                results.push({ classCode: cls.classCode, success: false, error: 'No courses found from Skolverket' });
                continue;
            }

            // Calculate total points
            const totalPoints = courses.reduce((sum, c) => sum + c.points, 0);
            const isValid = totalPoints === REQUIRED_TOTAL_POINTS ? 1 : 0;

            // Create or update curriculum
            let curriculum = curriculaByClass.get(cls.id);

            if (!curriculum) {
                // Create new curriculum
                const [newCurriculum] = await db.insert(classCurricula).values({
                    classId: cls.id,
                    totalPoints,
                    isValid,
                    status: 'draft',
                    version: 1,
                }).returning();
                curriculum = newCurriculum;
            } else {
                // Update existing curriculum
                const [updatedCurriculum] = await db.update(classCurricula)
                    .set({
                        totalPoints,
                        isValid,
                        updatedAt: new Date(),
                    })
                    .where(eq(classCurricula.id, curriculum.id))
                    .returning();
                curriculum = updatedCurriculum;
            }

            // Get existing course instances to preserve teacher/room assignments
            const classInstances = await db.select()
                .from(courseInstances)
                .where(eq(courseInstances.classId, cls.id));

            // Build a map of courseCode -> assignments
            const assignmentMap = new Map<string, { teacherId: string | null, roomId: string | null, lessonDuration: number | null }>();
            for (const inst of classInstances) {
                assignmentMap.set(inst.courseCode, {
                    teacherId: inst.teacherId,
                    roomId: inst.roomId,
                    lessonDuration: inst.lessonDuration,
                });
            }

            // Delete any existing course instances
            await db.delete(courseInstances)
                .where(eq(courseInstances.classId, cls.id));

            // Insert course instances, preserving teacher/room assignments
            await db.insert(courseInstances).values(
                courses.map(course => {
                    const existing = assignmentMap.get(course.courseCode);
                    return {
                        curriculumId: curriculum!.id,
                        classId: cls.id,
                        courseCode: course.courseCode,
                        courseName: course.courseName,
                        subject: course.subject ?? null,
                        points: course.points,
                        category: course.category,
                        year: course.year,
                        terms: course.terms,
                        teacherId: existing?.teacherId || null,
                        roomId: existing?.roomId || null,
                        lessonDuration: existing?.lessonDuration || null,
                    };
                })
            );

            results.push({ classCode: cls.classCode, success: true, courseCount: courses.length });
        } catch (error) {
            console.error(`Error initializing curriculum for class ${cls.classCode}:`, error);
            results.push({ classCode: cls.classCode, success: false, error: 'Failed to initialize' });
        }
    }

    const successCount = results.filter(r => r.success).length;
    return {
        message: `Initialized ${successCount} of ${classesNeedingInit.length} curricula`,
        initialized: successCount,
        results,
    };
}
