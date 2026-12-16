/**
 * Preflight checks — arithmetic sanity checks run before the CP-SAT solver.
 * See docs/SCHEDULER-V1-PLAN.md "Preflight". Warnings only, never blocks.
 */

import { SolverInput } from './types';

export type PreflightSeverity = 'warning' | 'error';

export interface PreflightWarning {
    severity: PreflightSeverity;
    type: string;
    message: string;
    courseInstanceId?: string;
    teacherId?: string;
    classId?: string;
}

/**
 * Step function from ADR-0002: tjänstegrad → free days per week.
 */
function freeDaysForPercent(pct: number): number {
    const floored = Math.floor(pct);
    if (floored < 50) return 3;
    if (floored < 80) return 2;
    if (floored === 80) return 1;
    return 0;
}

export function runPreflight(input: SolverInput): PreflightWarning[] {
    const warnings: PreflightWarning[] = [];
    const { settings, courses, teachers, classes, rooms } = input;

    // Approximate slots per day: usable minutes (day length minus lunch) divided by min lesson duration.
    const usableMinPerDay = Math.max(
        0,
        settings.latestLessonEnd - settings.earliestLessonStart - settings.lunchDuration,
    );
    const slotsPerDay = Math.max(1, Math.floor(usableMinPerDay / Math.max(settings.minLessonDuration, 1)));

    // Lookup map for friendlier error messages
    const classById = new Map(classes.map(c => [c.id, c]));

    // --- Per-course checks ----------------------------------------------------
    for (const c of courses) {
        const label = `${c.courseName} (${c.courseCode})`;
        // Pseudo-courses (mentor time, etc.) have an underscore prefix and skip user-facing checks.
        const isPseudo = c.courseCode.startsWith('_');

        // lessonsPerWeek = 0 → won't be scheduled
        if (c.lessonsPerWeek === 0) {
            warnings.push({
                severity: 'warning',
                type: 'COURSE_NOT_SCHEDULED',
                message: `${label}: får 0 lektioner i veckan och schemaläggs därför inte. Öka kursens minuter per vecka eller sänk lektionslängden under Underlag (min/vecka).`,
                courseInstanceId: c.courseInstanceId,
            });
            continue; // No further checks make sense
        }

        // > 5 lessons/week — INFEASIBLE per AllDifferent constraint
        if (c.lessonsPerWeek > 5) {
            warnings.push({
                severity: 'error',
                type: 'COURSE_TOO_MANY_LESSONS',
                message: `${label}: behöver ${c.lessonsPerWeek} lektioner i veckan, men högst 5 ryms (en lektion per dag och kurs). Förläng lektionerna under Underlag (min/vecka) så att färre pass räcker.`,
                courseInstanceId: c.courseInstanceId,
            });
        }

        // Rounding diff > 5 min/week
        const actualMin = c.lessonsPerWeek * c.lessonDuration;
        const diff = Math.abs(actualMin - c.minutesPerWeek);
        if (diff > 5) {
            warnings.push({
                severity: 'error',
                type: 'COURSE_ROUNDING_DIFF',
                message: `${label}: lektionerna ger ${actualMin} min/vecka men kursen behöver ${c.minutesPerWeek} — det skiljer ${diff} min. Justera kursens lektionslängd under Underlag (min/vecka).`,
                courseInstanceId: c.courseInstanceId,
            });
        }

        // No teacher assigned
        if (!c.teacherId) {
            warnings.push({
                severity: 'error',
                type: 'COURSE_NO_TEACHER',
                message: `${label}: har ingen lärare ännu. Tilldela en under Lärare & tjänstefördelning, eller be assistenten.`,
                courseInstanceId: c.courseInstanceId,
            });
        }

        // No subject — rooms with allowedSubjects can't be subject-matched (skip for pseudo-courses)
        if (!c.subject && !isPseudo) {
            warnings.push({
                severity: 'warning',
                type: 'COURSE_NO_SUBJECT',
                message: `${label}: saknar ämne och kan därför bara få salar utan ämnesbegränsning. Hämta ämnet från Skolverket i kursplaneringsvyn för rätt salstilldelning.`,
                courseInstanceId: c.courseInstanceId,
            });
        }
    }

    // --- Termindatum saknas -----------------------------------------------------
    // Utan termindatum blir veckor 0 och årets kurser försvinner tyst ur
    // underlaget — preflight måste säga det, annars ser ett tomt läsår "klart" ut.
    for (const y of input.yearsMissingTermDates ?? []) {
        warnings.push({
            severity: 'error',
            type: 'TERM_DATES_MISSING',
            message: `Termindatum saknas för åk ${y} (${input.academicYear}): utan terminens start- och slutdatum går det inte att räkna ut lektioner per vecka, så årskursens kurser kan inte schemaläggas. Sätt datumen under Inställningar, eller be assistenten.`,
        });
    }

    // --- Tilldelad lärare utan tjänstegrad -------------------------------------
    // Data-loadern släpper bara in lärare med tjänstefördelning > 0 i solvern.
    // En tilldelad lärare utan tjänstegrad skulle därför schemaläggas utan
    // lediga-dagar-regeln (ADR-0002) — det måste stoppas här.
    for (const t of input.teachersMissingServicePoints ?? []) {
        warnings.push({
            severity: 'error',
            type: 'TEACHER_NO_SERVICE_POINTS',
            message: `${t.name}: undervisar kurser i läsåret men saknar tjänstegrad. Sätt tjänstepoäng under Lärare & tjänstefördelning (600 = heltid) — utan den kan lärarens lediga dagar inte beräknas.`,
            teacherId: t.id,
        });
    }

    // --- Per-teacher workload check ------------------------------------------
    const lessonsPerTeacher = new Map<string, number>();
    for (const c of courses) {
        if (!c.teacherId || c.lessonsPerWeek === 0) continue;
        lessonsPerTeacher.set(c.teacherId, (lessonsPerTeacher.get(c.teacherId) ?? 0) + c.lessonsPerWeek);
    }
    for (const t of teachers) {
        const lessonCount = lessonsPerTeacher.get(t.id) ?? 0;
        if (lessonCount === 0) continue;
        const pct = (t.servicePoints / Math.max(settings.fullTimeServicePoints, 1)) * 100;
        const freeDays = freeDaysForPercent(pct);
        const workDays = 5 - freeDays;
        const maxLessons = workDays * slotsPerDay;
        if (lessonCount > maxLessons) {
            warnings.push({
                severity: 'warning',
                type: 'TEACHER_OVERLOAD',
                message: `${t.name}: har ${lessonCount} lektioner i veckan, men tjänstegraden ger ${workDays} arbetsdagar och där ryms högst ~${maxLessons} lektioner. Flytta kurser till en annan lärare eller höj tjänstegraden.`,
                teacherId: t.id,
            });
        }
    }

    // --- Per-class workload check --------------------------------------------
    const lessonsPerClass = new Map<string, number>();
    for (const c of courses) {
        if (c.lessonsPerWeek === 0) continue;
        lessonsPerClass.set(c.classId, (lessonsPerClass.get(c.classId) ?? 0) + c.lessonsPerWeek);
    }
    for (const [classId, lessonCount] of lessonsPerClass) {
        const maxLessons = 5 * slotsPerDay;
        if (lessonCount > maxLessons) {
            const cls = classById.get(classId);
            const label = cls?.classCode ?? classId.slice(0, 8);
            warnings.push({
                severity: 'warning',
                type: 'CLASS_OVERLOAD',
                message: `${label}: har ${lessonCount} lektioner i veckan men bara ~${maxLessons} ryms (5 dagar × ~${slotsPerDay} lektioner per dag). Flytta kurser till en annan termin i kursplaneringsvyn.`,
                classId,
            });
        }
    }

    // --- Per-subject room capacity check -------------------------------------
    const lessonMinutesBySubject = new Map<string, number>();
    for (const c of courses) {
        if (!c.subject || c.lessonsPerWeek === 0) continue;
        const cur = lessonMinutesBySubject.get(c.subject) ?? 0;
        lessonMinutesBySubject.set(c.subject, cur + c.lessonsPerWeek * c.lessonDuration);
    }
    const dayMinutes = settings.latestLessonEnd - settings.earliestLessonStart;
    for (const [subject, neededMin] of lessonMinutesBySubject) {
        const matchingRoomCount = rooms.filter(r => {
            const allowed = r.allowedSubjects;
            return allowed === null || (Array.isArray(allowed) && allowed.includes(subject));
        }).length;
        const availableMin = matchingRoomCount * 5 * dayMinutes;
        if (neededMin > availableMin) {
            warnings.push({
                severity: 'warning',
                type: 'SUBJECT_ROOM_SHORTAGE',
                message: `Ämnet ${subject} behöver ${neededMin} min/vecka i en lämplig sal, men salarna som tillåter ämnet rymmer bara ${availableMin} min/vecka (${matchingRoomCount} salar). Lägg till salar under Salar, eller tillåt ämnet i fler salar.`,
            });
        }
    }

    return warnings;
}
