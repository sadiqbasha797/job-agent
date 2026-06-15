// agent/page-state.js
// Page state detection, cookie banner handling, and render waiting.
// Called before ANY field extraction — the agent must know what page it's on first.

// ── Page State Definitions ─────────────────────────────────────────────────

export const PAGE_STATE = {
    COOKIE:        'COOKIE',
    LOGIN:         'LOGIN',
    REGISTER:      'REGISTER',
    UPLOAD_RESUME: 'UPLOAD_RESUME',
    APPLICATION:   'APPLICATION',
    SUCCESS:       'SUCCESS',
    UNKNOWN:       'UNKNOWN'
};

/**
 * Classifies the current page based on its visible text content.
 * @param {string} pageText - Visible text from document.body.innerText
 * @returns {string} One of PAGE_STATE values
 */
export function detectPageState(pageText) {
    const t = pageText.toLowerCase();

    // ── SUCCESS (check first — avoids false positives) ─────────────────────
    if (
        t.includes('application submitted') ||
        t.includes('thank you for applying') ||
        t.includes('successfully submitted') ||
        t.includes('your application has been received') ||
        t.includes('application received')
    ) return PAGE_STATE.SUCCESS;

    // ── COOKIE banner ──────────────────────────────────────────────────────
    if (
        t.includes('accept cookies') ||
        t.includes('cookie preferences') ||
        t.includes('privacy message') ||
        t.includes('we use cookies') ||
        t.includes('cookie policy') ||
        t.includes('cookie consent')
    ) return PAGE_STATE.COOKIE;

    // ── REGISTER (check before LOGIN — some pages show both forms) ───────────
    // Strong signals: account creation fields or verify/confirm password
    if (
        t.includes('create account') ||
        t.includes('create an account') ||
        t.includes('join talent community') ||
        t.includes('join our talent') ||
        t.includes('create profile') ||
        t.includes('verify new password') ||
        t.includes('confirm password') ||
        t.includes('password requirements') ||
        (t.includes('register') && (t.includes('email') || t.includes('password')))
    ) return PAGE_STATE.REGISTER;

    // ── LOGIN (standalone sign-in page, no registration signals) ─────────────
    if (
        (t.includes('sign in') || t.includes('log in') || t.includes('login')) &&
        t.includes('email') &&
        t.includes('password') &&
        !t.includes('create account') &&
        !t.includes('verify') &&
        !t.includes('confirm password')
    ) return PAGE_STATE.LOGIN;

    // ── UPLOAD_RESUME ──────────────────────────────────────────────────────
    if (
        t.includes('upload resume') ||
        t.includes('upload your resume') ||
        t.includes('drag and drop resume') ||
        t.includes('attach resume') ||
        t.includes('upload cv') ||
        t.includes('import resume')
    ) return PAGE_STATE.UPLOAD_RESUME;

    // ── APPLICATION form ───────────────────────────────────────────────────
    if (
        t.includes('my information') ||
        t.includes('personal information') ||
        t.includes('work experience') ||
        t.includes('experience') ||
        t.includes('education') ||
        t.includes('voluntary disclosures') ||
        t.includes('self identification') ||
        t.includes('first name') ||
        t.includes('last name') ||
        t.includes('contact information')
    ) return PAGE_STATE.APPLICATION;

    return PAGE_STATE.UNKNOWN;
}

// ── Cookie Banner Handlers ─────────────────────────────────────────────────

const COOKIE_BUTTON_TEXTS = [
    'Accept All Cookies',
    'Accept All',
    'Accept Cookies',
    'Accept all',
    'I Accept',
    'I Agree',
    'Agree',
    'Allow All',
    'Allow Cookies',
    'OK',
    'Got It',
    'Continue',
];

/**
 * Detects and clicks any visible cookie consent button.
 * @param {import('playwright').Page} page
 * @param {Function} log
 * @returns {Promise<boolean>} true if a cookie banner was dismissed
 */
export async function acceptCookies(page, log) {
    // Try text-based matching first (case-insensitive via Playwright)
    for (const text of COOKIE_BUTTON_TEXTS) {
        try {
            const btn = page.getByRole('button', { name: text, exact: false });
            const visible = await btn.isVisible({ timeout: 1500 });
            if (visible) {
                await btn.click();
                log(`[step 2] Cookies accepted — clicked: "${text}"`);
                await page.waitForTimeout(1000);
                return true;
            }
        } catch {}
    }

    // Fallback: common cookie banner CSS selectors
    const cookieSelectors = [
        '#onetrust-accept-btn-handler',
        '#accept-cookie-consent',
        '.cookie-accept',
        '[data-testid="cookie-accept"]',
        '[aria-label*="accept" i]',
        'button[class*="cookie" i]',
        'button[id*="cookie" i]',
        'button[id*="consent" i]',
        '.cc-accept',
        '#CybotCookiebotDialogBodyButtonAccept',
    ];

    for (const sel of cookieSelectors) {
        try {
            const el = page.locator(sel).first();
            const visible = await el.isVisible({ timeout: 800 });
            if (visible) {
                await el.click();
                log(`[step 2] Cookies accepted — selector: ${sel}`);
                await page.waitForTimeout(1000);
                return true;
            }
        } catch {}
    }

    log('[step 2] No cookie banner found — skipping');
    return false;
}

// ── Render Detection ───────────────────────────────────────────────────────

/**
 * Waits until the page has meaningful rendered text (> 100 chars).
 * Prevents extracting fields from a still-loading SPA.
 * @param {import('playwright').Page} page
 * @param {Function} log
 */
export async function waitForRender(page, log) {
    log('[step 3] Waiting for page to render...');
    try {
        await page.waitForFunction(
            () => (document.body?.innerText?.length ?? 0) > 100,
            { timeout: 10000 }
        ).catch(() => {});

        const spinnerSelectors = [
            '.css-233int',
            '[data-automation-id="loading-spinner"]',
            'div[class*="spinner" i]',
            '.loading-overlay'
        ];

        for (const sel of spinnerSelectors) {
            try {
                const spinner = page.locator(sel);
                const count = await spinner.count();
                for (let i = 0; i < count; i++) {
                    const sp = spinner.nth(i);
                    if (await sp.isVisible({ timeout: 200 })) {
                        log(`[render] Loader spinner visible: "${sel}" — waiting to clear...`);
                        await sp.waitFor({ state: 'hidden', timeout: 15000 }).catch(() => {
                            log(`[render] Warning: spinner "${sel}" did not clear after 15s`);
                        });
                    }
                }
            } catch {}
        }

        await page.waitForTimeout(1000);
        log('[step 3] Page rendered successfully');
    } catch (err) {
        log(`[step 3] Render stabilization warning: ${err.message}`);
    }
}

/**
 * Extracts visible body text and logs the first 3000 characters for debugging.
 * @param {import('playwright').Page} page
 * @param {Function} log
 * @returns {Promise<string>} Full visible text
 */
export async function getPageText(page, log) {
    const bodyText = await page.locator('body').innerText().catch(() => '');

    log('\n─── PAGE CONTENT (first 3000 chars) ───────────────────────────────────');
    log(bodyText.substring(0, 3000));
    log('────────────────────────────────────────────────────────────────────────\n');

    return bodyText;
}
