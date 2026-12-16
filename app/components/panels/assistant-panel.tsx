"use client";

import { useEffect, useRef, useState } from 'react';
import { useChat } from '@ai-sdk/react';
import { DefaultChatTransport } from 'ai';
import type { UIMessage } from 'ai';
import { Button } from '@/components/ui/button';
import { Loader2, Paperclip, RotateCcw, Send, Wrench, X } from 'lucide-react';

const API_BASE_URL = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3001';

// Svenska etiketter för verktygshändelser i chatten
const TOOL_LABELS: Record<string, string> = {
    list_teachers: 'Läste lärarlistan',
    list_rooms: 'Läste salslistan',
    list_classes_with_courses: 'Läste klasser och kurser',
    list_programs: 'Läste Skolverkets program',
    get_project_settings: 'Läste projektinställningar',
    add_class: 'La till klass',
    initialize_curricula: 'Initierade kursplaner',
    set_term_dates: 'Satte termindatum',
    add_teacher: 'La till lärare',
    set_service_points: 'Satte tjänstepoäng',
    assign_course_teacher: 'Tilldelade lärare till kurs',
    add_room: 'La till sal',
    update_project_settings: 'Uppdaterade inställningar',
    run_preflight: 'Körde preflight',
    generate_schedule: 'Genererade schema',
};

interface ParsedSheet {
    name: string;
    rowCount: number;
    truncated: boolean;
    rows: unknown[][];
}

interface ParsedFile {
    fileName: string;
    sheets?: ParsedSheet[];
    error?: string;
}

interface AssistantPanelProps {
    projectId: string;
    /** Anropas när agenten är klar med en tur som kan ha skrivit data. */
    onDataChanged?: () => void;
}

function authHeaders(): Record<string, string> {
    const token = typeof window !== 'undefined' ? localStorage.getItem('auth_token') : null;
    return token ? { Authorization: `Bearer ${token}` } : {};
}

/** Verktygsanrop renderas som händelserader, inte JSON (ADR-0010). */
function ToolEventRow({ part }: { part: { type: string; state?: string; output?: unknown; errorText?: string } }) {
    const toolName = part.type.replace(/^tool-/, '');
    const label = TOOL_LABELS[toolName] || toolName;
    const output = part.output as Record<string, unknown> | undefined;
    const failed = part.state === 'output-error' || (output && typeof output === 'object' && 'error' in output);

    let detail = '';
    if (part.state === 'output-available' && output && typeof output === 'object') {
        if ('error' in output) {
            detail = String(output.error);
        } else if (toolName === 'run_preflight') {
            const errors = Array.isArray(output.errors) ? output.errors.length : 0;
            const warnings = Array.isArray(output.warnings) ? output.warnings.length : 0;
            detail = errors === 0
                ? `klart att generera (${warnings} varningar)`
                : `${errors} fel, ${warnings} varningar kvar`;
        } else if (toolName === 'generate_schedule') {
            detail = output.success
                ? `"${output.scheduleName}" sparat som utkast (${output.lessonCount} lektioner)`
                : `misslyckades: ${output.message ?? output.status}`;
        } else if ('name' in output) {
            detail = String(output.name);
        } else if ('teacher' in output) {
            detail = String(output.teacher);
        } else if ('roomNumber' in output) {
            detail = String(output.roomNumber);
        } else if (Array.isArray(output)) {
            detail = `${output.length} st`;
        }
    } else if (part.state === 'output-error') {
        detail = part.errorText || 'fel';
    }

    return (
        <div className="flex items-center gap-2 text-xs text-muted-foreground py-0.5">
            {part.state === 'output-available' || part.state === 'output-error' ? (
                <Wrench className={`w-3 h-3 flex-shrink-0 ${failed ? 'text-destructive' : ''}`} />
            ) : (
                <Loader2 className="w-3 h-3 flex-shrink-0 animate-spin" />
            )}
            <span className={failed ? 'text-destructive' : ''}>
                {label}
                {detail && <span className="text-muted-foreground/70"> — {detail}</span>}
            </span>
        </div>
    );
}

