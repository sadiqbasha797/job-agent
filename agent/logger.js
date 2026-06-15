// agent/logger.js
// Per-run logging: screenshots (logs/screenshots/), HTML (logs/html/), JSON, status

import fs   from 'fs';
import path from 'path';

const LOGS_BASE = path.resolve('logs/applications');

/**
 * Creates a timestamped log directory for a single application run.
 * Sub-directories:
 *   <run-dir>/screenshots/   ← PNG files
 *   <run-dir>/html/          ← Raw HTML saves
 *
 * @returns {{ dir, log, logJSON, logScreenshot, logHTML }}
 */
export function createRunLogger(jobUrl) {
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    const safeName = jobUrl
        .replace(/https?:\/\//, '')
        .replace(/[^a-zA-Z0-9]/g, '_')
        .slice(0, 60);

    const dir           = path.join(LOGS_BASE, `${ts}__${safeName}`);
    const screenshotDir = path.join(dir, 'screenshots');
    const htmlDir       = path.join(dir, 'html');

    fs.mkdirSync(screenshotDir, { recursive: true });
    fs.mkdirSync(htmlDir,       { recursive: true });

    const logFile = path.join(dir, 'run.log');

    // ── Core log function ──────────────────────────────────────────────────
    function log(message) {
        const line = `[${new Date().toISOString()}] ${message}`;
        console.log(line);
        fs.appendFileSync(logFile, line + '\n');
    }

    // ── JSON snapshot ──────────────────────────────────────────────────────
    function logJSON(filename, data) {
        fs.writeFileSync(
            path.join(dir, filename),
            JSON.stringify(data, null, 2)
        );
    }

    // ── Screenshot → logs/screenshots/<name>.png ───────────────────────────
    async function logScreenshot(page, name) {
        try {
            const screenshotPath = path.join(screenshotDir, `${name}.png`);
            await page.screenshot({ path: screenshotPath, fullPage: true });
            log(`Screenshot saved: screenshots/${name}.png`);
            return screenshotPath;
        } catch (e) {
            log(`Screenshot failed (${name}): ${e.message}`);
            return null;
        }
    }

    // ── HTML dump → logs/html/<name>.html ─────────────────────────────────
    async function logHTML(page, name) {
        try {
            const html     = await page.content();
            const htmlPath = path.join(htmlDir, `${name}.html`);
            fs.writeFileSync(htmlPath, html);
            log(`HTML saved: html/${name}.html`);
            return htmlPath;
        } catch (e) {
            log(`HTML save failed (${name}): ${e.message}`);
            return null;
        }
    }

    return { dir, log, logJSON, logScreenshot, logHTML };
}
