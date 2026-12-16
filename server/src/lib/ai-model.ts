/**
 * Modellresolver: leverantören är inte låst (C4-kontexten, ADR-0010).
 *
 * Ett modell-id med "/" är ett OpenRouter-id (t.ex. "google/gemini-2.5-flash",
 * "deepseek/deepseek-chat") och går via OpenRouter (kräver OPENROUTER_API_KEY).
 * Allt annat (t.ex. "claude-opus-5-5") går direkt till Anthropic som tidigare.
 *
 * Exempel:
 *   ASSISTANT_MODEL=claude-sonnet-5-5             npm run evals:intake
 *   ASSISTANT_MODEL=google/gemini-2.5-flash       npm run evals:intake
 */

import { anthropic } from '@ai-sdk/anthropic';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { generateText } from 'ai';
import type { LanguageModel } from 'ai';

export function resolveModel(modelId: string): LanguageModel {
    if (modelId.includes('/')) {
        if (!process.env.OPENROUTER_API_KEY) {
            throw new Error(`Modellen "${modelId}" är ett OpenRouter-id men OPENROUTER_API_KEY saknas i server/.env`);
        }
        const openrouter = createOpenAICompatible({
            name: 'openrouter',
            baseURL: 'https://openrouter.ai/api/v1',
            apiKey: process.env.OPENROUTER_API_KEY,
        });
        return openrouter(modelId);
    }
    return anthropic(modelId);
}

/**
 * Fallback när Anthropic-direkt inte fungerar (saknad nyckel, slut på
 * krediter): intags-agenten ska inte vara död för att ett konto är tomt.
 *
 * Routen streamar svaret, så ett leverantörsfel syns annars först mitt i
 * strömmen. Därför görs en 1-tokens kontroll av primärmodellen vid första
 * anropet. Lyckas den cachas svaret processlivstiden ut; misslyckas den
 * växlar resolvern till ASSISTANT_FALLBACK_MODEL (OpenRouter) och provar
 * primären igen efter en stund. Ett ASSISTANT_MODEL med "/" går redan via
 * OpenRouter och kontrolleras inte.
 */
const FALLBACK_MODEL = process.env.ASSISTANT_FALLBACK_MODEL || 'anthropic/claude-haiku-5.5';
const RETRY_PRIMARY_AFTER_MS = 10 * 60 * 1000;

let primaryOk: boolean | null = null; // null = inte kontrollerad än
let lastFailedAt = 0;

export async function resolveModelWithFallback(modelId: string): Promise<{ model: LanguageModel; modelId: string }> {
    const direct = { model: resolveModel(modelId), modelId };

    // Ingen fallback möjlig/behövlig: OpenRouter-id, eller ingen OpenRouter-nyckel
    if (modelId.includes('/') || !process.env.OPENROUTER_API_KEY) {
        return direct;
    }

    if (primaryOk === false && Date.now() - lastFailedAt > RETRY_PRIMARY_AFTER_MS) {
        primaryOk = null; // ge primären en ny chans
    }

    if (primaryOk === null) {
        try {
            await generateText({ model: direct.model, prompt: 'ping', maxOutputTokens: 1 });
            primaryOk = true;
        } catch (err) {
            primaryOk = false;
            lastFailedAt = Date.now();
            console.warn(
                `[ai-model] Primärmodellen ${modelId} svarar inte (${err instanceof Error ? err.message.slice(0, 120) : err}) — ` +
                `växlar till ${FALLBACK_MODEL} via OpenRouter`
            );
        }
    }

    return primaryOk ? direct : { model: resolveModel(FALLBACK_MODEL), modelId: FALLBACK_MODEL };
}