function MessageBubble({ message }: { message: UIMessage }) {
    const isUser = message.role === 'user';
    return (
        <div className={`flex ${isUser ? 'justify-end' : 'justify-start'}`}>
            <div className={`max-w-[85%] rounded-xl px-3 py-2 ${
                isUser ? 'bg-primary text-primary-foreground' : 'bg-muted text-foreground'
            }`}>
                {message.parts.map((part, i) => {
                    if (part.type === 'text') {
                        // Uppladdade filrader skickas med i meddelandet men ska inte visas som text
                        const visible = isUser ? part.text.split('\n\n[Filinnehåll')[0] : part.text;
                        return visible ? (
                            <p key={i} className="text-sm whitespace-pre-wrap leading-relaxed">{visible}</p>
                        ) : null;
                    }
                    if (part.type.startsWith('tool-') || part.type === 'dynamic-tool') {
                        return <ToolEventRow key={i} part={part as never} />;
                    }
                    return null;
                })}
            </div>
        </div>
    );
}

export default function AssistantPanel({ projectId, onDataChanged }: AssistantPanelProps) {
    // Persistens: historiken hämtas innan chatten monteras — useChat tar
    // startmeddelanden bara vid init, så komponenten kan inte byta i efterhand.
    const [initialMessages, setInitialMessages] = useState<UIMessage[] | null>(null);

    useEffect(() => {
        let cancelled = false;
        fetch(`${API_BASE_URL}/api/projects/${projectId}/assistant/messages`, { headers: authHeaders() })
            .then(r => (r.ok ? r.json() : { messages: [] }))
            .then(d => { if (!cancelled) setInitialMessages(d.messages ?? []); })
            .catch(() => { if (!cancelled) setInitialMessages([]); });
        return () => { cancelled = true; };
    }, [projectId]);

    if (initialMessages === null) {
        return (
            <div className="flex h-full items-center justify-center gap-2 text-sm text-muted-foreground">
                <Loader2 className="w-4 h-4 animate-spin" /> Hämtar konversationen…
            </div>
        );
    }
    return (
        <AssistantChat
            key={projectId}
            projectId={projectId}
            initialMessages={initialMessages}
            onDataChanged={onDataChanged}
        />
    );
}

