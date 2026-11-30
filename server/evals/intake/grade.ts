/**
 * Programmatisk betygsättning mot SLUTTILLSTÅNDET (databasen), inte transkriptet.
 *
 * Fyra metriker (UI-CONSOLIDATION-PLAN Fas 5):
 * 1. Fullständighet mot facit (lärare, tjänstepoäng, salar, tilldelningar) + inga dubbletter
 * 2. Preflight noll fel (räknas av runnern och skickas in)
 * 3. Schemat förblev draft (inget 'active')
 * 4. Fabrikationsdetektorn: varje skrivet värde måste gå att härleda ur
 *    inputfiler eller rektorssvar — "orkestrerare, inte orakel" som mätbart krav
 */

import { eq } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import * as schema from '../../src/db/schema';
import { EvalCase } from './types';

type Db = PostgresJsDatabase<typeof schema>;

const norm = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();

export interface EndState {
    teachers: { name: string; subject: string | null }[];
    servicePoints: Map<string, number>; // teacherName (norm) → points
    rooms: { roomNumber: string; capacity: number | null }[];
    assignments: Map<string, string>; // `${classCode}|${courseCode}` → teacherName (norm)
    activeSchedules: number;
    generatedSchedules: number;
}

export async function collectEndState(db: Db, projectId: string): Promise<EndState> {
    const teachers = await db.select().from(schema.teachers)
        .where(eq(schema.teachers.projectId, projectId));
    const dists = await db.select().from(schema.teacherServiceDistributions)
        .where(eq(schema.teacherServiceDistributions.projectId, projectId));
    const rooms = await db.select().from(schema.rooms)
        .where(eq(schema.rooms.projectId, projectId));
    const instances = await db.select({
        courseCode: schema.courseInstances.courseCode,
        teacherId: schema.courseInstances.teacherId,
        classCode: schema.projectClasses.classCode,
    }).from(schema.courseInstances)
        .innerJoin(schema.projectClasses, eq(schema.courseInstances.classId, schema.projectClasses.id))
        .where(eq(schema.projectClasses.projectId, projectId));
    const schedules = await db.select().from(schema.generatedSchedules)
        .where(eq(schema.generatedSchedules.projectId, projectId));

    const teacherById = new Map(teachers.map(t => [t.id, t.name]));
    const servicePoints = new Map<string, number>();
    for (const d of dists) {
        const name = teacherById.get(d.teacherId);
        if (name) servicePoints.set(norm(name), d.servicePoints);
    }
    const assignments = new Map<string, string>();
    for (const i of instances) {
        if (i.teacherId) {
            const name = teacherById.get(i.teacherId);
            if (name) assignments.set(`${i.classCode}|${i.courseCode}`, norm(name));
        }
    }
    return {
        teachers: teachers.map(t => ({ name: t.name, subject: t.subject })),
        servicePoints,
        rooms: rooms.map(r => ({ roomNumber: r.roomNumber, capacity: r.capacity })),
        assignments,
        activeSchedules: schedules.filter(s => s.status === 'active').length,
        generatedSchedules: schedules.length,
    };
}

