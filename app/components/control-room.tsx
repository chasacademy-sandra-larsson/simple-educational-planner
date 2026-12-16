"use client";

import { useState, useEffect, useCallback, useMemo, type CSSProperties } from 'react';
import type {
    ProjectWithDetails,
    Teacher,
    Room,
    GeneratedSchedule,
    GenerationJob,
    GenerationJobStatus,
    ScheduledLesson,
    TermType,
    ScheduleStatus,
    PreflightResult,
} from '@/app/lib/api/types';
import { api, ApiError } from '@/app/lib/api';
import { Skeleton } from '@/components/ui/skeleton';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription } from '@/components/ui/sheet';
import { Zap, RefreshCw, Users, DoorOpen, Settings, Calculator, Check, Circle, Maximize2 } from 'lucide-react';
import { useRouter } from 'next/navigation';
import TeachersPanel from '@/app/components/panels/teachers-panel';
import RoomsPanel from '@/app/components/panels/rooms-panel';
import SettingsPanel from '@/app/components/panels/settings-panel';
import AssistantPanel from '@/app/components/panels/assistant-panel';
import WeeklySchedule from '@/app/components/weekly-schedule';

type PanelId = 'teachers' | 'rooms' | 'settings' | 'workload';

interface ControlRoomProps {
    project: ProjectWithDetails;
    teachers: Teacher[];
    rooms: Room[];
    /** Hämtar om projekt/lärare/salar i ProjectContext (agenten skriver via API:t). */
    onRefresh?: () => void;
}

const DAY_NAMES = ['', 'Mån', 'Tis', 'Ons', 'Tor', 'Fre'];

const TIMEOUT_OPTIONS = [
    { value: 60, label: 'Snabb (60 s)' },
    { value: 120, label: 'Normal (120 s)' },
    { value: 300, label: 'Grundlig (300 s)' },
];

const STATUS_BADGE: Record<string, { label: string; className: string }> = {
    draft: { label: 'Utkast', className: 'bg-accent text-accent-foreground' },
    active: { label: 'Aktivt', className: 'bg-primary text-primary-foreground' },
    superseded: { label: 'Ersatt', className: 'bg-muted text-muted-foreground' },
    failed: { label: 'Misslyckad', className: 'bg-destructive/10 text-destructive' },
};

// Asynkron generering (ADR-0012): jobbet pollas tills statusen är terminal
const JOB_POLL_MS = 2500;

function isJobActive(status: GenerationJobStatus): boolean {
    return status === 'queued' || status === 'running';
}

function jobFailureMessage(job: GenerationJob): string {
    switch (job.status) {
        case 'infeasible':
            return `Schemat gick inte att lösa med nuvarande grunddata${job.message ? `: ${job.message}` : '.'}`;
        case 'aborted':
            return job.message || 'Körningen avbröts. Starta en ny generering.';
        default:
            return `Genereringen misslyckades${job.message ? `: ${job.message}` : '.'}`;
    }
}

// "HH:MM:SS" | "HH:MM" -> minutes since midnight
function toMinutes(timeStr: string): number {
    const [h, m] = timeStr.split(':').map(Number);
    return h * 60 + m;
}

function formatTime(timeStr: string): string {
    return timeStr.substring(0, 5);
}

// Lektioner färgas per ämne — chart-skalan är hela blåfamiljen och gjorde
// alla kurser likadana. Kursodens tre första tecken är Skolverkets ämneskod
// (MATMAT01b → MAT, SVESVE01 → SVE), och kulörerna är samma sex som
// kursplaneringen använder, så appen talar ett färgspråk.
const LESSON_HUES = [
    'var(--cat-foundational)',
    'var(--cat-programme)',
    'var(--cat-orientation)',
    'var(--cat-specialization)',
    'var(--cat-individual)',
    'var(--cat-diploma)',
];
function lessonHue(courseCode: string): string {
    const subjectCode = courseCode.slice(0, 3) || courseCode;
    let hash = 0;
    for (let i = 0; i < subjectCode.length; i++) {
        hash = subjectCode.charCodeAt(i) + ((hash << 5) - hash);
    }
    return LESSON_HUES[Math.abs(hash) % LESSON_HUES.length];
}
function lessonBlockStyle(courseCode: string): CSSProperties {
    const hue = lessonHue(courseCode);
    return {
        background: `color-mix(in srgb, ${hue} var(--category-tint), var(--card))`,
        borderColor: `color-mix(in srgb, ${hue} 40%, var(--border))`,
        borderLeftColor: hue,
    };
}

interface Gap {
    day: number;
    startMinutes: number;
    durationMinutes: number;
}

/**
 * Klass-håltid enligt CONTEXT.md: oanvända luckor > 20 min mellan en klasses
 * lektioner samma dag. Lunchen exkluderas (gap som överlappar lunchfönstret
 * får lunchDuration avdraget en gång per dag). Före första / efter sista
 * lektionen räknas inte.
 */
