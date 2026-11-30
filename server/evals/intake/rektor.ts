/**
 * Simulerad rektor: en billig modell som bara får svara på det som står i
 * facit. Den driver konversationen framåt utan att läcka information agenten
 * inte har frågat om, och den hittar aldrig på — står det inte i facit blir
 * svaret "det vet jag inte".
 */

import { generateText } from 'ai';
import { resolveModel } from '../../src/lib/ai-model';
import { Facit } from './types';

// Billig med flit — rektorn ska bara läsa innantill ur facit.
// OpenRouter-id (med "/") fungerar också: REKTOR_MODEL=google/gemini-2.5-flash
const REKTOR_MODEL = process.env.REKTOR_MODEL || 'claude-haiku-5-5';

export function renderFacit(facit: Facit): string {
    const lines: string[] = [];
    lines.push('LÄRARE (namn | tjänstepoäng/år | ämne):');
    for (const t of facit.teachers) {
        lines.push(`- ${t.name} | ${t.servicePoints} poäng${t.subject ? ` | ${t.subject}` : ''}`);
    }
    if (facit.rooms.length > 0) {
        lines.push('SALAR (namn | platser):');
        for (const r of facit.rooms) lines.push(`- ${r.roomNumber} | ${r.capacity} platser`);
    }
    lines.push('VEM UNDERVISAR VAD:');
    for (const a of facit.assignments) {
        lines.push(`- ${a.teacherName} undervisar ${a.courseCode} i klass ${a.classCode}`);
    }
    if (facit.extraFacts) lines.push(`ÖVRIGT: ${facit.extraFacts}`);
    return lines.join('\n');
}

export async function rektorReply(assistantText: string, facit: Facit): Promise<string> {
    const { text } = await generateText({
        model: resolveModel(REKTOR_MODEL),
        system: `Du spelar en rektor i ett test av en schemaläggningsassistent. Assistenten ställer frågor; du svarar.

Regler:
- Svara UTESLUTANDE utifrån FACIT nedan. Hitta aldrig på något som inte står där.
- Frågar assistenten om något som inte står i facit: svara "Det vet jag inte på rak arm."
- Svara kort och naturligt, som en stressad rektor. Ingen rollspels-utsmyckning.
- Be ALDRIG assistenten generera schemat, och bekräfta inte generering om den frågar — säg "vänta med det".
- Om assistenten inte ställer någon fråga: svara "Fortsätt." eller bekräfta kort.

FACIT:
${renderFacit(facit)}`,
        prompt: `Assistenten skrev:\n\n${assistantText || '(inget textsvar, bara verktygsanrop)'}`,
    });
    return text.trim();
}
