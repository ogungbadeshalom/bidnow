'use strict';

/**
 * Recover the fields the AI agent filled from its own final report.
 *
 * Issue #74: browser-use 1.x removed the 0.x action history, so the sidecar's
 * action-based extraction returns `filled: []` on every real 1.x run. The
 * task prompt (sidecar/browser_use_agent.py build_task) makes the agent
 * report what it filled and audit unfilled required fields before stopping,
 * so the report is the source of truth the pipeline can fall back to.
 *
 * Recognizes the report shapes the prompt asks for, e.g.:
 *   FILLED FIELDS:
 *   - First Name*: "San"
 *   - Email*: san@example.com
 *   Unfilled required fields: none
 */

/** Parse one "- Label*: value" / "- Label: value" bullet from the report. */
function parseFilledBullet(line) {
  const bullet = /^\s*[-*•]\s+(.+)$/.exec(line);
  if (!bullet) return null;
  const entry = bullet[1];
  // label[ (*|:)* ] delimiter [ "value" | value ]
  const split = /^(.+?)\s*(?:\*|\()?\s*[:=]\s*(.+)$/.exec(entry);
  if (!split) return null;
  const label = split[1].replace(/[*:()\s]+$/, '').trim();
  let value = split[2].trim();
  if (!label || !value) return null;
  // strip wrapping quotes
  const quoted = /^"(.*)"|^'(.*)'$/.exec(value);
  if (quoted) value = quoted[1] || quoted[2];
  if (!value) return null;
  return { label, value };
}

/**
 * @param {string} notes - the agent's final report text
 * @returns {Array<{ label: string, value: string }>}
 */
function extractFilledFromReport(notes) {
  const text = typeof notes === 'string' ? notes : '';
  if (!text) return [];
  const filled = [];
  let inFilledSection = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^filled\s+fields?\s*:/i.test(line)) {
      inFilledSection = true;
      continue;
    }
    // a new section ends the filled-fields list
    if (inFilledSection && /^[A-Z][^:]*:/.test(line) && !/^\s*[-*•]/.test(rawLine)) {
      inFilledSection = false;
      continue;
    }
    if (inFilledSection) {
      const entry = parseFilledBullet(line);
      if (entry) filled.push(entry);
    }
  }
  return filled;
}

module.exports = { extractFilledFromReport };
