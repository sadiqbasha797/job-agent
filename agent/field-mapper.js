// agent/field-mapper.js
// Maps extracted form fields to candidate values using LLM.
// Primary: OpenAI gpt-4o-mini
// Fallback: Google Gemini (gemini-1.5-flash)

import OpenAI                            from 'openai';
import { GoogleGenerativeAI }            from '@google/generative-ai';
import 'dotenv/config';
import { FIELD_MAPPING_SYSTEM_PROMPT, buildFieldMappingPrompt } from './prompts.js';

// ── LLM Clients ────────────────────────────────────────────────────────────
const openaiClient = process.env.OPENAI_API_KEY
    ? new OpenAI({ apiKey: process.env.OPENAI_API_KEY })
    : null;

// Only init Gemini if a real key is present (not the placeholder)
const GEMINI_KEY = process.env.GEMINI_API_KEY;
const geminiClient = (GEMINI_KEY && !GEMINI_KEY.startsWith('your-'))
    ? new GoogleGenerativeAI(GEMINI_KEY)
    : null;

if (!openaiClient)  console.warn('[field-mapper] ⚠️  OPENAI_API_KEY not set');
if (!geminiClient)  console.warn('[field-mapper] ⚠️  GEMINI_API_KEY not set or still placeholder — Gemini fallback disabled');

// ─────────────────────────────────────────────────────────────────────────────
// Deterministic Mapping Helper
// ─────────────────────────────────────────────────────────────────────────────
function getDeterministicMapping(field, profile) {
    const label = (field.label || '').toLowerCase().trim();
    const cleanLabel = label.replace(/[:*]/g, '').trim();

    let profileKey = null;

    if (cleanLabel === 'given name' || cleanLabel === 'first name' || cleanLabel === 'first-name' || cleanLabel === 'firstname') {
        profileKey = 'first_name';
    } else if (cleanLabel === 'family name' || cleanLabel === 'last name' || cleanLabel === 'last-name' || cleanLabel === 'lastname') {
        profileKey = 'last_name';
    } else if (cleanLabel === 'email' || cleanLabel === 'email address' || cleanLabel === 'e-mail' || cleanLabel === 'e-mail address') {
        profileKey = 'email';
    } else if (cleanLabel === 'phone' || cleanLabel === 'phone number' || cleanLabel === 'telephone' || cleanLabel === 'mobile' || cleanLabel === 'cell phone' || cleanLabel === 'tel') {
        profileKey = 'phone';
    } else if (cleanLabel === 'address' || cleanLabel === 'street address' || cleanLabel === 'address line 1' || cleanLabel === 'address_line_1') {
        profileKey = 'address';
    } else if (cleanLabel === 'postal code' || cleanLabel === 'postal_code' || cleanLabel === 'zip code' || cleanLabel === 'zipcode' || cleanLabel === 'zip_code' || cleanLabel === 'zip') {
        profileKey = profile.postal_code !== undefined ? 'postal_code' : 'zipcode';
    } else if (cleanLabel === 'city' || cleanLabel === 'town' || cleanLabel === 'city/town') {
        profileKey = 'city';
    }

    if (profileKey && profile[profileKey] !== undefined) {
        let action = 'fill';
        if (field.type === 'select') action = 'select';
        else if (field.type === 'radio') action = 'click_radio';
        else if (field.type === 'checkbox') action = 'click_checkbox';

        return {
            value:    profile[profileKey],
            action:   action,
            escalate: false,
            reason:   'Deterministic mapping',
            provider: 'deterministic'
        };
    }

    return null;
}

// ─────────────────────────────────────────────────────────────────────────────
// Gemini verification
// ─────────────────────────────────────────────────────────────────────────────
let geminiVerified = false;

export async function verifyGeminiModel(log) {
    if (!geminiClient) {
        log('[field-mapper] Gemini client not configured, skipping verification');
        return false;
    }
    if (geminiVerified) return true;

    const modelName = process.env.GEMINI_MODEL || 'gemini-3.5-flash';
    log(`[field-mapper] Verifying Gemini model "${modelName}"...`);
    try {
        const model = geminiClient.getGenerativeModel({ model: modelName });
        const result = await model.generateContent('ping');
        const text = result.response.text();
        if (text) {
            log(`[field-mapper] Gemini model "${modelName}" verified successfully!`);
            geminiVerified = true;
            return true;
        }
    } catch (err) {
        log(`[field-mapper] ❌ Gemini verification failed for "${modelName}": ${err.message}`);
        return false;
    }
    return false;
}

