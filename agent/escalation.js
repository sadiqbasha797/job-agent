// agent/escalation.js
// Detects when human intervention is needed and sends Telegram alerts.

import axios from 'axios';
import fs from 'fs';
import path from 'path';
import 'dotenv/config';

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const CHAT_ID   = process.env.TELEGRAM_CHAT_ID;

// ── Escalation Trigger Patterns ────────────────────────────────────────────

const ESCALATION_PATTERNS = [
    {
        reason:   'CAPTCHA Required',
        patterns: [
            /captcha/i,
            /recaptcha/i,
            /i am not a robot/i,
            /verify you are human/i,
            /hcaptcha/i,
        ]
    },
    {
        reason:   'OTP / Verification Code Required',
        patterns: [
            /one.?time.?password/i,
            /enter.*code.*sent/i,
            /verification code/i,
            /otp/i,
            /6-digit code/i,
            /check your (email|phone|sms)/i,
        ]
    },
    {
        reason:   'Email Verification Required',
        patterns: [
            /verify your email/i,
            /confirm your email/i,
            /email confirmation/i,
            /click the link.*email/i,
            /check your inbox/i,
        ]
    },
    {
        reason:   'Login / Account Creation Required',
        patterns: [
            /create an account/i,
            /sign in to continue/i,
            /log in to apply/i,
            /please (sign|log) in/i,
        ]
    }
];

/**
 * Scans the current page for escalation triggers.
 * @param {import('playwright').Page} page
 * @returns {Promise<{needed: boolean, reason: string} | null>}
 */
export async function detectEscalation(page) {
    // Check for CAPTCHA iframes
    const frames = page.frames();
    for (const frame of frames) {
        const url = frame.url();
        if (url.includes('recaptcha') || url.includes('hcaptcha') || url.includes('captcha')) {
            return { needed: true, reason: 'CAPTCHA Required' };
        }
    }

    // Check page text content
    const bodyText = await page.evaluate(() =>
        document.body?.innerText || document.body?.textContent || ''
    ).catch(() => '');

    for (const trigger of ESCALATION_PATTERNS) {
        for (const pattern of trigger.patterns) {
            if (pattern.test(bodyText)) {
                return { needed: true, reason: trigger.reason };
            }
        }
    }

    // Check for visible CAPTCHA elements
    const captchaSelectors = [
        '.g-recaptcha',
        '#recaptcha',
        '.h-captcha',
        'iframe[src*="captcha"]',
        '[data-sitekey]'
    ];
    for (const sel of captchaSelectors) {
        try {
            const visible = await page.locator(sel).isVisible({ timeout: 500 });
            if (visible) return { needed: true, reason: 'CAPTCHA Required' };
        } catch {}
    }

    return null;
}

/**
 * Sends a Telegram message alerting the user to take action.
 * @param {string} reason   - Why human intervention is needed
 * @param {string} jobUrl   - The job URL being applied to
 * @param {string} [extra]  - Any additional context
 */
export async function sendTelegramAlert(reason, jobUrl, extra = '') {
    if (!BOT_TOKEN || !CHAT_ID) {
        console.warn('[escalation] Telegram credentials not set in .env — skipping alert');
        return;
    }

    // Use HTML parse_mode — Markdown breaks on URLs with _ * [ ] characters
    const esc = s => String(s)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');

    const lines = [
        `⚠️ <b>Human Intervention Required</b>`,
        ``,
        `<b>Reason:</b> ${esc(reason)}`,
        `<b>Job URL:</b> ${esc(jobUrl)}`,
        extra ? `<b>Details:</b> ${esc(extra)}` : '',
        ``,
        `Please resolve the issue in the browser, then the agent will continue.`
    ].filter(Boolean).join('\n');

    try {
        await axios.post(
            `https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`,
            {
                chat_id:    parseInt(CHAT_ID, 10),
                text:       lines,
                parse_mode: 'HTML'
            }
        );
        console.log(`[escalation] Telegram alert sent: ${reason}`);
    } catch (err) {
        const detail = err.response?.data ? JSON.stringify(err.response.data) : '';
        console.error(`[escalation] Telegram alert failed: ${err.message} ${detail}`);
    }
}

/**
 * Sends a Telegram status update (non-blocking).
 */
export async function sendTelegramStatus(message) {
    if (!BOT_TOKEN || !CHAT_ID) return;

    try {
        await axios.post(
            `https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`,
            {
                chat_id:    parseInt(CHAT_ID, 10),
                text:       message,
                parse_mode: 'HTML'
            }
        );
    } catch {}
}

/**
 * Pauses execution for a given duration (gives human time to intervene).
 * @param {number} ms
 */
export function pause(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Pauses execution and waits for a line of input on process.stdin.
 * @param {Function} log - Logger function
 * @returns {Promise<string>} User response
 */
export function waitForUserResponse(log) {
    return new Promise((resolve) => {
        const onData = (data) => {
            process.stdin.removeListener('data', onData);
            process.stdin.pause();
            resolve(data.toString().trim());
        };
        process.stdin.resume();
        process.stdin.once('data', onData);
    });
}

/**
 * Writes the active conversation state to data/conversation-state.json
 * and a session-specific file.
 */
export function saveConversationState(context) {
    const stateObj = {
        jobId: context.jobId,
        sessionId: context.sessionId,
        status: context.status,
        pendingField: context.pendingField
    };

    // Ensure data directory exists
    const dataDir = path.resolve('data');
    if (!fs.existsSync(dataDir)) {
        fs.mkdirSync(dataDir, { recursive: true });
    }

    const globalPath = path.join(dataDir, 'conversation-state.json');
    const sessionPath = path.join(dataDir, `state_${context.sessionId}.json`);

    try {
        fs.writeFileSync(globalPath, JSON.stringify(stateObj, null, 4));
        fs.writeFileSync(sessionPath, JSON.stringify(stateObj, null, 4));
    } catch (err) {
        console.error('[escalation] Failed to save conversation state:', err.message);
    }
}

/**
 * Sends a screenshot to Telegram when CAPTCHA is encountered.
 */
export async function sendTelegramPhoto(photoPath, caption) {
    if (!BOT_TOKEN || !CHAT_ID) {
        console.warn('[escalation] Telegram credentials not set in .env — skipping photo alert');
        return;
    }

    try {
        const formData = new globalThis.FormData();
        const fileBuffer = fs.readFileSync(photoPath);
        const fileBlob = new Blob([fileBuffer], { type: 'image/png' });
        formData.append('chat_id', CHAT_ID);
        formData.append('photo', fileBlob, 'screenshot.png');
        formData.append('caption', caption);

        await axios.post(
            `https://api.telegram.org/bot${BOT_TOKEN}/sendPhoto`,
            formData,
            { headers: { 'Content-Type': 'multipart/form-data' } }
        );
        console.log('[escalation] Telegram photo alert sent');
    } catch (err) {
        console.error('[escalation] Failed to send Telegram photo:', err.message);
    }
}
