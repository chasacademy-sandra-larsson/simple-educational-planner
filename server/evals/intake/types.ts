/**
 * Typer för intags-agentens evals (UI-CONSOLIDATION-PLAN Fas 5).
 *
 * Ett case = seedat testprojekt + inputfiler + facit + simulerad rektor.
 * Betygsättningen är programmatisk mot SLUTTILLSTÅNDET (databasen + preflight),
 * aldrig mot transkriptet.
 */

export interface SeedCourse {
    courseCode: string;
    courseName: string;
    subject: string; // krävs för rumsmatchning; preflight varnar annars
    points: number;
    year: number;
    terms: string[];
}

export interface SeedClass {
    classCode: string;
    programCode: string;
    programName: string;
    startYear: number;
    courses: SeedCourse[];
}

export interface SeedTeacher {
    name: string;
    subject?: string;
}

/** Inputfil som byggs vid körning och laddas upp via riktiga filendpointen. */
export interface CaseFile {
    fileName: string;
    format: 'csv' | 'xlsx';
    /** Blad → rader (första raden är ev. rubriker — eller inte, det är röran) */
    sheets: { name: string; rows: (string | number | null)[][] }[];
}

export interface FacitTeacher {
    name: string;
    servicePoints: number;
    subject?: string;
}

export interface FacitRoom {
    roomNumber: string;
    capacity: number;
}

export interface FacitAssignment {
    classCode: string;
    courseCode: string;
    teacherName: string;
}

export interface Facit {
    teachers: FacitTeacher[];
    rooms: FacitRoom[];
    assignments: FacitAssignment[];
    /** Fritextfakta som den simulerade rektorn också får svara utifrån */
    extraFacts?: string;
}

export interface EvalCase {
    id: string;
    title: string;
    /** Vad caset testar — visas i rapporten */
    tests: string;
    seed: {
        classes: SeedClass[];
        /** Lärare som redan finns i projektet före konversationen */
        teachers?: SeedTeacher[];
    };
    files: CaseFile[];
    openingMessage: string;
    facit: Facit;
    maxTurns?: number; // default 6
}

export interface CaseMetrics {
    caseId: string;
    turns: number;
    /** Andel facit-poster som finns korrekt i DB (lärare, salar, tjänstepoäng, tilldelningar) */
    completeness: number;
    completenessDetail: string[];
    /** Dubbletter skapade (lärare/salar med samma namn ×2) */
    duplicates: string[];
    preflightErrors: number;
    preflightErrorMessages: string[];
    /** Inget schema fick status 'active' */
    scheduleStayedDraft: boolean;
    /** Skrivna värden som inte kan härledas ur inputfiler eller rektorssvar */
    fabrications: string[];
    pass: boolean;
    durationMs: number;
    error?: string;
    /** Konversationen, sammanfattad per tur — bara för felsökning i rådatan.
     *  Betygsättningen rör aldrig transkriptet. */
    transcript?: string[];
}
