// agent/browser-actions.js
// Playwright action executor — fills, selects, uploads, clicks with retry logic.

import path from 'path';

const RESUME_PATH  = path.resolve('data/resume.pdf');
const PROFILE_PATH = path.resolve('data/profile.jpg');

const ACTION_TIMEOUT = 5000; // ms per action

/**
 * Executes all mapped field actions on the page.
 * @param {import('playwright').Page} page
 * @param {Array} mappedFields  - Fields with .mapping from field-mapper.js
 * @param {Function} log        - Logger function
 * @returns {Promise<Array>}    - Action results log
 */
export async function executeActions(page, mappedFields, log) {
    const actionLog = [];

    for (const field of mappedFields) {
        const { label, type, selector, mapping } = field;
        const { value, action, escalate } = mapping;

        if (escalate || action === 'skip') {
            log(`[actions] SKIP "${label}" — escalation flagged`);
            actionLog.push({ label, selector, status: 'skipped', reason: mapping.reason });
            continue;
        }

        try {
            switch (action) {
                case 'fill':
                    await fillText(page, selector, value, log, label);
                    break;

                case 'select':
                    await selectDropdown(page, selector, value, log, label);
                    break;

                case 'click_radio':
                    await clickRadio(page, selector, value, log, label);
                    break;

                case 'click_checkbox':
                    await clickCheckbox(page, selector, value, log, label);
                    break;

                case 'upload':
                    await uploadFile(page, selector, label, log);
                    break;

                default:
                    // Fallback: try fill for unknown action types
                    if (value && (type === 'text' || type === 'textarea' || type === 'email' || type === 'tel')) {
                        await fillText(page, selector, value, log, label);
                    }
                    break;
            }

            actionLog.push({ label, selector, status: 'ok', value });

        } catch (err) {
            log(`[actions] ERROR on "${label}": ${err.message}`);
            actionLog.push({ label, selector, status: 'error', error: err.message });
        }
    }

    return actionLog;
}

// ─── Individual Action Helpers ─────────────────────────────────────────────

async function fillText(page, selector, value, log, label) {
    log(`[actions] Fill "${label}" = "${value}"`);
    const el = page.locator(selector).first();
    await el.waitFor({ state: 'visible', timeout: ACTION_TIMEOUT });
    await el.click();
    await el.fill(value);
}

async function selectDropdown(page, selector, value, log, label) {
    log(`[actions] Select "${label}" = "${value}"`);
    const el = page.locator(selector).first();
    await el.waitFor({ state: 'visible', timeout: ACTION_TIMEOUT });

    // Try native select first
    try {
        await el.selectOption({ label: value }, { timeout: 2000 });
        return;
    } catch {}

    // Fallback: click to open custom dropdown, then click matching option
    await el.click();
    await page.waitForTimeout(500);
    const option = page.locator(`text="${value}"`).first();
    await option.click({ timeout: ACTION_TIMEOUT });
}

async function clickRadio(page, selector, value, log, label) {
    log(`[actions] Radio "${label}" = "${value}"`);
    // Find the specific radio with matching label text
    const radios = page.locator(`${selector}[value="${value}"], ${selector}`);
    const count = await radios.count();

    for (let i = 0; i < count; i++) {
        const radio = radios.nth(i);
        const radioLabel = await radio.evaluate(el => {
            // Check adjacent label
            if (el.id) {
                const lbl = document.querySelector(`label[for="${el.id}"]`);
                if (lbl) return lbl.textContent.trim();
            }
            return el.value || '';
        });

        if (radioLabel.toLowerCase().includes(value.toLowerCase())) {
            await radio.check({ timeout: ACTION_TIMEOUT });
            return;
        }
    }

    // Fallback: click first radio if value is "Yes"/"No" styled
    if (count === 2) {
        const idx = value.toLowerCase() === 'yes' ? 0 : 1;
        await radios.nth(idx).check({ timeout: ACTION_TIMEOUT });
    }
}

async function clickCheckbox(page, selector, value, log, label) {
    const shouldCheck = value === 'true' || value === 'Yes' || value === 'yes';
    log(`[actions] Checkbox "${label}" = ${shouldCheck}`);
    const el = page.locator(selector).first();
    await el.waitFor({ state: 'visible', timeout: ACTION_TIMEOUT });
    if (shouldCheck) {
        await el.check({ timeout: ACTION_TIMEOUT });
    } else {
        await el.uncheck({ timeout: ACTION_TIMEOUT });
    }
}

/**
 * Uploads resume.pdf or profile.jpg based on field label heuristics.
 */
async function uploadFile(page, selector, label, log) {
    const lbl = label.toLowerCase();
    let filePath;

    if (lbl.includes('photo') || lbl.includes('image') || lbl.includes('picture') || lbl.includes('profile')) {
        filePath = PROFILE_PATH;
    } else {
        filePath = RESUME_PATH; // Default: resume
    }

    log(`[actions] Upload "${label}" ← ${path.basename(filePath)}`);
    const el = page.locator(selector).first();
    await el.setInputFiles(filePath);
}

/**
 * Tries to find and click an "Apply" button on the page.
 * @param {import('playwright').Page} page
 * @param {Function} log
 */
export async function clickApplyButton(page, log) {
    const applySelectors = [
        'text=Apply Now',
        'text=Apply',
        'text=Apply for this job',
        'text=Apply for Job',
        'text=Submit Application',
        '[data-automation-id="applyButton"]',
        'a[href*="apply"]',
        'button[id*="apply"]',
        'button:has-text("Autofill with Resume")',
        'a:has-text("Autofill with Resume")',
        'button:has-text("Apply Manually")',
        'a:has-text("Apply Manually")',
    ];

    for (const sel of applySelectors) {
        try {
            const btn = page.locator(sel).first();
            const visible = await btn.isVisible({ timeout: 2000 });
            if (visible) {
                log(`[actions] Clicking Apply button: ${sel}`);
                await btn.click();
                await page.waitForTimeout(2000);
                return true;
            }
        } catch {}
    }

    log('[actions] No Apply button found — may already be on application page');
    return false;
}
