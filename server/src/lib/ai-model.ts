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