function AssistantChat({ projectId, initialMessages, onDataChanged }: AssistantPanelProps & { initialMessages: UIMessage[] }) {
    const [input, setInput] = useState('');
    const [pendingFiles, setPendingFiles] = useState<ParsedFile[]>([]);
    const [uploading, setUploading] = useState(false);
    const [uploadError, setUploadError] = useState('');
    const fileInputRef = useRef<HTMLInputElement>(null);
    const scrollRef = useRef<HTMLDivElement>(null);

    const { messages, sendMessage, setMessages, status, error } = useChat({
        id: projectId,
        messages: initialMessages,
        transport: new DefaultChatTransport({
            api: `${API_BASE_URL}/api/projects/${projectId}/assistant`,
            headers: () => authHeaders(),
        }),
        onFinish: () => {
            onDataChanged?.();
            requestAnimationFrame(() => {
                scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: 'smooth' });
            });
        },
    });

    const busy = status === 'submitted' || status === 'streaming';

    const handleFiles = async (files: FileList | null) => {
        if (!files || files.length === 0) return;
        setUploading(true);
        setUploadError('');
        try {
            const formData = new FormData();
            Array.from(files).forEach(f => formData.append('files', f));
            const res = await fetch(`${API_BASE_URL}/api/projects/${projectId}/assistant/files`, {
                method: 'POST',
                headers: authHeaders(),
                body: formData,
            });
            if (!res.ok) {
                const body = await res.json().catch(() => ({}));
                throw new Error(body.error || `Uppladdningen misslyckades (${res.status})`);
            }
            const data = await res.json() as { files: ParsedFile[] };
            setPendingFiles(prev => [...prev, ...data.files]);
        } catch (err) {
            setUploadError(err instanceof Error ? err.message : 'Uppladdningen misslyckades');
        } finally {
            setUploading(false);
            if (fileInputRef.current) fileInputRef.current.value = '';
        }
    };

    const handleSend = (e: React.FormEvent) => {
        e.preventDefault();
        const text = input.trim();
        if ((!text && pendingFiles.length === 0) || busy) return;

        let message = text || 'Här är filer att läsa in.';
        if (pendingFiles.length > 0) {
            const fileBlocks = pendingFiles.map(f => {
                if (f.error) return `${f.fileName}: ${f.error}`;
                const sheets = (f.sheets || []).map(s =>
                    `Blad "${s.name}" (${s.rowCount} rader${s.truncated ? ', trunkerad' : ''}):\n${JSON.stringify(s.rows)}`
                ).join('\n');
                return `Fil: ${f.fileName}\n${sheets}`;
            }).join('\n\n');
            message += `\n\n[Filinnehåll — tabellrader extraherade server-side]\n${fileBlocks}`;
        }

        sendMessage({ text: message });
        setInput('');
        setPendingFiles([]);
    };

    const handleClearChat = async () => {
        if (!window.confirm('Börja om konversationen? Inmatad grunddata och proveniensloggen påverkas inte.')) return;
        try {
            await fetch(`${API_BASE_URL}/api/projects/${projectId}/assistant/messages`, {
                method: 'DELETE',
                headers: authHeaders(),
            });
            setMessages([]);
        } catch {
            // behåll chatten om rensningen misslyckas
        }
    };

    return (
        <div className="flex flex-col h-full min-h-0">
            {messages.length > 0 && (
                <div className="flex justify-end pt-2">
                    <button
                        type="button"
                        onClick={handleClearChat}
                        disabled={busy}
                        className="inline-flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground transition-colors"
                    >
                        <RotateCcw className="w-3 h-3" /> Börja om
                    </button>
                </div>
            )}
            <div ref={scrollRef} className="flex-1 overflow-y-auto space-y-3 py-3 min-h-0">
                {messages.length === 0 && (
                    <div className="text-sm text-muted-foreground space-y-2 rounded-xl border border-border bg-card p-4">
                        <p className="font-medium text-foreground">Mata in din skolas data genom att prata.</p>
                        <p>Ladda upp en personallista (CSV/XLSX) eller skriv i fritext. Jag läser in datan,
                            kör preflight och frågar bara om det jag inte kan veta själv — som vem som undervisar vilken kurs.</p>
                        <p className="text-xs">Allt jag skriver går att redigera i kontrollrummet, och ett schema
                            aktiveras aldrig utan att du trycker &quot;Använd&quot;.</p>
                    </div>
                )}
                {messages.map(m => <MessageBubble key={m.id} message={m} />)}
                {busy && status === 'submitted' && (
                    <div className="flex items-center gap-2 text-xs text-muted-foreground">
                        <Loader2 className="w-3 h-3 animate-spin" /> Tänker…
                    </div>
                )}
                {error && (
                    <p className="text-xs text-destructive">Något gick fel: {error.message}</p>
                )}
            </div>

            {pendingFiles.length > 0 && (
                <div className="flex flex-wrap gap-1.5 pb-2">
                    {pendingFiles.map((f, i) => (
                        <span key={i} className={`inline-flex items-center gap-1 text-xs rounded-full px-2 py-0.5 border ${
                            f.error ? 'border-destructive text-destructive' : 'border-border bg-muted text-foreground'
                        }`}>
                            <Paperclip className="w-3 h-3" />
                            {f.fileName}
                            <button type="button" onClick={() => setPendingFiles(prev => prev.filter((_, j) => j !== i))}>
                                <X className="w-3 h-3" />
                            </button>
                        </span>
                    ))}
                </div>
            )}
            {uploadError && <p className="text-xs text-destructive pb-2">{uploadError}</p>}

            <form onSubmit={handleSend} className="flex items-end gap-2 border-t border-border pt-3">
                <input
                    ref={fileInputRef}
                    type="file"
                    accept=".csv,.xlsx,.xls"
                    multiple
                    className="hidden"
                    onChange={e => handleFiles(e.target.files)}
                />
                <Button
                    type="button"
                    variant="outline"
                    size="icon"
                    disabled={uploading || busy}
                    onClick={() => fileInputRef.current?.click()}
                    title="Ladda upp personallista (CSV/XLSX)"
                >
                    {uploading ? <Loader2 className="w-4 h-4 animate-spin" /> : <Paperclip className="w-4 h-4" />}
                </Button>
                <textarea
                    value={input}
                    onChange={e => setInput(e.target.value)}
                    onKeyDown={e => {
                        if (e.key === 'Enter' && !e.shiftKey) {
                            e.preventDefault();
                            handleSend(e);
                        }
                    }}
                    rows={2}
                    placeholder="Beskriv din skola, eller ladda upp en fil…"
                    className="flex-1 resize-none rounded-lg border border-border bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring"
                />
                <Button type="submit" size="icon" disabled={busy || (!input.trim() && pendingFiles.length === 0)}>
                    <Send className="w-4 h-4" />
                </Button>
            </form>
        </div>
    );
}
