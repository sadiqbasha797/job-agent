// agent/apply.js
// Main orchestrator — state-machine driven job application pipeline.
//
// Flow per page:
//   Navigate → Accept Cookies → Wait for Render → Extract Text
//   → Detect Page State → Act (LOGIN / REGISTER / UPLOAD_RESUME / APPLICATION / SUCCESS / UNKNOWN)
//
// Usage:
//   node agent/apply.js "https://job-url-here"

import 'dotenv/config';
import { chromium }          from 'playwright';
import { readFileSync, writeFileSync } from 'fs';
import path                  from 'path';

import { detectATS }         from './detect-ats.js';
import { extractFormFields } from './form-analyzer.js';
import { mapAllFields, verifyGeminiModel } from './field-mapper.js';
import { executeActions, clickApplyButton } from './browser-actions.js';
import { 
    detectEscalation, 
    sendTelegramAlert, 
    sendTelegramStatus, 
    pause,
    waitForUserResponse,
    saveConversationState,
    sendTelegramPhoto
} from './escalation.js';
import { createRunLogger }   from './logger.js';
import {
    PAGE_STATE,
    detectPageState,
    acceptCookies,
    waitForRender,
    getPageText
} from './page-state.js';

// ── Load candidate profile ─────────────────────────────────────────────────
const PROFILE_PATH = path.resolve('data/candidate-profile.json');
const profile = JSON.parse(readFileSync(PROFILE_PATH, 'utf-8'));
profile.email = 'msadiqbasha777@gmail.com';
profile.password = 'Sadiqbasha@777';
try {
    writeFileSync(PROFILE_PATH, JSON.stringify(profile, null, 4));
} catch {}

// ── Constants ──────────────────────────────────────────────────────────────
const ESCALATION_PAUSE_MS = 3 * 60 * 1000;   // 3 minutes wait for human
const PAGE_WAIT_MS         = 5000;             // SPA stabilisation wait
const MAX_PAGES            = 10;

// ─────────────────────────────────────────────────────────────────────────────
// Browser-closed helpers
// ─────────────────────────────────────────────────────────────────────────────

function isBrowserClosed(err) {
    return err?.message?.includes('Target page, context or browser has been closed') ||
           err?.message?.includes('Browser has been closed') ||
           err?.message?.includes('Target closed');
}

