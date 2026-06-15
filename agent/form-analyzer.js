// agent/form-analyzer.js
// Dynamically extracts all form fields from the current page via Playwright's
// page.evaluate() — no hardcoded selectors, works on any ATS.

/**
 * Extracts all visible, interactive form fields from the page.
 * @param {import('playwright').Page} page
 * @returns {Promise<Array>} Array of field descriptor objects
 */
export async function extractFormFields(page) {
    const fields = await page.evaluate(() => {
        const results = [];

        // ── Helper: get label text for an element ────────────────────────
        function getLabel(el) {
            // 1. aria-label attribute
            if (el.getAttribute('aria-label'))
                return el.getAttribute('aria-label').trim();

            // 2. aria-labelledby → look up target element text
            const labelledBy = el.getAttribute('aria-labelledby');
            if (labelledBy) {
                const labelEl = document.getElementById(labelledBy);
                if (labelEl) return labelEl.textContent.trim();
            }

            // 3. <label for="id"> association
            if (el.id) {
                const label = document.querySelector(`label[for="${el.id}"]`);
                if (label) return label.textContent.trim();
            }

            // 4. Closest wrapping <label>
            const parentLabel = el.closest('label');
            if (parentLabel) return parentLabel.textContent.trim();

            // 5. Preceding sibling or parent text content heuristic
            const parent = el.parentElement;
            if (parent) {
                const text = parent.textContent.trim();
                if (text.length < 120) return text;
            }

            return el.placeholder || el.name || el.id || 'Unknown Field';
        }

        // ── Helper: generate a unique CSS selector ────────────────────────
        function getSelector(el) {
            if (el.id) return `#${CSS.escape(el.id)}`;
            if (el.name) return `[name="${el.name}"]`;
            if (el.getAttribute('data-automation-id'))
                return `[data-automation-id="${el.getAttribute('data-automation-id')}"]`;
            if (el.getAttribute('data-testid'))
                return `[data-testid="${el.getAttribute('data-testid')}"]`;

            // Build path
            let path = '';
            let node = el;
            while (node && node !== document.body) {
                let selector = node.tagName.toLowerCase();
                if (node.id) {
                    selector += `#${CSS.escape(node.id)}`;
                    path = selector + (path ? ' > ' + path : '');
                    break;
                }
                const siblings = Array.from(node.parentElement?.children || [])
                    .filter(s => s.tagName === node.tagName);
                if (siblings.length > 1) {
                    const idx = siblings.indexOf(node) + 1;
                    selector += `:nth-of-type(${idx})`;
                }
                path = selector + (path ? ' > ' + path : '');
                node = node.parentElement;
            }
            return path || el.tagName.toLowerCase();
        }

        // ── Helper: is element visible and enabled ────────────────────────
        function isInteractive(el) {
            if (el.type === 'hidden') return false;
            if (el.disabled) return false;
            const style = window.getComputedStyle(el);
            if (style.display === 'none' || style.visibility === 'hidden') return false;
            return true;
        }

        // ── TEXT / EMAIL / TEL / NUMBER / DATE inputs ─────────────────────
        const textInputs = document.querySelectorAll(
            'input[type="text"], input[type="email"], input[type="tel"], ' +
            'input[type="number"], input[type="date"], input[type="url"], ' +
            'input:not([type])'
        );
        for (const el of textInputs) {
            if (!isInteractive(el)) continue;
            results.push({
                label: getLabel(el),
                type: el.type || 'text',
                selector: getSelector(el),
                required: el.required || el.getAttribute('aria-required') === 'true',
                options: [],
                placeholder: el.placeholder || ''
            });
        }

        // ── TEXTAREA ──────────────────────────────────────────────────────
        const textareas = document.querySelectorAll('textarea');
        for (const el of textareas) {
            if (!isInteractive(el)) continue;
            results.push({
                label: getLabel(el),
                type: 'textarea',
                selector: getSelector(el),
                required: el.required || el.getAttribute('aria-required') === 'true',
                options: [],
                placeholder: el.placeholder || ''
            });
        }

        // ── SELECT (dropdown) ─────────────────────────────────────────────
        const selects = document.querySelectorAll('select');
        for (const el of selects) {
            if (!isInteractive(el)) continue;
            const options = Array.from(el.options)
                .map(o => o.text.trim())
                .filter(t => t && t !== '-- Select --' && t !== 'Select...');
            results.push({
                label: getLabel(el),
                type: 'select',
                selector: getSelector(el),
                required: el.required || el.getAttribute('aria-required') === 'true',
                options
            });
        }

        // ── RADIO buttons (group by name) ─────────────────────────────────
        const radios = document.querySelectorAll('input[type="radio"]');
        const radioGroups = {};
        for (const el of radios) {
            if (!isInteractive(el)) continue;
            const name = el.name || getLabel(el);
            if (!radioGroups[name]) radioGroups[name] = { el, options: [] };
            const label = getLabel(el);
            if (!radioGroups[name].options.includes(label))
                radioGroups[name].options.push(label);
        }
        for (const [name, group] of Object.entries(radioGroups)) {
            results.push({
                label: getLabel(group.el),
                type: 'radio',
                selector: `input[name="${name}"]`,
                required: group.el.required,
                options: group.options
            });
        }

        // ── CHECKBOX ──────────────────────────────────────────────────────
        const checkboxes = document.querySelectorAll('input[type="checkbox"]');
        for (const el of checkboxes) {
            if (!isInteractive(el)) continue;
            results.push({
                label: getLabel(el),
                type: 'checkbox',
                selector: getSelector(el),
                required: el.required,
                options: ['true', 'false']
            });
        }

        // ── FILE inputs ───────────────────────────────────────────────────
        const files = document.querySelectorAll('input[type="file"]');
        for (const el of files) {
            results.push({
                label: getLabel(el),
                type: 'file',
                selector: getSelector(el),
                required: el.required,
                options: []
            });
        }

        return results;
    });

    // De-duplicate by selector
    const seen = new Set();
    return fields.filter(f => {
        if (seen.has(f.selector)) return false;
        seen.add(f.selector);
        return true;
    });
}