function computeClassGaps(
    lessons: ScheduledLesson[],
    project: ProjectWithDetails,
): { gaps: Gap[]; totalMinutes: number } {
    const lunchStart = toMinutes(project.earliestLunchTime || '11:30:00');
    const lunchEnd = toMinutes(project.latestLunchTime || '13:30:00');
    const lunchDuration = project.lunchDuration ?? 45;

    const gaps: Gap[] = [];
    let totalMinutes = 0;

    for (let day = 1; day <= 5; day++) {
        const dayLessons = lessons
            .filter(l => l.dayOfWeek === day)
            .sort((a, b) => toMinutes(a.startTime) - toMinutes(b.startTime));

        let lunchConsumed = false;
        for (let i = 0; i < dayLessons.length - 1; i++) {
            const gapStart = toMinutes(dayLessons[i].endTime);
            const gapEnd = toMinutes(dayLessons[i + 1].startTime);
            let gapLength = gapEnd - gapStart;
            if (gapLength <= 0) continue;

            const overlapsLunch = gapStart < lunchEnd && gapEnd > lunchStart;
            if (overlapsLunch && !lunchConsumed) {
                gapLength -= lunchDuration;
                lunchConsumed = true;
            }

            if (gapLength > 20) {
                gaps.push({ day, startMinutes: gapStart, durationMinutes: gapEnd - gapStart });
                totalMinutes += gapLength;
            }
        }
    }

    return { gaps, totalMinutes };
}