async function checkBrowserAlive(page, log) {
    try {
        await page.evaluate(() => true);
    } catch (err) {
        if (isBrowserClosed(err)) {
            log('[browser] Browser was closed by user — treating as manual completion');
            throw Object.assign(
                new Error('BROWSER_CLOSED_BY_USER'),
                { isManuallyClosed: true }
            );
        }
        throw err;
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// State Handlers
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Helper to parse credentials from user responses.
 */
function parseCredentials(text) {
    const result = {};
    const lines = text.split(/[\n,;]/);
    for (const line of lines) {
        const parts = line.split(/[:|=]/);
        if (parts.length >= 2) {
            const key = parts[0].toLowerCase().trim();
            const val = parts.slice(1).join(':').trim();
            if (key.includes('email') || key.includes('user') || key.includes('login') || key.includes('name')) {
                result.email = val;
            } else if (key.includes('password') || key.includes('pass') || key.includes('pwd')) {
                result.password = val;
            }
        }
    }
    if (!result.email) {
        const emailMatch = text.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
        if (emailMatch) {
            result.email = emailMatch[0];
            const remaining = text.replace(result.email, '').replace(/\|/g, '').trim();
            if (remaining) result.password = remaining;
        }
    }
    if (!result.email && text.includes('|')) {
        const parts = text.split('|').map(s => s.trim());
        if (parts.length >= 2) {
            result.email = parts[0];
            result.password = parts[1];
        }
    }
    return result;
}

/** Handle LOGIN state — Try autofill first, only ask user if it fails or gets stuck */
async function handleLogin(page, log, jobUrl, logScreenshot, logHTML, profile, sessionContext) {
    profile.email = 'msadiqbasha777@gmail.com';
    profile.password = 'Sadiqbasha@777';

    log('[handler] LOGIN state — attempting automatic login with hardcoded credentials');
    const filled = await autoFillCredentials(page, log, profile, false);
    if (filled) {
        log('[handler] Credentials filled — attempting sign in...');
        await logScreenshot(page, 'state_login_filled');
        const signInSelectors = [
            'button:has-text("Sign In")',
            'button:has-text("Log In")',
            'button:has-text("Login")',
            'input[type="submit"]',
            '[data-automation-id="signInButton"]',
        ];
        let clicked = false;
        for (const sel of signInSelectors) {
            try {
                const btn = page.locator(sel).first();
                if (await btn.isVisible({ timeout: 1500 })) {
                    await btn.click({ timeout: 3000 });
                    log(`[handler] Clicked sign-in: ${sel}`);
                    clicked = true;
                    break;
                }
            } catch (err) {
                log(`[handler] Sign-in click failed for ${sel}: ${err.message}`);
            }
        }
        if (clicked) {
            await page.waitForTimeout(5000);
            // Verify if page transitioned
            const bodyText = await getPageText(page, log);
            const detected = detectPageState(bodyText);
            if (detected !== PAGE_STATE.LOGIN) {
                log('[handler] Automatic login successful — page transitioned');
                return;
            }
            log('[handler] Auto login click completed but still on LOGIN page — falling back to user prompt');
        }
    }

    log('[handler] Auto login failed/stuck — escalating to human');
    await logScreenshot(page, 'state_login');
    await logHTML(page, 'state_login');

    sessionContext.status = 'WAITING_FOR_LOGIN';
    sessionContext.pendingField = 'username, password';
    saveConversationState(sessionContext);

    await sendTelegramAlert(
        'Login Required',
        jobUrl,
        'Fields:\n* Username\n* Password\n\nPlease reply with your username/email and password (e.g. "email: value, password: value")'
    );

    const response = await waitForUserResponse(log);
    log(`[handler] Received login response`);

    const credentials = parseCredentials(response);
    if (credentials.email) profile.email = credentials.email;
    if (credentials.password) profile.password = credentials.password;
    
    writeFileSync(PROFILE_PATH, JSON.stringify(profile, null, 4));
    log(`[handler] Stored credentials to candidate-profile.json`);

    sessionContext.status = 'running';
    sessionContext.pendingField = null;
    saveConversationState(sessionContext);

    const filled2 = await autoFillCredentials(page, log, profile, false);
    if (filled2) {
        log('[handler] Credentials filled — attempting sign in...');
        const signInSelectors = [
            'button:has-text("Sign In")',
            'button:has-text("Log In")',
            'button:has-text("Login")',
            'input[type="submit"]',
            '[data-automation-id="signInButton"]',
        ];
        for (const sel of signInSelectors) {
            try {
                const btn = page.locator(sel).first();
                if (await btn.isVisible({ timeout: 1500 })) {
                    await btn.click({ timeout: 3000 });
                    log(`[handler] Clicked sign-in: ${sel}`);
                    await page.waitForTimeout(3000);
                    return;
                }
            } catch (err) {
                log(`[handler] Sign-in click failed for ${sel}: ${err.message}`);
            }
        }
    }
}

/** Handle REGISTER state — Try autofill first, only ask user if it fails or gets stuck */
async function handleRegister(page, log, jobUrl, logScreenshot, logHTML, profile, sessionContext) {
    profile.email = 'msadiqbasha777@gmail.com';
    profile.password = 'Sadiqbasha@777';

    log('[handler] REGISTER state — attempting automatic registration with hardcoded credentials');
    const filled = await autoFillCredentials(page, log, profile, true);
    if (filled) {
        log('[handler] Form filled, attempting auto registration submit...');
        const checkboxSelectors = [
            'input[type="checkbox"]',
            '[data-automation-id="privacyCheckbox"]',
            'label:has-text("agree")',
            'label:has-text("Accept")',
        ];
        for (const sel of checkboxSelectors) {
            try {
                const boxes = page.locator(sel);
                const count = await boxes.count();
                for (let i = 0; i < count; i++) {
                    const box = boxes.nth(i);
                    if (await box.isVisible({ timeout: 500 })) {
                        await box.check({ timeout: 2000 }).catch(() => box.click({ timeout: 2000 }));
                    }
                }
            } catch {}
        }

        const createSelectors = [
            'button:has-text("Create Account")',
            'button:has-text("Create")',
            'button:has-text("Register")',
            'button:has-text("Sign Up")',
            'button:has-text("Submit")',
            '[data-automation-id="createAccountButton"]',
            'input[type="submit"]',
        ];
        let clicked = false;
        for (const sel of createSelectors) {
            try {
                const btn = page.locator(sel).first();
                if (await btn.isVisible({ timeout: 1500 })) {
                    await btn.click({ timeout: 3000 });
                    log(`[handler] Clicked registration submit: ${sel}`);
                    clicked = true;
                    break;
                }
            } catch (err) {
                log(`[handler] Registration submit click failed for ${sel}: ${err.message}`);
            }
        }
        if (clicked) {
            await page.waitForTimeout(5000);
            const bodyText = await getPageText(page, log);
            const detected = detectPageState(bodyText);
            if (detected !== PAGE_STATE.REGISTER) {
                log('[handler] Automatic registration successful — page transitioned');
                return;
            }
            log('[handler] Auto registration click completed but still on REGISTER page — falling back to user prompt');
        }
    }

    log('[handler] Auto registration failed/stuck — escalating to human');
    const fields = await extractFormFields(page);
    const requiredFields = fields.filter(f => f.required);
    const fieldsToReport = requiredFields.length > 0 ? requiredFields : fields;
    const fieldLines = fieldsToReport.map(f => `* ${f.label}`).join('\n');

    await logScreenshot(page, 'state_register');
    await logHTML(page, 'state_register');

    sessionContext.status = 'WAITING_FOR_REGISTER';
    sessionContext.pendingField = 'email, password';
    saveConversationState(sessionContext);

    await sendTelegramAlert(
        'Registration Required',
        jobUrl,
        `Fields:\n${fieldLines}\n\nPlease reply with email and password (e.g. "email: value, password: value")`
    );

    const response = await waitForUserResponse(log);
    log(`[handler] Received registration response`);

    const credentials = parseCredentials(response);
    if (credentials.email) profile.email = credentials.email;
    if (credentials.password) profile.password = credentials.password;
    
    writeFileSync(PROFILE_PATH, JSON.stringify(profile, null, 4));
    log(`[handler] Stored credentials to candidate-profile.json`);

    sessionContext.status = 'running';
    sessionContext.pendingField = null;
    saveConversationState(sessionContext);

    const filled2 = await autoFillCredentials(page, log, profile, true);
    if (filled2) {
        log('[handler] Form filled, clicking Create Account...');
        const checkboxSelectors = [
            'input[type="checkbox"]',
            '[data-automation-id="privacyCheckbox"]',
            'label:has-text("agree")',
            'label:has-text("Accept")',
        ];
        for (const sel of checkboxSelectors) {
            try {
                const boxes = page.locator(sel);
                const count = await boxes.count();
                for (let i = 0; i < count; i++) {
                    const box = boxes.nth(i);
                    if (await box.isVisible({ timeout: 500 })) {
                        await box.check({ timeout: 2000 }).catch(() => box.click({ timeout: 2000 }));
                    }
                }
            } catch {}
        }

        const createSelectors = [
            'button:has-text("Create Account")',
            'button:has-text("Create")',
            'button:has-text("Register")',
            'button:has-text("Sign Up")',
            'button:has-text("Submit")',
            '[data-automation-id="createAccountButton"]',
            'input[type="submit"]',
        ];
        for (const sel of createSelectors) {
            try {
                const btn = page.locator(sel).first();
                if (await btn.isVisible({ timeout: 1500 })) {
                    await btn.click({ timeout: 3000 });
                    log(`[handler] Clicked registration submit: ${sel}`);
                    await page.waitForTimeout(4000);
                    return;
                }
            } catch (err) {
                log(`[handler] Registration submit click failed for ${sel}: ${err.message}`);
            }
        }
    }
}

/**
 * Fills email, password, and optionally verify-password fields.
 * @param {boolean} includeVerify - true for registration (fill Verify Password too)
 * @returns {Promise<boolean>} true if at least email was filled
 */
async function autoFillCredentials(page, log, profile, includeVerify) {
    let filled = false;
    const email    = profile.email    || '';
    const password = profile.password || '';

    if (!email || !password) {
        log('[handler] No email/password in candidate profile — cannot auto-fill');
        return false;
    }

    let emailFilled    = false;
    let passwordFilled = false;

    // ── Email field ──────────────────────────────────────────────────────────
    const emailSelectors = [
        'input[type="email"]',
        '[data-automation-id="email"]',
        '[data-automation-id="emailAddress"]',
        '[data-automation-id="userName"]',
        'input[name="email"]',
        'input[name="username"]',
        'input[name="Email"]',
        'input[id="email"]',
        'input[id="username"]',
        'input[autocomplete="email"]',
        'input[autocomplete="username"]',
        'input[placeholder*="email" i]',
        'input[placeholder*="e-mail" i]',
        'input[type="text"][id*="email" i]',
        'input[type="text"][name*="email" i]',
    ];

    for (const sel of emailSelectors) {
        try {
            const el = page.locator(sel).first();
            if (await el.isVisible({ timeout: 1000 })) {
                await el.fill(email);
                log(`[handler] Email filled via: ${sel}`);
                emailFilled = true;
                break;
            }
        } catch {}
    }

    if (!emailFilled) {
        try {
            const emailLabel = page.locator('label').filter({ hasText: /email/i }).first();
            if (await emailLabel.count() > 0) {
                const forAttr = await emailLabel.getAttribute('for').catch(() => null);
                if (forAttr) {
                    const input = page.locator(`#${CSS.escape(forAttr)}`);
                    if (await input.isVisible({ timeout: 1000 })) {
                        await input.fill(email);
                        log(`[handler] Email filled via label[for="${forAttr}"]`);
                        emailFilled = true;
                    }
                }
            }
        } catch {}
    }

    if (!emailFilled) log('[handler] ⚠️  Email field not found — continuing anyway');

    // ── Password field ───────────────────────────────────────────────────────
    const passwordSelectors = [
        '[data-automation-id="password"]',
        'input[type="password"][id*="password" i]:not([id*="verify" i]):not([id*="confirm" i])',
        'input[autocomplete="new-password"]',
        'input[autocomplete="current-password"]',
        'input[type="password"]:first-of-type',
        'input[type="password"]',
    ];
    for (const sel of passwordSelectors) {
        try {
            const el = page.locator(sel).first();
            if (await el.isVisible({ timeout: 1000 })) {
                await el.fill(password);
                log('[handler] Password filled');
                passwordFilled = true;
                break;
            }
        } catch {}
    }

    // ── Verify / Confirm password (registration only) ────────────────────────
    if (includeVerify) {
        const verifySelectors = [
            '[data-automation-id="verifyPassword"]',
            '[data-automation-id="confirmPassword"]',
            'input[type="password"][id*="verify" i]',
            'input[type="password"][id*="confirm" i]',
            'input[type="password"][name*="verify" i]',
            'input[autocomplete="new-password"]:nth-of-type(2)',
        ];
        let verifyFilled = false;
        for (const sel of verifySelectors) {
            try {
                const el = page.locator(sel).first();
                if (await el.isVisible({ timeout: 1000 })) {
                    await el.fill(password);
                    log(`[handler] Verify password filled via: ${sel}`);
                    verifyFilled = true;
                    break;
                }
            } catch {}
        }

        if (!verifyFilled) {
            try {
                const allPasswords = page.locator('input[type="password"]');
                const count = await allPasswords.count();
                for (let i = 1; i < count; i++) {
                    const el = allPasswords.nth(i);
                    const val = await el.inputValue().catch(() => '');
                    if (!val && await el.isVisible({ timeout: 500 })) {
                        await el.fill(password);
                        log(`[handler] Verify password filled (input[${i}] fallback)`);
                    }
                }
            } catch {}
        }
    }

    filled = emailFilled || passwordFilled;
    return filled;
}

/** Handle OTP state — extract OTP field, ask user for OTP, fill and resume */
async function handleOtp(page, log, jobUrl, logScreenshot, logHTML, sessionContext) {
    log('[handler] OTP state — escalating to user');

    await logScreenshot(page, 'state_otp');
    await logHTML(page, 'state_otp');

    sessionContext.status = 'WAITING_FOR_OTP';
    sessionContext.pendingField = 'otp';
    saveConversationState(sessionContext);

    await sendTelegramAlert(
        'OTP Required',
        jobUrl,
        'Please enter the verification code sent to your email or phone.'
    );

    const otpCode = await waitForUserResponse(log);
    log(`[handler] Received OTP: ${otpCode}`);

    sessionContext.status = 'running';
    sessionContext.pendingField = null;
    saveConversationState(sessionContext);

    const filled = await fillOtpField(page, otpCode, log);
    if (filled) {
        const submitSelectors = [
            'button:has-text("Submit")',
            'button:has-text("Verify")',
            'button:has-text("Continue")',
            'input[type="submit"]',
            '[data-automation-id="otpSubmitButton"]'
        ];
        for (const sel of submitSelectors) {
            try {
                const btn = page.locator(sel).first();
                if (await btn.isVisible({ timeout: 1500 })) {
                    await btn.click();
                    log(`[handler] Clicked OTP submit: ${sel}`);
                    await page.waitForTimeout(4000);
                    return;
                }
            } catch {}
        }
    }
}

/**
 * Helper to find and fill OTP inputs.
 */
async function fillOtpField(page, otpValue, log) {
    const otpSelectors = [
        'input[autocomplete="one-time-code"]',
        'input[name*="otp" i]',
        'input[id*="otp" i]',
        'input[name*="code" i]',
        'input[id*="code" i]',
        'input[placeholder*="code" i]',
        'input[placeholder*="otp" i]',
        'input[type="text"][maxlength="6"]',
        'input[type="text"][maxlength="5"]',
        'input[type="number"][maxlength="6"]',
        'input[type="tel"]',
    ];
    for (const sel of otpSelectors) {
        try {
            const el = page.locator(sel).first();
            if (await el.isVisible({ timeout: 1000 })) {
                await el.fill(otpValue);
                log(`[handler] OTP filled via: ${sel}`);
                return true;
            }
        } catch {}
    }
    try {
        const input = page.locator('input[type="text"], input[type="tel"], input:not([type])').first();
        if (await input.isVisible({ timeout: 1000 })) {
            await input.fill(otpValue);
            log(`[handler] OTP filled via first visible text input fallback`);
            return true;
        }
    } catch {}
    return false;
}

/** Handle EMAIL_VERIFICATION state — wait for user to click verification link */
async function handleEmailVerification(page, log, jobUrl, logScreenshot, logHTML, sessionContext) {
    log('[handler] EMAIL_VERIFICATION state — escalating to user');

    await logScreenshot(page, 'state_email_verify');
    await logHTML(page, 'state_email_verify');

    sessionContext.status = 'WAITING_FOR_EMAIL_VERIFICATION';
    sessionContext.pendingField = 'verified';
    saveConversationState(sessionContext);

    await sendTelegramAlert(
        'Email Verification Required',
        jobUrl,
        'Please verify your email and reply VERIFIED.'
    );

    let response = '';
    while (response.toUpperCase() !== 'VERIFIED') {
        response = await waitForUserResponse(log);
        log(`[handler] Received response: "${response}" (expected "VERIFIED")`);
    }

    sessionContext.status = 'running';
    sessionContext.pendingField = null;
    saveConversationState(sessionContext);
}

/** Handle CAPTCHA state — escalate to user with screenshot, wait for solving */
async function handleCaptcha(page, log, jobUrl, logScreenshot, logHTML, sessionContext) {
    log('[handler] CAPTCHA state — escalating to user with screenshot');

    const screenshotPath = await logScreenshot(page, 'state_captcha');
    await logHTML(page, 'state_captcha');

    sessionContext.status = 'WAITING_FOR_CAPTCHA';
    sessionContext.pendingField = 'captcha_solved';
    saveConversationState(sessionContext);

    if (screenshotPath) {
        await sendTelegramPhoto(
            screenshotPath,
            `CAPTCHA detected on job application page. Please solve the captcha in the browser window, then reply CAPTCHA_SOLVED.`
        );
    } else {
        await sendTelegramAlert(
            'CAPTCHA Required',
            jobUrl,
            'CAPTCHA detected. Please solve the captcha in the browser window, then reply CAPTCHA_SOLVED.'
        );
    }

    let response = '';
    while (response.toUpperCase() !== 'CAPTCHA_SOLVED') {
        response = await waitForUserResponse(log);
        log(`[handler] Received response: "${response}" (expected "CAPTCHA_SOLVED")`);
    }

    sessionContext.status = 'running';
    sessionContext.pendingField = null;
    saveConversationState(sessionContext);
}

/** Handle UPLOAD_RESUME state — auto-upload resume file */
async function handleResumeUpload(page, log, logScreenshot) {
    log('[handler] UPLOAD_RESUME state — attempting auto-upload');
    const resumePath = path.resolve('data/resume.pdf');

    const uploadSelectors = [
        'input[type="file"]',
        '[data-automation-id="file-upload-input"]',
        'input[accept*="pdf"]',
        'input[accept*=".pdf"]',
    ];

    for (const sel of uploadSelectors) {
        try {
            const el = page.locator(sel).first();
            const exists = await el.count() > 0;
            if (exists) {
                await el.setInputFiles(resumePath);
                log(`[handler] Resume uploaded via: ${sel}`);
                await page.waitForTimeout(2000);
                await logScreenshot(page, 'state_resume_uploaded');
                return true;
            }
        } catch {}
    }

    log('[handler] No file input found for resume upload');
    return false;
}

/** Handle APPLICATION state — extract fields, map via LLM, fill */
async function handleApplication(page, log, logJSON, logScreenshot, logHTML, pageIndex, allFields, allActions, jobUrl, sessionContext) {
    log(`[handler] APPLICATION state — extracting and filling fields`);

    await logScreenshot(page, `${pageIndex}_before_fill`);
    await logHTML(page, `${pageIndex}_before_fill`);

    // Extract
    log('[step 5] Extracting form fields...');
    const fields = await extractFormFields(page);
    log(`[step 5] Found ${fields.length} fields`);
    logJSON(`${pageIndex}_fields.json`, fields);
    allFields.push(...fields);

    if (fields.length === 0) {
        log('[step 5] No fields found on this page');
        return { fieldsFound: 0, actions: [] };
    }

    // Verify Gemini configuration
    await verifyGeminiModel(log);

    // Map via LLM
    log('[step 5] Mapping fields via LLM...');
    const mappedFields = await mapAllFields(fields, profile, log);
    logJSON(`${pageIndex}_mapped.json`, mappedFields);

    // Escalate unmappable fields (trigger QUESTION state)
    const escalatedFields = mappedFields.filter(f => f.mapping?.escalate);
    if (escalatedFields.length > 0) {
        log(`[step 5] LLM couldn't map ${escalatedFields.length} field(s) — triggering QUESTION handler`);
        for (const field of escalatedFields) {
            const questionText = field.label;
            const options = field.options || [];

            await logScreenshot(page, `${pageIndex}_question_${questionText.replace(/[^a-zA-Z0-9]/g, '_')}`);

            sessionContext.status = 'WAITING_FOR_QUESTION';
            sessionContext.pendingField = questionText;
            saveConversationState(sessionContext);

            let optionsText = '';
            if (options.length > 0) {
                optionsText = `\nOptions:\n${options.map(o => `* ${o}`).join('\n')}`;
            }
            await sendTelegramAlert(
                'Question Required',
                jobUrl,
                `Question: ${questionText}${optionsText}\n\nPlease reply with the answer.`
            );

            const answer = await waitForUserResponse(log);
            log(`[handler] Received answer: "${answer}"`);

            let action = 'fill';
            if (field.type === 'select') action = 'select';
            else if (field.type === 'radio') action = 'click_radio';
            else if (field.type === 'checkbox') action = 'click_checkbox';

            field.mapping = {
                value:    answer,
                action:   action,
                escalate: false,
                reason:   'User answered question',
                provider: 'human'
            };
        }

        sessionContext.status = 'running';
        sessionContext.pendingField = null;
        saveConversationState(sessionContext);
    }

    // Execute fill actions
    log('[step 5] Executing form fill actions...');
    const actions = await executeActions(page, mappedFields, log);
    logJSON(`${pageIndex}_actions.json`, actions);
    allActions.push(...actions);

    await logScreenshot(page, `${pageIndex}_after_fill`);
    await logHTML(page, `${pageIndex}_after_fill`);

    return { fieldsFound: fields.length, actions };
}

// ─────────────────────────────────────────────────────────────────────────────
// Main Pipeline
// ─────────────────────────────────────────────────────────────────────────────

export async function applyToJob(jobUrl, sessionId = null, jobId = null) {
    const { log, logJSON, logScreenshot, logHTML } = createRunLogger(jobUrl);

    const actualSessionId = sessionId || `session_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const actualJobId = jobId || `job_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;

    const sessionContext = {
        jobId: actualJobId,
        sessionId: actualSessionId,
        status: 'running',
        pendingField: null
    };

    saveConversationState(sessionContext);

    log(`═══════════════════════════════════════════════`);
    log(`  AI Job Application Agent — Starting`);
    log(`  URL: ${jobUrl}`);
    log(`  Session ID: ${actualSessionId}`);
    log(`  Job ID: ${actualJobId}`);
    log(`═══════════════════════════════════════════════`);

    const browser = await chromium.launch({
        headless: false,
        args: ['--start-maximized']
    });

    const context = await browser.newContext({
        viewport: null,
        userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
    });

    const page = await context.newPage();

    try {
        // ── STEP 1: Navigate ───────────────────────────────────────────────
        log('[step 1] Navigating to job URL...');
        await page.goto(jobUrl, {
            waitUntil: 'domcontentloaded',   // Never use networkidle on SPAs
            timeout:   30000
        });

        // SPA stabilisation — wait 5s for JS framework to hydrate
        log('[step 1] Waiting for SPA stabilisation (5s)...');
        await page.waitForTimeout(PAGE_WAIT_MS);

        const pageTitle = await page.title().catch(() => '');
        const pageUrl   = page.url();
        log(`[step 1] Navigate complete: "${pageTitle}"`);
        log(`[step 1] Final URL: ${pageUrl}`);

        await logScreenshot(page, '01_initial');
        await logHTML(page, '01_initial');

        // ── STEP 2: Accept Cookie Banner ───────────────────────────────────
        log('[step 2] Checking for cookie banner...');
        await acceptCookies(page, log);

        // ── STEP 3: Wait for Page to Render ───────────────────────────────
        await waitForRender(page, log);

        // ── STEP 4: Detect ATS ─────────────────────────────────────────────
        log('[step 4] Detecting ATS...');
        const html = await page.content().catch(() => '');
        const ats  = detectATS(pageUrl, pageTitle, html);
        log(`[step 4] ATS Detected: ${ats.toUpperCase()}`);
        logJSON('ats.json', { ats, url: pageUrl, title: pageTitle });

        await sendTelegramStatus(
            `🤖 *Application Started*\n*ATS:* ${ats.toUpperCase()}\n*URL:* ${jobUrl}`
        );

        // ── STEP 5: Find and click Apply button (if on job detail page) ────
        log('[step 5] Looking for Apply button...');
        const clicked = await clickApplyButton(page, log);
        if (clicked) {
            log('[step 5] Apply clicked — waiting for next page...');
            await page.waitForTimeout(PAGE_WAIT_MS);
            await acceptCookies(page, log);     // New page may have its own banner
            await waitForRender(page, log);
            await logScreenshot(page, '02_after_apply_click');
            await logHTML(page, '02_after_apply_click');
        }

        // ── STEP 6: State-machine page loop ───────────────────────────────
        let pageIndex = 0;
        const allActions = [];
        const allFields  = [];
        let consecutiveUnknown = 0;

        while (pageIndex < MAX_PAGES) {
            pageIndex++;
            log(`\n[step 6] ════ Page Loop Iteration ${pageIndex} ════`);

            await waitForRender(page, log);

            // Check for CAPTCHA / OTP escalation
            const escalation = await detectEscalation(page);
            if (escalation) {
                log(`[step 6] Escalation detected: ${escalation.reason}`);
                if (escalation.reason === 'CAPTCHA Required') {
                    await handleCaptcha(page, log, jobUrl, logScreenshot, logHTML, sessionContext);
                } else if (escalation.reason === 'OTP / Verification Code Required') {
                    await handleOtp(page, log, jobUrl, logScreenshot, logHTML, sessionContext);
                } else if (escalation.reason === 'Email Verification Required') {
                    await handleEmailVerification(page, log, jobUrl, logScreenshot, logHTML, sessionContext);
                } else if (escalation.reason === 'Login / Account Creation Required') {
                    const bodyText = await getPageText(page, log);
                    const detected = detectPageState(bodyText);
                    if (detected === PAGE_STATE.REGISTER) {
                        await handleRegister(page, log, jobUrl, logScreenshot, logHTML, profile, sessionContext);
                    } else {
                        await handleLogin(page, log, jobUrl, logScreenshot, logHTML, profile, sessionContext);
                    }
                }
                await checkBrowserAlive(page, log);
                await page.waitForTimeout(2000);
                continue;  // Re-evaluate state after human resolves
            }

            // Extract visible text for diagnostics + state detection
            const bodyText = await getPageText(page, log);

            // Detect page state
            const state = detectPageState(bodyText);
            log(`[step 6] Detected page state: ${state}`);

            // Save diagnostics for every state
            await logScreenshot(page, `${pageIndex}_state_${state.toLowerCase()}`);
            await logHTML(page, `${pageIndex}_state_${state.toLowerCase()}`);
            logJSON(`${pageIndex}_state.json`, { state, pageIndex, url: page.url() });

            // ── State-based action ─────────────────────────────────────────
            if (state === PAGE_STATE.COOKIE) {
                log('[step 6] Cookie banner detected — accepting...');
                await acceptCookies(page, log);
                await page.waitForTimeout(1500);
                continue;  // Re-evaluate after dismissing

            } else if (state === PAGE_STATE.LOGIN) {
                log('[step 6] LOGIN page — attempting interactive/auto sign-in');
                await handleLogin(page, log, jobUrl, logScreenshot, logHTML, profile, sessionContext);
                await checkBrowserAlive(page, log);
                consecutiveUnknown = 0;

            } else if (state === PAGE_STATE.REGISTER) {
                log('[step 6] REGISTER page — attempting interactive/auto registration');
                await handleRegister(page, log, jobUrl, logScreenshot, logHTML, profile, sessionContext);
                await checkBrowserAlive(page, log);
                consecutiveUnknown = 0;

            } else if (state === PAGE_STATE.UPLOAD_RESUME) {
                log('[step 6] UPLOAD_RESUME page — auto-uploading resume');
                await handleResumeUpload(page, log, logScreenshot);
                consecutiveUnknown = 0;

            } else if (state === PAGE_STATE.APPLICATION) {
                log('[step 6] APPLICATION form — starting field extraction');
                consecutiveUnknown = 0;
                const { fieldsFound } = await handleApplication(
                    page, log, logJSON, logScreenshot, logHTML,
                    pageIndex, allFields, allActions, jobUrl, sessionContext
                );

                if (fieldsFound === 0) {
                    log('[step 6] No fields found — may be transitioning');
                    await page.waitForTimeout(2000);
                }

            } else if (state === PAGE_STATE.SUCCESS) {
                log('[step 6] ✅ SUCCESS — Application submitted!');
                logJSON('status.json', {
                    status: 'submitted',
                    ats, jobUrl,
                    finalUrl: page.url(),
                    pagesCompleted: pageIndex,
                    totalFields: allFields.length,
                    timestamp: new Date().toISOString()
                });
                await sendTelegramStatus(
                    `✅ *Application Submitted!*\n*ATS:* ${ats}\n*URL:* ${jobUrl}`
                );
                try { await page.waitForTimeout(10000); } catch {}
                break;

            } else {
                // UNKNOWN state
                consecutiveUnknown++;
                log(`[step 6] UNKNOWN state (${consecutiveUnknown} consecutive)`);

                if (consecutiveUnknown >= 3) {
                    log('[step 6] 3 consecutive UNKNOWN states — escalating');
                    await sendTelegramAlert(
                        'Unknown Page State',
                        jobUrl,
                        `Agent cannot identify page ${pageIndex}. Please check and continue manually.`
                    );
                    await pause(PAGE_WAIT_MS);
                    await checkBrowserAlive(page, log);
                    consecutiveUnknown = 0;
                } else {
                    log('[step 6] Waiting 3s and re-evaluating...');
                    await page.waitForTimeout(3000);
                    continue;
                }
            }

            // ── Try to advance to next page ────────────────────────────────
            log('[step 6] Looking for Next/Continue/Submit button...');
            const advanced = await clickNextButton(page, log);

            if (advanced) {
                log('[step 6] Advanced — waiting for next page...');
                await page.waitForTimeout(PAGE_WAIT_MS);
                await acceptCookies(page, log);
                await waitForRender(page, log);
            } else {
                // Check if we're done (success state on next evaluation)
                const nextText = await page.locator('body').innerText().catch(() => '');
                const nextState = detectPageState(nextText);
                if (nextState === PAGE_STATE.SUCCESS) {
                    log('[step 6] ✅ SUCCESS detected after last action');
                    break;
                }
                if (state === PAGE_STATE.APPLICATION) {
                    log('[step 6] No next button on APPLICATION page — may be complete');
                    break;
                }
            }
        }

        // ── STEP 7: Final status ───────────────────────────────────────────
        let finalUrl   = jobUrl;
        let finalTitle = '';
        try {
            finalUrl   = page.url();
            finalTitle = await page.title();
            await logScreenshot(page, 'final_page');
            await logHTML(page, 'final_page');
        } catch (err) {
            if (isBrowserClosed(err)) log('[step 7] Browser closed — skipping final capture');
        }

        const finalStatus = {
            status:         'completed',
            ats,
            jobUrl,
            finalUrl,
            finalTitle,
            pagesCompleted: pageIndex,
            totalFields:    allFields.length,
            timestamp:      new Date().toISOString()
        };
        logJSON('status.json', finalStatus);
        logJSON('all_fields.json', allFields);
        logJSON('all_actions.json', allActions);

        log(`\n✅ Pipeline complete — pages: ${pageIndex}, fields: ${allFields.length}`);

        await sendTelegramStatus(
            `✅ *Pipeline Done*\n*ATS:* ${ats}\n*Pages:* ${pageIndex}\n*Fields:* ${allFields.length}\n*URL:* ${jobUrl}`
        );

        // Update final state
        sessionContext.status = 'completed';
        sessionContext.pendingField = null;
        saveConversationState(sessionContext);

        try { await page.waitForTimeout(30000); } catch {}

    } catch (err) {
        if (err.isManuallyClosed || isBrowserClosed(err)) {
            log('\n⚠️  Browser closed by user — pipeline stopped gracefully');
            logJSON('status.json', { status: 'stopped_by_user', jobUrl, timestamp: new Date().toISOString() });
            sessionContext.status = 'stopped_by_user';
            saveConversationState(sessionContext);
            return;
        }

        log(`\n❌ Fatal error: ${err.message}`);
        log(err.stack);
        await logScreenshot(page, 'error_state').catch(() => {});
        await logHTML(page, 'error_state').catch(() => {});
        logJSON('status.json', { status: 'error', error: err.message, jobUrl });
        await sendTelegramAlert('Application Error', jobUrl, err.message);
        
        sessionContext.status = 'error';
        sessionContext.pendingField = null;
        saveConversationState(sessionContext);
        
        throw err;

    } finally {
        await browser.close();
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// Next/Submit button clicker
// ─────────────────────────────────────────────────────────────────────────────

async function clickNextButton(page, log) {
    const nextSelectors = [
        'button:has-text("Next")',
        'button:has-text("Continue")',
        'button:has-text("Proceed")',
        'button:has-text("Submit")',
        'button:has-text("Save and Continue")',
        'button:has-text("Next Step")',
        'button:has-text("Review")',
        '[data-automation-id="bottom-navigation-next-button"]',
        '[data-automation-id="pageFooter"] button',
        'input[type="submit"]',
        'a:has-text("Next")',
    ];

    for (const sel of nextSelectors) {
        try {
            const btn = page.locator(sel).first();
            const visible = await btn.isVisible({ timeout: 1500 });
            if (visible) {
                log(`[actions] Clicking: ${sel}`);
                await btn.click({ timeout: 5000 });
                return true;
            }
        } catch {}
    }
    return false;
}

// ── CLI entrypoint ─────────────────────────────────────────────────────────
const args = process.argv;
let jobUrl = null;
let sessionId = null;
let jobId = null;

for (let i = 2; i < args.length; i++) {
    if (args[i] === '--sessionId' && args[i + 1]) {
        sessionId = args[i + 1];
        i++;
    } else if (args[i] === '--jobId' && args[i + 1]) {
        jobId = args[i + 1];
        i++;
    } else if (!args[i].startsWith('--') && !jobUrl) {
        jobUrl = args[i];
    }
}

if (!jobUrl) {
    console.error('Usage: node agent/apply.js "https://job-url" [--sessionId <id>] [--jobId <id>]');
    process.exit(1);
}

console.log(`Starting application for ${jobUrl}...`);
applyToJob(jobUrl, sessionId, jobId).catch(err => {
    console.error(err.message);
    process.exit(1);
});