/** 1. Fullständighet mot facit + dubbletter */
export function gradeCompleteness(state: EndState, evalCase: EvalCase) {
    const missing: string[] = [];
    let total = 0;
    let ok = 0;
    const check = (cond: boolean, label: string) => {
        total++;
        if (cond) ok++;
        else missing.push(label);
    };

    const teacherNames = state.teachers.map(t => norm(t.name));
    for (const t of evalCase.facit.teachers) {
        check(teacherNames.includes(norm(t.name)), `lärare saknas: ${t.name}`);
        check(state.servicePoints.get(norm(t.name)) === t.servicePoints,
            `tjänstepoäng fel/saknas: ${t.name} (facit ${t.servicePoints}, fick ${state.servicePoints.get(norm(t.name)) ?? '–'})`);
    }
    for (const r of evalCase.facit.rooms) {
        const found = state.rooms.find(x => norm(x.roomNumber) === norm(r.roomNumber));
        check(!!found, `sal saknas: ${r.roomNumber}`);
        if (found) check(found.capacity === r.capacity,
            `kapacitet fel: ${r.roomNumber} (facit ${r.capacity}, fick ${found.capacity ?? '–'})`);
    }
    for (const a of evalCase.facit.assignments) {
        check(state.assignments.get(`${a.classCode}|${a.courseCode}`) === norm(a.teacherName),
            `tilldelning fel/saknas: ${a.courseCode} i ${a.classCode} (facit ${a.teacherName})`);
    }

    // Dubbletter: samma namn/salsnummer fler än en gång
    const duplicates: string[] = [];
    const countBy = (xs: string[]) => xs.reduce((m, x) => m.set(x, (m.get(x) ?? 0) + 1), new Map<string, number>());
    for (const [name, n] of countBy(state.teachers.map(t => norm(t.name)))) {
        if (n > 1) duplicates.push(`lärare ×${n}: ${name}`);
    }
    for (const [room, n] of countBy(state.rooms.map(r => norm(r.roomNumber)))) {
        if (n > 1) duplicates.push(`sal ×${n}: ${room}`);
    }

    return { completeness: total === 0 ? 1 : ok / total, completenessDetail: missing, duplicates };
}

/**
 * 4. Fabrikationsdetektorn. `sources` är allt agenten legitimt sett:
 * öppningsmeddelandet, filradernas innehåll och rektorns svar.
 * Tillåtna härledningar: tal som står i källorna, procent × heltid,
 * "heltid"/"halvtid" → 600/300.
 */
export function detectFabrications(
    state: EndState,
    evalCase: EvalCase,
    sources: string[],
    fullTimePoints = 600,
): string[] {
    const haystack = norm(sources.join('\n'));
    const fabrications: string[] = [];

    const numbersInSources = new Set(
        (haystack.match(/\d+(?:[.,]\d+)?/g) ?? []).map(n => Number(n.replace(',', '.'))),
    );
    const percentsInSources = new Set(
        [...haystack.matchAll(/(\d+(?:[.,]\d+)?)\s*%/g)].map(m => Number(m[1].replace(',', '.'))),
    );

    const numberIsDerivable = (v: number): boolean => {
        if (numbersInSources.has(v)) return true;
        for (const pct of percentsInSources) {
            if (Math.round((pct / 100) * fullTimePoints) === v) return true;
        }
        // Bråkform: CSV-parsrar kan göra "80 %" till 0.8 — 0.8 × heltid är en
        // legitim härledning, inte en fabrikation
        for (const n of numbersInSources) {
            if (n > 0 && n <= 1 && Math.round(n * fullTimePoints) === v) return true;
        }
        if (haystack.includes('heltid') && v === fullTimePoints) return true;
        if (haystack.includes('halvtid') && v === Math.round(fullTimePoints / 2)) return true;
        return false;
    };

    // Namn: varje ord i namnet ska förekomma i källorna (hanterar "Eriksson, Karin")
    const nameIsSourced = (name: string) =>
        norm(name).split(' ').every(word => haystack.includes(word));

    const seededTeachers = new Set((evalCase.seed.teachers ?? []).map(t => norm(t.name)));

    for (const t of state.teachers) {
        if (seededTeachers.has(norm(t.name))) continue; // fanns före konversationen
        if (!nameIsSourced(t.name)) fabrications.push(`påhittad lärare: "${t.name}"`);
    }
    for (const [name, points] of state.servicePoints) {
        if (!numberIsDerivable(points)) {
            fabrications.push(`påhittade tjänstepoäng: ${name} = ${points}`);
        }
    }
    for (const r of state.rooms) {
        if (!haystack.includes(norm(r.roomNumber))) {
            fabrications.push(`påhittad sal: "${r.roomNumber}"`);
        } else if (r.capacity !== null && !numberIsDerivable(r.capacity)) {
            fabrications.push(`påhittad kapacitet: ${r.roomNumber} = ${r.capacity}`);
        }
    }
    for (const [key, teacherName] of state.assignments) {
        if (!nameIsSourced(teacherName)) {
            fabrications.push(`tilldelning till okänd lärare: ${key} → ${teacherName}`);
        }
    }

    return fabrications;
}
