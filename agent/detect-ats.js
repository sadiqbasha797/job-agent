// agent/detect-ats.js
// Detects which Applicant Tracking System (ATS) is being used
// based on the job URL and page HTML metadata.

/**
 * @param {string} url       - Current page URL
 * @param {string} [title]   - Page <title> text (optional)
 * @param {string} [html]    - Page HTML snippet (optional, for deeper detection)
 * @returns {string} ATS identifier
 */
export function detectATS(url, title = '', html = '') {
    const u = url.toLowerCase();
    const t = title.toLowerCase();
    const h = html.toLowerCase();

    // ── Workday ──────────────────────────────────────────────
    if (u.includes('myworkdayjobs') || u.includes('workday.com') ||
        h.includes('workday') || h.includes('wd3.myworkdayjobs'))
        return 'workday';

    // ── Greenhouse ───────────────────────────────────────────
    if (u.includes('greenhouse.io') || u.includes('boards.greenhouse') ||
        h.includes('greenhouse-job-board'))
        return 'greenhouse';

    // ── Lever ────────────────────────────────────────────────
    if (u.includes('lever.co') || h.includes('lever-job-listing'))
        return 'lever';

    // ── Avature ──────────────────────────────────────────────
    if (u.includes('avature.net') || u.includes('avature') ||
        h.includes('avature') || u.includes('deloitte'))
        return 'avature';

    // ── SAP SuccessFactors ───────────────────────────────────
    if (u.includes('successfactors') || u.includes('sap.com/careers') ||
        h.includes('successfactors'))
        return 'successfactors';

    // ── iCIMS ────────────────────────────────────────────────
    if (u.includes('icims.com') || h.includes('icims'))
        return 'icims';

    // ── SmartRecruiters ──────────────────────────────────────
    if (u.includes('smartrecruiters.com') || h.includes('smartrecruiters'))
        return 'smartrecruiters';

    // ── Taleo (Oracle) ───────────────────────────────────────
    if (u.includes('taleo.net') || h.includes('taleo'))
        return 'taleo';

    // ── BambooHR ─────────────────────────────────────────────
    if (u.includes('bamboohr.com'))
        return 'bamboohr';

    // ── Fallback ─────────────────────────────────────────────
    return 'unknown';
}