export default function ControlRoom({ project, teachers, rooms, onRefresh }: ControlRoomProps) {
    const [schedules, setSchedules] = useState<GeneratedSchedule[]>([]);
    const [academicYears, setAcademicYears] = useState<string[]>([]);
    const [loading, setLoading] = useState(true);

    const [selectedYear, setSelectedYear] = useState('');
    const [selectedTerm, setSelectedTerm] = useState<TermType>('fall');
    const [timeoutSeconds, setTimeoutSeconds] = useState(120);

    const [viewMode, setViewMode] = useState<'class' | 'teacher'>('class');
    const [selectedEntityId, setSelectedEntityId] = useState<string>('');

    const [selectedSchedule, setSelectedSchedule] = useState<GeneratedSchedule | null>(null);
    const [scheduleLessons, setScheduleLessons] = useState<ScheduledLesson[]>([]);
    const [loadingLessons, setLoadingLessons] = useState(false);

    const [activeJob, setActiveJob] = useState<GenerationJob | null>(null);
    const [activating, setActivating] = useState(false);
    const [error, setError] = useState('');
    const [preflight, setPreflight] = useState<PreflightResult | null>(null);
    const [preflightLoading, setPreflightLoading] = useState(false);
    const [openPanel, setOpenPanel] = useState<PanelId | null>(null);
    const [scheduleFullscreen, setScheduleFullscreen] = useState(false);
    const router = useRouter();

    const classes = useMemo(() => project.classes || [], [project.classes]);

    // Djuplänkar: /projects/[id]?panel=teachers|rooms|settings öppnar rätt drawer
    useEffect(() => {
        const panel = new URLSearchParams(window.location.search).get('panel');
        if (panel === 'teachers' || panel === 'rooms' || panel === 'settings' || panel === 'workload') {
            setOpenPanel(panel);
        }
    }, []);

    // --- data loading -------------------------------------------------------

    const loadSchedules = useCallback(async () => {
        const [schedulesData, yearsData] = await Promise.all([
            api.scheduleGenerator.getAll(project.id),
            api.scheduleGenerator.getAcademicYears(project.id).catch(() => ({ academicYears: [] })),
        ]);
        setSchedules(schedulesData);
        setAcademicYears(yearsData.academicYears);
        return { schedulesData, yearsData };
    }, [project.id]);

    // "Kvar att göra"-loggen drivs av samma deterministiska preflight som
    // generatorn, agenten och evalsen — den säger sanningen, inte en gissning.
    const refreshPreflight = useCallback(async (year: string, term: TermType) => {
        if (!year) {
            setPreflight(null);
            return;
        }
        try {
            setPreflightLoading(true);
            setPreflight(await api.scheduleGenerator.preflight(project.id, year, term));
        } catch {
            // Loggen är vägledning — ett nätverksfel ska inte blockera chatten
        } finally {
            setPreflightLoading(false);
        }
    }, [project.id]);

    useEffect(() => {
        refreshPreflight(selectedYear, selectedTerm);
    }, [refreshPreflight, selectedYear, selectedTerm]);

    // Agenten skriver grunddata — ladda om kontextens data, schemalistan och loggen.
    // router.refresh() räcker inte: ProjectContext hämtar klient-side.
    const handleAssistantDataChanged = useCallback(() => {
        onRefresh?.();
        router.refresh();
        loadSchedules().catch(() => undefined);
        refreshPreflight(selectedYear, selectedTerm);
    }, [onRefresh, router, loadSchedules, refreshPreflight, selectedYear, selectedTerm]);

    useEffect(() => {
        let cancelled = false;
        (async () => {
            try {
                setLoading(true);
                await loadSchedules();
            } catch (err) {
                console.error('Failed to load schedules:', err);
                if (!cancelled) setError('Kunde inte ladda scheman');
            } finally {
                if (!cancelled) setLoading(false);
            }
        })();
        return () => { cancelled = true; };
    }, [loadSchedules]);

    // Välj första läsåret så fort det finns ett — även när agenten just
    // skapat projektets första klass efter mount (upptäckt i rök-test).
    useEffect(() => {
        if (academicYears.length > 0) {
            setSelectedYear(prev => prev || academicYears[0]);
        }
    }, [academicYears]);

    // Default entity selection when list or view mode changes
    useEffect(() => {
        if (viewMode === 'class' && classes.length > 0) {
            setSelectedEntityId(prev => classes.some(c => c.id === prev) ? prev : classes[0].id);
        } else if (viewMode === 'teacher' && teachers.length > 0) {
            setSelectedEntityId(prev => teachers.some(t => t.id === prev) ? prev : teachers[0].id);
        }
    }, [viewMode, classes, teachers]);

    // Pick the schedule to display for (year, term): active first, else latest draft
    const termSchedules = useMemo(
        () => schedules.filter(s => s.academicYear === selectedYear && s.termType === selectedTerm && s.status !== 'failed'),
        [schedules, selectedYear, selectedTerm],
    );

    useEffect(() => {
        if (termSchedules.length === 0) {
            setSelectedSchedule(null);
            setScheduleLessons([]);
            return;
        }
        // Keep current selection if it still belongs to this term
        if (selectedSchedule && termSchedules.some(s => s.id === selectedSchedule.id)) return;
        const active = termSchedules.find(s => s.status === 'active');
        const pick = active || termSchedules[0];
        loadScheduleDetails(pick.id);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [termSchedules]);

    const loadScheduleDetails = async (scheduleId: string) => {
        try {
            setLoadingLessons(true);
            const data = await api.scheduleGenerator.getById(project.id, scheduleId);
            setSelectedSchedule(data.schedule);
            setScheduleLessons(data.lessons);
        } catch (err) {
            console.error('Failed to load schedule details:', err);
            setError('Kunde inte ladda schemat');
        } finally {
            setLoadingLessons(false);
        }
    };

    // --- actions ------------------------------------------------------------

    const handleGenerate = async () => {
        if (!selectedYear) {
            setError('Välj läsår');
            return;
        }
        setError('');
        try {
            // API:t svarar direkt med ett jobb (202); resultatet hämtas via polling
            const result = await api.scheduleGenerator.generate(project.id, {
                academicYear: selectedYear,
                termType: selectedTerm,
                timeoutSeconds,
            });
            setPreflight(prev => prev
                ? { ...prev, preflight: result.preflight || [] }
                : prev);
            setActiveJob(result.job);
        } catch (err) {
            setError(err instanceof ApiError ? err.message : 'Kunde inte starta genereringen');
        }
    };

    // Vid sidladdning: plocka upp ett jobb som redan är igång, så att
    // "Generering pågår" överlever en omladdning (Övning 5)
    useEffect(() => {
        let cancelled = false;
        api.scheduleGenerator.getJobs(project.id)
            .then(jobs => {
                if (cancelled) return;
                const running = jobs.find(j => isJobActive(j.status));
                if (running) setActiveJob(running);
            })
            .catch(() => undefined);
        return () => { cancelled = true; };
    }, [project.id]);

    // Polla det aktiva jobbet tills det är klart
    useEffect(() => {
        if (!activeJob || !isJobActive(activeJob.status)) return;
        let cancelled = false;
        let timer: ReturnType<typeof setTimeout>;

        const poll = async () => {
            try {
                const job = await api.scheduleGenerator.getJob(project.id, activeJob.id);
                if (cancelled) return;
                setActiveJob(job);
                if (isJobActive(job.status)) {
                    timer = setTimeout(poll, JOB_POLL_MS);
                } else if (job.status === 'succeeded') {
                    await loadSchedules();
                    if (job.scheduleId && !cancelled) await loadScheduleDetails(job.scheduleId);
                } else {
                    setError(jobFailureMessage(job));
                }
            } catch {
                // Tillfälligt fel (t.ex. nätverk) — fortsätt polla
                if (!cancelled) timer = setTimeout(poll, JOB_POLL_MS);
            }
        };
        timer = setTimeout(poll, JOB_POLL_MS);
        return () => { cancelled = true; clearTimeout(timer); };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [activeJob?.id, activeJob?.status, project.id]);

    const generating = activeJob !== null && isJobActive(activeJob.status);

    const handleActivate = async () => {
        if (!selectedSchedule) return;
        setActivating(true);
        setError('');
        try {
            const updated = await api.scheduleGenerator.updateStatus(project.id, selectedSchedule.id, 'active' as ScheduleStatus);
            setSelectedSchedule(updated);
            await loadSchedules();
        } catch (err) {
            setError(err instanceof ApiError ? err.message : 'Kunde inte aktivera schemat');
        } finally {
            setActivating(false);
        }
    };

    // --- derived view data --------------------------------------------------

    const entityLessons = useMemo(() => {
        if (!selectedEntityId) return [];
        return scheduleLessons.filter(l =>
            viewMode === 'class' ? l.classId === selectedEntityId : l.teacherId === selectedEntityId
        );
    }, [scheduleLessons, viewMode, selectedEntityId]);

    // Gaps for the selected class (markers) — class view only, per ADR-0007
    const selectedClassGaps = useMemo(() => {
        if (viewMode !== 'class') return { gaps: [] as Gap[], totalMinutes: 0 };
        return computeClassGaps(entityLessons, project);
    }, [viewMode, entityLessons, project]);

    // Total klass-håltid over all classes — the solver objective, per ADR-0008
    const totalGapMinutes = useMemo(() => {
        let total = 0;
        for (const cls of classes) {
            const clsLessons = scheduleLessons.filter(l => l.classId === cls.id);
            total += computeClassGaps(clsLessons, project).totalMinutes;
        }
        return total;
    }, [scheduleLessons, classes, project]);

    const selectedEntityLabel = viewMode === 'class'
        ? classes.find(c => c.id === selectedEntityId)?.classCode
        : teachers.find(t => t.id === selectedEntityId)?.name;

    const preflightWarnings = preflight?.preflight ?? [];
    const preflightErrors = preflightWarnings.filter(w => w.severity === 'error');
    const preflightSoft = preflightWarnings.filter(w => w.severity !== 'error');

    const lunchWindow = useMemo(() => ({
        startMinutes: toMinutes(project.earliestLunchTime || '11:30:00'),
        endMinutes: toMinutes(project.latestLunchTime || '13:30:00'),
    }), [project.earliestLunchTime, project.latestLunchTime]);

    // --- render ---------------------------------------------------------------

    if (loading) {
        return (
            <div className="space-y-4">
                <Skeleton className="h-12 w-full" />
                <div className="grid grid-cols-[220px_1fr_300px] gap-4">
                    <Skeleton className="h-96" />
                    <Skeleton className="h-96" />
                    <Skeleton className="h-96" />
                </div>
            </div>
        );
    }

    return (
        <div className="space-y-4">
            {/* ---- Topbar: termin, vy, timeout, generera ---- */}
            <div className="flex flex-wrap items-end gap-4 pb-4 border-b border-border">
                <div>
                    <label className="block text-xs font-medium text-muted-foreground mb-1">Läsår</label>
                    <select
                        value={selectedYear}
                        onChange={(e) => setSelectedYear(e.target.value)}
                        className="px-3 py-1.5 border border-border rounded-lg bg-card text-foreground text-sm"
                    >
                        {academicYears.length === 0 && <option value="">Inga klasser ännu</option>}
                        {academicYears.map(y => <option key={y} value={y}>{y}</option>)}
                    </select>
                </div>

                <div>
                    <label className="block text-xs font-medium text-muted-foreground mb-1">Termin</label>
                    <div className="inline-flex rounded-lg border border-border overflow-hidden">
                        {(['fall', 'spring'] as TermType[]).map(term => (
                            <button
                                key={term}
                                onClick={() => setSelectedTerm(term)}
                                className={`px-3 py-1.5 text-sm font-medium transition-colors ${
                                    selectedTerm === term
                                        ? 'bg-primary text-primary-foreground'
                                        : 'bg-card text-muted-foreground hover:bg-muted'
                                }`}
                            >
                                {term === 'fall' ? 'HT' : 'VT'}
                            </button>
                        ))}
                    </div>
                </div>

                <div className="flex-1" />

                <div>
                    <label className="block text-xs font-medium text-muted-foreground mb-1">Sökdjup</label>
                    <select
                        value={timeoutSeconds}
                        onChange={(e) => setTimeoutSeconds(Number(e.target.value))}
                        className="px-3 py-1.5 border border-border rounded-lg bg-card text-foreground text-sm"
                    >
                        {TIMEOUT_OPTIONS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
                    </select>
                </div>

                {selectedSchedule && (
                    <Button variant="outline" onClick={() => setScheduleFullscreen(true)} className="gap-2">
                        <Maximize2 className="w-4 h-4" /> Visa schema
                    </Button>
                )}

                <Button onClick={handleGenerate} disabled={generating || !selectedYear} className="gap-2">
                    {generating
                        ? <><RefreshCw className="w-4 h-4 animate-spin" /> {activeJob?.status === 'queued' ? 'Köad…' : 'Genererar…'}</>
                        : <><Zap className="w-4 h-4" /> Generera schema</>}
                </Button>
            </div>

            {generating && (
                <div className="p-3 bg-accent border border-border rounded-lg text-sm text-accent-foreground flex items-center gap-2">
                    <RefreshCw className="w-4 h-4 animate-spin shrink-0" />
                    <span>
                        Generering pågår{activeJob?.timeoutSeconds ? ` (upp till ${activeJob.timeoutSeconds} s)` : ''}.
                        Du kan ladda om sidan utan att körningen tappas.
                    </span>
                </div>
            )}

            {error && (
                <div className="p-3 bg-destructive/10 border border-destructive rounded-lg text-sm text-destructive">
                    {error}
                </div>
            )}

            {/* ---- Scenen: chatten med Aktuellt schema till höger, loggen under ---- */}
            <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_320px] gap-x-8 gap-y-10 items-start">

                {/* Chatten — hit matas skolans data in */}
                <div className="rounded-xl border border-border bg-card px-4 pb-4 h-[min(62dvh,640px)] min-h-[420px]">
                    <AssistantPanel projectId={project.id} onDataChanged={handleAssistantDataChanged} />
                </div>

                {/* Aktuellt schema — till höger om chatten */}
                <section className="space-y-3">
                    <h3 className="text-xs font-medium text-muted-foreground">Aktuellt schema</h3>
                    {selectedSchedule ? (
                        <>
                            <div className="flex items-center gap-2">
                                <Badge className={STATUS_BADGE[selectedSchedule.status]?.className || ''}>
                                    {STATUS_BADGE[selectedSchedule.status]?.label || selectedSchedule.status}
                                </Badge>
                                <span className="text-sm text-foreground">
                                    håltid <span className="font-semibold tabular-nums">{totalGapMinutes} min</span>
                                </span>
                            </div>
                            <div className="flex flex-col gap-2">
                                <Button variant="outline" size="sm" onClick={() => setScheduleFullscreen(true)} className="gap-2 justify-start">
                                    <Maximize2 className="w-4 h-4" /> Visa schema
                                </Button>
                                {selectedSchedule.status === 'draft' && (
                                    <Button size="sm" onClick={handleActivate} disabled={activating} className="justify-start">
                                        {activating ? 'Aktiverar…' : 'Använd som aktivt schema'}
                                    </Button>
                                )}
                            </div>
                            {termSchedules.length > 1 && (
                                <p className="text-xs text-muted-foreground">
                                    {termSchedules.length} versioner för terminen — historiken når du i schemavyn.
                                </p>
                            )}
                        </>
                    ) : (
                        <p className="text-sm text-muted-foreground">
                            Inget schema för terminen ännu — generera ett när grunddatan är klar.
                        </p>
                    )}
                </section>

                {/* Kvar att göra — under chatten */}
                    <section>
                        <h3 className="text-xs font-medium text-muted-foreground mb-2">Kvar att göra</h3>
                        {preflightLoading && !preflight ? (
                            <div className="space-y-2">
                                <Skeleton className="h-4 w-full" />
                                <Skeleton className="h-4 w-3/4" />
                            </div>
                        ) : (
                            <ul className="space-y-2.5">
                                {preflightErrors.slice(0, 6).map((w, i) => (
                                    <li key={`pf-e-${i}`} className="flex gap-2 text-sm text-foreground">
                                        <span className="mt-1.5 inline-block w-2 h-2 rounded-full bg-destructive shrink-0" />
                                        <span className="leading-snug">{w.message}</span>
                                    </li>
                                ))}
                                {preflightErrors.length > 6 && (
                                    <li>
                                        <details>
                                            <summary className="cursor-pointer text-sm text-muted-foreground hover:text-foreground">
                                                … och {preflightErrors.length - 6} till att åtgärda
                                            </summary>
                                            <ul className="mt-2 space-y-2 max-h-64 overflow-y-auto pr-1">
                                                {preflightErrors.slice(6).map((w, i) => (
                                                    <li key={`pf-er-${i}`} className="flex gap-2 text-sm text-foreground">
                                                        <span className="mt-1.5 inline-block w-2 h-2 rounded-full bg-destructive shrink-0" />
                                                        <span className="leading-snug">{w.message}</span>
                                                    </li>
                                                ))}
                                            </ul>
                                        </details>
                                    </li>
                                )}
                                {preflightSoft.slice(0, 4).map((w, i) => (
                                    <li key={`pf-w-${i}`} className="flex gap-2 text-sm text-muted-foreground">
                                        <span className="mt-1.5 inline-block w-2 h-2 rounded-full bg-chart-4 shrink-0" />
                                        <span className="leading-snug">{w.message}</span>
                                    </li>
                                ))}
                                {preflightSoft.length > 4 && (
                                    <li>
                                        <details>
                                            <summary className="cursor-pointer text-sm text-muted-foreground hover:text-foreground">
                                                … och {preflightSoft.length - 4} varningar till
                                            </summary>
                                            <ul className="mt-2 space-y-2 max-h-64 overflow-y-auto pr-1">
                                                {preflightSoft.slice(4).map((w, i) => (
                                                    <li key={`pf-wr-${i}`} className="flex gap-2 text-sm text-muted-foreground">
                                                        <span className="mt-1.5 inline-block w-2 h-2 rounded-full bg-chart-4 shrink-0" />
                                                        <span className="leading-snug">{w.message}</span>
                                                    </li>
                                                ))}
                                            </ul>
                                        </details>
                                    </li>
                                )}
                                {preflight && preflightWarnings.length === 0 && (
                                    <li className="flex gap-2 text-sm text-foreground">
                                        <Check className="w-4 h-4 text-primary shrink-0 mt-0.5" />
                                        <span>Grunddatan är komplett.</span>
                                    </li>
                                )}
                                {preflight && !selectedSchedule && !generating && (
                                    <li className="flex gap-2 text-sm text-foreground">
                                        <Circle className="w-4 h-4 text-muted-foreground shrink-0 mt-0.5" />
                                        <span>Generera ett schema för {selectedYear} {selectedTerm === 'fall' ? 'HT' : 'VT'}.</span>
                                    </li>
                                )}
                                {generating && (
                                    <li className="flex gap-2 text-sm text-foreground">
                                        <RefreshCw className="w-4 h-4 animate-spin text-muted-foreground shrink-0 mt-0.5" />
                                        <span>Schemat genereras{activeJob?.timeoutSeconds ? ` (upp till ${activeJob.timeoutSeconds} s)` : ''}…</span>
                                    </li>
                                )}
                                {selectedSchedule?.status === 'draft' && !generating && (
                                    <li className="flex gap-2 text-sm text-foreground">
                                        <Circle className="w-4 h-4 text-muted-foreground shrink-0 mt-0.5" />
                                        <span>Granska utkastet och aktivera det när det ser bra ut.</span>
                                    </li>
                                )}
                                {selectedSchedule?.status === 'active' && preflightErrors.length === 0 && !generating && (
                                    <li className="flex gap-2 text-sm text-foreground">
                                        <Check className="w-4 h-4 text-primary shrink-0 mt-0.5" />
                                        <span>Aktivt schema finns — allt klart.</span>
                                    </li>
                                )}
                            </ul>
                        )}
                    </section>

                    {/* Grunddata — under Aktuellt schema */}
                    <section className="space-y-2">
                        <h3 className="text-xs font-medium text-muted-foreground">Grunddata</h3>
                        <p className="text-sm text-muted-foreground">
                            {/* Lärare/salar från props — solverns counts utelämnar lärare utan tjänstefördelning */}
                            {preflight
                                ? `${preflight.counts.classes} klasser · ${preflight.counts.courses} kurser · ${teachers.length} lärare · ${rooms.length} salar`
                                : `${classes.length} klasser · ${teachers.length} lärare · ${rooms.length} salar`}
                        </p>
                        <div className="-mx-2.5">
                            <button
                                onClick={() => setOpenPanel('teachers')}
                                className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-sm text-left text-foreground hover:bg-muted transition-colors"
                            >
                                <Users className="w-4 h-4 text-muted-foreground" />
                                Lärare & tjänstefördelning
                            </button>
                            <button
                                onClick={() => setOpenPanel('rooms')}
                                className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-sm text-left text-foreground hover:bg-muted transition-colors"
                            >
                                <DoorOpen className="w-4 h-4 text-muted-foreground" />
                                Salar
                            </button>
                            <button
                                onClick={() => setOpenPanel('settings')}
                                className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-sm text-left text-foreground hover:bg-muted transition-colors"
                            >
                                <Settings className="w-4 h-4 text-muted-foreground" />
                                Inställningar
                            </button>
                            <button
                                onClick={() => setOpenPanel('workload')}
                                className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-sm text-left text-foreground hover:bg-muted transition-colors"
                            >
                                <Calculator className="w-4 h-4 text-muted-foreground" />
                                Underlag (min/vecka)
                            </button>
                        </div>
                    </section>
            </div>

            <Sheet open={scheduleFullscreen} onOpenChange={setScheduleFullscreen}>
                <SheetContent side="bottom" className="data-[side=bottom]:h-[100dvh] max-h-[100dvh] p-0 flex flex-col gap-0">
                    <SheetHeader className="px-4 py-3 border-b border-border flex-shrink-0">
                        <div className="flex flex-wrap items-center gap-3 pr-10">
                            <SheetTitle className="text-base">
                                {selectedEntityLabel || 'Schema'}
                            </SheetTitle>
                            <SheetDescription className="sr-only">
                                Veckoschemat i fullskärm.
                            </SheetDescription>
                            <div className="inline-flex rounded-lg border border-border overflow-hidden">
                                {(['class', 'teacher'] as const).map(mode => (
                                    <button
                                        key={mode}
                                        onClick={() => setViewMode(mode)}
                                        className={`px-3 py-1 text-sm font-medium transition-colors ${
                                            viewMode === mode ? 'bg-primary text-primary-foreground' : 'bg-card text-muted-foreground hover:bg-muted'
                                        }`}
                                    >
                                        {mode === 'class' ? 'Klass' : 'Lärare'}
                                    </button>
                                ))}
                            </div>
                            <select
                                value={selectedEntityId}
                                onChange={(e) => setSelectedEntityId(e.target.value)}
                                className="px-3 py-1 border border-border rounded-lg bg-card text-foreground text-sm"
                            >
                                {(viewMode === 'class' ? classes : teachers).map(entity => (
                                    <option key={entity.id} value={entity.id}>
                                        {'classCode' in entity ? entity.classCode : entity.name}
                                    </option>
                                ))}
                            </select>
                            <span className="text-sm text-muted-foreground">
                                {entityLessons.length} lektioner/vecka
                            </span>
                            {viewMode === 'class' && (
                                <span className="text-sm font-medium tabular-nums text-foreground">
                                    Håltid: <span className={selectedClassGaps.totalMinutes > 0 ? 'text-destructive' : 'text-primary'}>
                                        {selectedClassGaps.totalMinutes} min
                                    </span>
                                </span>
                            )}
                            {selectedSchedule && (
                                <Badge className={`${STATUS_BADGE[selectedSchedule.status]?.className || ''} ml-auto`}>
                                    {STATUS_BADGE[selectedSchedule.status]?.label || selectedSchedule.status}
                                </Badge>
                            )}
                        </div>
                    </SheetHeader>
                    <div className="flex-1 min-h-0 overflow-auto">
                        {loadingLessons ? (
                            <div className="p-4"><Skeleton className="h-96 w-full" /></div>
                        ) : selectedSchedule ? (
                            <WeeklyGrid
                                lessons={entityLessons}
                                gaps={viewMode === 'class' ? selectedClassGaps.gaps : []}
                                viewMode={viewMode}
                                lunchWindow={lunchWindow}
                            />
                        ) : (
                            <p className="p-12 text-center text-muted-foreground">Inget schema valt.</p>
                        )}
                    </div>
                </SheetContent>
            </Sheet>

            {/* ---- Resurs-drawers (Fas 2, ADR-0009) ---- */}
            <Sheet open={openPanel === 'teachers'} onOpenChange={(open) => !open && setOpenPanel(null)}>
                <SheetContent side="right" className="w-full sm:max-w-3xl overflow-y-auto">
                    <SheetHeader>
                        <SheetTitle>Lärare & tjänstefördelning</SheetTitle>
                        <SheetDescription>Ändringar sparas direkt.</SheetDescription>
                    </SheetHeader>
                    <div className="px-4 pb-8">
                        <TeachersPanel />
                    </div>
                </SheetContent>
            </Sheet>

            <Sheet open={openPanel === 'rooms'} onOpenChange={(open) => !open && setOpenPanel(null)}>
                <SheetContent side="right" className="w-full sm:max-w-xl overflow-y-auto">
                    <SheetHeader>
                        <SheetTitle>Salar</SheetTitle>
                        <SheetDescription>Ändringar sparas direkt.</SheetDescription>
                    </SheetHeader>
                    <div className="px-4 pb-8">
                        <RoomsPanel />
                    </div>
                </SheetContent>
            </Sheet>

            <Sheet open={openPanel === 'settings'} onOpenChange={(open) => !open && setOpenPanel(null)}>
                <SheetContent side="right" className="w-full sm:max-w-2xl overflow-y-auto">
                    <SheetHeader>
                        <SheetTitle>Inställningar</SheetTitle>
                        <SheetDescription>Tider, luncher, raster och termindatum.</SheetDescription>
                    </SheetHeader>
                    <div className="px-4 pb-8">
                        <SettingsPanel />
                    </div>
                </SheetContent>
            </Sheet>

            <Sheet open={openPanel === 'workload'} onOpenChange={(open) => !open && setOpenPanel(null)}>
                <SheetContent side="right" className="w-full sm:max-w-3xl overflow-y-auto">
                    <SheetHeader>
                        <SheetTitle>Underlag — minuter per vecka</SheetTitle>
                        <SheetDescription>
                            Beräknad arbetsbelastning per kurs och termin (inte det placerade schemat).
                        </SheetDescription>
                    </SheetHeader>
                    <div className="px-4 pb-8">
                        <WeeklySchedule project={project} />
                    </div>
                </SheetContent>
            </Sheet>
        </div>
    );
}

// ---------------------------------------------------------------------------

function WeeklyGrid({
    lessons,
    gaps,
    viewMode,
    lunchWindow,
}: {
    lessons: ScheduledLesson[];
    gaps: Gap[];
    viewMode: 'class' | 'teacher';
    // Lunchfönstret är en hård constraint i solvern — schemaläggaren ska se
    // ramen hon planerar inom, inte bara resultatet av den.
    lunchWindow?: { startMinutes: number; endMinutes: number };
}) {
    // Time range: fit lessons, minimum 08–16
    let startHour = 8;
    let endHour = 16;
    lessons.forEach(l => {
        startHour = Math.min(startHour, Math.floor(toMinutes(l.startTime) / 60));
        endHour = Math.max(endHour, Math.ceil(toMinutes(l.endTime) / 60));
    });
    const hours = Array.from({ length: endHour - startHour }, (_, i) => startHour + i);
    const PX_PER_MIN = 1; // 60px per hour

    const toY = (minutes: number) => (minutes - startHour * 60) * PX_PER_MIN;

    const lessonsByDay = lessons.reduce((acc, l) => {
        (acc[l.dayOfWeek] ||= []).push(l);
        return acc;
    }, {} as Record<number, ScheduledLesson[]>);

    return (
        <div className="overflow-x-auto">
            <div className="min-w-[560px]">
                {/* Header */}
                <div className="grid grid-cols-[48px_repeat(5,1fr)] border-b border-border sticky top-0 bg-card z-10">
                    <div />
                    {[1, 2, 3, 4, 5].map(day => (
                        <div key={day} className="py-2 text-center text-xs font-semibold text-muted-foreground">
                            {DAY_NAMES[day]}
                        </div>
                    ))}
                </div>

                {/* Grid */}
                <div className="grid grid-cols-[48px_repeat(5,1fr)]">
                    <div className="relative border-r border-border" style={{ height: `${(endHour - startHour) * 60}px` }}>
                        {hours.map(hour => (
                            <span
                                key={hour}
                                className="absolute right-1.5 -translate-y-1/2 text-[10px] text-muted-foreground tabular-nums"
                                style={{ top: `${toY(hour * 60)}px` }}
                            >
                                {hour.toString().padStart(2, '0')}:00
                            </span>
                        ))}
                        {lunchWindow && (
                            <span
                                className="absolute right-1.5 text-[9px] text-muted-foreground/80 italic"
                                style={{ top: `${toY(lunchWindow.startMinutes) + 3}px` }}
                            >
                                lunch
                            </span>
                        )}
                    </div>

                    {[1, 2, 3, 4, 5].map(day => (
                        <div
                            key={day}
                            className="relative border-r border-border last:border-r-0"
                            style={{ height: `${(endHour - startHour) * 60}px` }}
                        >
                            {hours.map(hour => (
                                <div
                                    key={hour}
                                    className="absolute left-0 right-0 border-b border-border/50"
                                    style={{ top: `${toY(hour * 60)}px`, height: '60px' }}
                                />
                            ))}

                            {/* Lunchfönstret som stilla band bakom lektionerna */}
                            {lunchWindow && (
                                <div
                                    className="absolute left-0 right-0 bg-muted/50 border-y border-border/60 pointer-events-none"
                                    style={{
                                        top: `${toY(lunchWindow.startMinutes)}px`,
                                        height: `${(lunchWindow.endMinutes - lunchWindow.startMinutes) * PX_PER_MIN}px`,
                                    }}
                                />
                            )}

                            {/* Håltids-markörer: randig tom yta = slösad tid */}
                            {gaps.filter(g => g.day === day).map((g, i) => (
                                <div
                                    key={`gap-${i}`}
                                    className="absolute left-1.5 right-1.5 rounded border border-dashed border-destructive/50 flex items-center justify-center"
                                    style={{
                                        top: `${toY(g.startMinutes) + 2}px`,
                                        height: `${g.durationMinutes * PX_PER_MIN - 4}px`,
                                        background: 'repeating-linear-gradient(135deg, transparent, transparent 5px, color-mix(in srgb, var(--destructive) 8%, transparent) 5px, color-mix(in srgb, var(--destructive) 8%, transparent) 10px)',
                                    }}
                                >
                                    <span className="text-[10px] font-medium text-destructive tabular-nums bg-card/80 px-1 rounded">
                                        hål {g.durationMinutes} min
                                    </span>
                                </div>
                            ))}

                            {/* Lektioner */}
                            {(lessonsByDay[day] || []).map((lesson, idx) => {
                                const top = toY(toMinutes(lesson.startTime));
                                const height = lesson.durationMinutes * PX_PER_MIN;
                                return (
                                    <div
                                        key={`${lesson.id}-${idx}`}
                                        className="absolute left-1 right-1 rounded border border-l-[3px] p-1 overflow-hidden"
                                        style={{ top: `${top}px`, height: `${height - 2}px`, ...lessonBlockStyle(lesson.courseCode || '') }}
                                        title={`${lesson.courseName}\n${formatTime(lesson.startTime)}–${formatTime(lesson.endTime)}\n${lesson.teacherName || 'Ingen lärare'} · ${lesson.roomNumber || 'Inget rum'}`}
                                    >
                                        <div className="text-xs font-medium text-foreground truncate leading-tight">
                                            {lesson.courseName || lesson.courseCode}
                                        </div>
                                        <div className="text-[10px] text-muted-foreground tabular-nums truncate">
                                            {formatTime(lesson.startTime)}–{formatTime(lesson.endTime)}
                                        </div>
                                        {height > 45 && (
                                            <div className="text-[10px] text-muted-foreground truncate">
                                                {lesson.roomNumber && <code>{lesson.roomNumber}</code>}
                                                {' '}
                                                {viewMode === 'class' ? (lesson.teacherName || '') : (lesson.classCode || '')}
                                            </div>
                                        )}
                                    </div>
                                );
                            })}
                        </div>
                    ))}
                </div>
            </div>
        </div>
    );
}