// ─────────────────────────────────────────────────────────────────────────────
// OpenAI mapper
// ─────────────────────────────────────────────────────────────────────────────
async function mapFieldWithOpenAI(field, profile) {
    if (!openaiClient) throw new Error('OpenAI API key not configured');

    const response = await openaiClient.chat.completions.create({
        model:           'gpt-4o-mini',
        messages: [
            { role: 'system', content: FIELD_MAPPING_SYSTEM_PROMPT },
            { role: 'user',   content: buildFieldMappingPrompt(field, profile) }
        ],
        response_format: { type: 'json_object' },
        temperature:     0.1,
        max_tokens:      200
    });

    return JSON.parse(response.choices[0].message.content);
}

// ─────────────────────────────────────────────────────────────────────────────
// Gemini fallback mapper
// ─────────────────────────────────────────────────────────────────────────────
async function mapFieldWithGemini(field, profile) {
    if (!geminiClient) throw new Error('Gemini API key not configured');

    const modelName = process.env.GEMINI_MODEL || 'gemini-3.5-flash';
    const model = geminiClient.getGenerativeModel({
        model:          modelName,
        generationConfig: {
            responseMimeType: 'application/json',
            temperature:      0.1,
            maxOutputTokens:  200
        }
    });

    const prompt = `${FIELD_MAPPING_SYSTEM_PROMPT}\n\n${buildFieldMappingPrompt(field, profile)}`;
    const result = await model.generateContent(prompt);
    const text   = result.response.text();

    // Strip markdown code fences if Gemini wraps JSON in them
    const clean = text.replace(/^```json\s*/i, '').replace(/```\s*$/, '').trim();
    return JSON.parse(clean);
}

// ─────────────────────────────────────────────────────────────────────────────
// mapField — try deterministic first, then OpenAI, fall back to Gemini
// ─────────────────────────────────────────────────────────────────────────────
export async function mapField(field, profile) {
    // ── Attempt 0: Deterministic mapping ─────────────────────────────────
    const det = getDeterministicMapping(field, profile);
    if (det) {
        return det;
    }

    let lastError;

    // ── Attempt 1: OpenAI ────────────────────────────────────────────────
    if (openaiClient) {
        try {
            const parsed = await mapFieldWithOpenAI(field, profile);
            return {
                value:    parsed.value    ?? '',
                action:   parsed.action   ?? 'fill',
                escalate: parsed.escalate ?? false,
                reason:   parsed.reason   ?? '',
                provider: 'openai'
            };
        } catch (err) {
            lastError = err;
            console.warn(`[field-mapper] OpenAI failed for "${field.label}" → trying Gemini... (${err.message})`);
        }
    }

    // ── Attempt 2: Gemini fallback ───────────────────────────────────────
    if (geminiClient) {
        try {
            const parsed = await mapFieldWithGemini(field, profile);
            return {
                value:    parsed.value    ?? '',
                action:   parsed.action   ?? 'fill',
                escalate: parsed.escalate ?? false,
                reason:   parsed.reason   ?? '',
                provider: 'gemini'
            };
        } catch (err) {
            lastError = err;
            console.error(`[field-mapper] Gemini also failed for "${field.label}": ${err.message}`);
        }
    }

    // ── Both failed ──────────────────────────────────────────────────────
    if (!openaiClient && !geminiClient) {
        console.error('[field-mapper] No LLM configured — set OPENAI_API_KEY or GEMINI_API_KEY in .env');
    }

    return {
        value:    '',
        action:   'skip',
        escalate: true,
        reason:   `All LLMs failed: ${lastError?.message ?? 'no provider configured'}`,
        provider: 'none'
    };
}

// ─────────────────────────────────────────────────────────────────────────────
// mapAllFields — maps all extracted fields in batches of 5
// ─────────────────────────────────────────────────────────────────────────────
export async function mapAllFields(fields, profile, log) {
    const mappableFields = fields.filter(f => f.type !== 'file');
    const fileFields     = fields.filter(f => f.type === 'file');

    log(`[field-mapper] Mapping ${mappableFields.length} fields (Deterministic → OpenAI → Gemini fallback)...`);

    const BATCH_SIZE = 5;
    const mapped = [];

    for (let i = 0; i < mappableFields.length; i += BATCH_SIZE) {
        const batch   = mappableFields.slice(i, i + BATCH_SIZE);
        const results = await Promise.all(batch.map(f => mapField(f, profile)));

        for (let j = 0; j < batch.length; j++) {
            const provider = results[j].provider;
            log(`[field-mapper] "${batch[j].label}" → "${results[j].value}" [${provider}]`);
            mapped.push({ ...batch[j], mapping: results[j] });
        }

        log(`[field-mapper] Mapped ${Math.min(i + BATCH_SIZE, mappableFields.length)}/${mappableFields.length}`);
    }

    // File inputs pass through — handled by browser-actions upload logic
    for (const f of fileFields) {
        mapped.push({
            ...f,
            mapping: { value: '', action: 'upload', escalate: false, reason: '', provider: 'none' }
        });
    }

    return mapped;
}
