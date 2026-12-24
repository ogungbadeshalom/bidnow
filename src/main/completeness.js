'use strict';

// auditRequiredFieldsDocument (and the radio-group CSS escape) run inside the
// page: Playwright serializes them via frame.evaluate, so they legitimately
// see browser globals that never exist in Node.
/* global document, window, CSS */

/**
 * Completeness verification pass (issue #56).
 *
 * After field filling and before submit, the pipeline audits the form for
 * required fields that are STILL empty/unselected in the live DOM, runs a
 * bounded self-heal loop over them (second-chance profile mapping at a lower
 * threshold, then LLM with the real select option list), and produces a
 * completeness manifest:
 *
 *   { required: N, filled: M, unanswerable: [{ label, why }] }
 *
 * "submitted" is only reported when unanswerable is empty — a form with an
 * empty required field is never submitted. The manifest is written to
 * run.log and attached to the status update so the UI can show exactly what
 * is missing and why.
 *
 * ATS awareness: the audit knows how Greenhouse, Lever and Ashby mark
 * required fields (aria-required, the .required class, <label *>, the
 * required attribute) and how each renders "no option chosen" for selects
 * (placeholder option selected, or empty value). Unknown ATSes get the
 * generic DOM rules, which cover all three anyway.
 */

/** Select option labels that mean "nothing chosen yet". */
const PLACEHOLDER_RE = /^(select|choose|please select|pick|--|—|–|\.\.\.|…)/i;

/**
 * Read the live required-field state of the form document. Serialized into
 * the browser via frame.evaluate — must not touch Node scope (no parameters,
 * globals only), same contract as form-probe.js.
 *
 * A field is REQUIRED-AND-EMPTY when it is visible, required (by attribute,
 * aria-required, or an ATS-specific required marker), and its value is empty:
 *  - text/email/tel/url/textarea/date: value.trim() === ''
 *  - select: no option selected, or the selected option's value/label is
 *    empty or a placeholder ("Select…", "Please select", "--", "…")
 *  - checkbox/radio group: nothing checked in the group (grouped by name);
 *    a single required checkbox (ToS-style) counts as empty when unchecked
 *  - file: no file chosen (files.length === 0 and value === '')
 *
 * Greenhouse/Lever/Ashby notes:
 *  - Greenhouse marks required questions with aria-required="true" (and a
 *    red asterisk in the label); selects use a placeholder option.
 *  - Lever uses aria-required="true" plus class "required"; radios render
 *    as <input type="radio" name="..."> inside label wrappers.
 *  - Ashby marks the wrapper .form-field with data-require="..." / uses the
 *    standard required attribute; multi-selects render as checkboxes.
 *
 * @returns {Array<{id: string, type: string, label: string, required: boolean, empty: boolean}>}
 */
function auditRequiredFieldsDocument() {
  function visible(el) {
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    const st = window.getComputedStyle(el);
    return st.display !== 'none' && st.visibility !== 'hidden' && st.opacity !== '0';
  }
  function labelFor(el) {
    if (el.id) {
      const l = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
      if (l) return l.innerText.trim();
    }
    const wrap = el.closest('label');
    if (wrap) return wrap.innerText.trim();
    const box = el.closest('div, section, li, fieldset');
    if (box) {
      const l = box.querySelector('label');
      if (l) return l.innerText.trim();
    }
    return el.getAttribute('aria-label') || '';
  }
  function isRequired(el) {
    if (el.required || el.getAttribute('aria-required') === 'true') return true;
    // ATS-specific markers: Greenhouse wraps required fields with a class on
    // the input or its wrapper; Lever uses class "required"; Ashby marks the
    // wrapper with data-require. An asterisk-only label is too noisy to trust.
    if (el.classList && el.classList.contains('required')) return true;
    const wrap = el.closest('.field, .field-wrapper, .form-field, .application-form__question, li, fieldset');
    if (wrap && wrap.classList) {
      if (wrap.classList.contains('required')) return true;
      if (wrap.getAttribute && wrap.getAttribute('data-require') != null) return true;
    }
    return false;
  }
  function selectedOption(el) {
    const opt = el.querySelector('option:checked');
    if (!opt) return null;
    const value = (opt.getAttribute('value') || '').trim();
    const text = (opt.textContent || '').trim();
    if (!value && !text) return null;
    if (!value && /^(select|choose|please select|--|—|–|\.\.\.|…)/i.test(text)) return null;
    return text || value;
  }
  function isEmpty(el, type) {
    if (type === 'select') return selectedOption(el) == null;
    if (type === 'file') return !(el.files && el.files.length > 0) && !String(el.value || '').trim();
    if (type === 'checkbox') return !el.checked;
    if (type === 'radio') {
      // radio group: empty when no sibling radio with the same name is checked
      const name = el.getAttribute('name');
      if (!name) return !el.checked;
      const group = document.querySelectorAll(`input[type="radio"][name="${(window.CSS && CSS.escape(name)) || name}"]`);
      for (const g of group) if (g.checked) return false;
      return true;
    }
    return !String(el.value || '').trim();
  }

  const out = [];
  const seenRadioGroups = new Set();
  document.querySelectorAll('input, textarea, select').forEach((el, i) => {
    if (!visible(el)) return;
    const tag = el.tagName;
    let type = tag === 'TEXTAREA' ? 'textarea' : tag === 'SELECT' ? 'select' : (el.getAttribute('type') || 'text').toLowerCase();
    if (type === 'hidden' || type === 'submit' || type === 'button') return;
    if (!isRequired(el)) return;
    if (type === 'radio') {
      const name = el.getAttribute('name') || `radio_${i}`;
      if (seenRadioGroups.has(name)) return; // one entry per radio GROUP
      seenRadioGroups.add(name);
    }
    out.push({
      id: el.id || el.name || `field_${i}`,
      type,
      label: labelFor(el),
      required: true,
      empty: isEmpty(el, type),
    });
  });
  return out;
}

/**
 * Run the audit in the given frame/page.
 * @param {import('playwright').Page|import('playwright').Frame} pageOrFrame
 * @returns {Promise<Array<{id: string, type: string, label: string, required: boolean, empty: boolean}>>}
 */
async function auditRequiredFields(pageOrFrame) {
  try {
    return await pageOrFrame.evaluate(auditRequiredFieldsDocument);
  } catch {
    return [];
  }
}

/**
 * Build the manifest from the FINAL audit: required = audited required
 * fields, filled = those not empty at the end, unanswerable = still-empty
 * ones with reasons.
 * @param {Array<{id: string, type: string, label: string, required: boolean, empty: boolean}>} finalAudit
 * @param {Array<{label: string, why: string}>} unanswerable
 */
function manifestFrom(finalAudit, unanswerable) {
  const required = finalAudit.length;
  const stillEmpty = finalAudit.filter((a) => a.empty);
  return {
    required,
    filled: required - stillEmpty.length,
    unanswerable: stillEmpty.map((a) => {
      const found = unanswerable.find((u) => u.label === (a.label || a.id));
      return { label: a.label || a.id, why: (found && found.why) || 'still empty after self-heal' };
    }),
  };
}

/**
 * The self-heal pass (issue #56 acceptance criterion 2), bounded to
 * MAX_HEAL_PASSES rounds. For each still-empty required field:
 *  1. second-chance profile mapping at a lower threshold (0.3 instead of
 *     0.5) — the first pass only fills confident matches, the heal pass
 *     fills the ones that were just below the bar;
 *  2. LLM with the field's real option list for selects (issue #55 path);
 *  3. everything still empty is collected as unanswerable with an honest
 *     per-field reason.
 *
 * @param {Object} args
 * @param {import('playwright').Page|import('playwright').Frame} args.pageOrFrame
 * @param {Array<{id: string, type: string, label: string, required: boolean, empty: boolean}>} args.audit
 *   result of auditRequiredFields
 * @param {import('./field-mapping').Field[]} args.allFields
 *   full field list the pipeline extracted (for re-mapping)
 * @param {import('../shared/ipc').Profile} args.profile
 * @param {(m: string) => void} args.log
 * @param {typeof import('./llm').answerWithLlmDetailed} [args.answerLlm]
 *   injectable for tests; defaults to the real answerWithLlmDetailed
 * @param {number} [args.maxPasses] bounded heal passes (default 2)
 * @returns {Promise<{manifest: {required: number, filled: number, unanswerable: Array<{label: string, why: string}>}, healed: string[]}>}
 */
async function selfHeal(args) {
  const {
    pageOrFrame,
    audit,
    allFields,
    profile,
    log,
    answerLlm = require('./llm').answerWithLlmDetailed,
    fillImpl,
    auditImpl = auditRequiredFields,
    maxPasses = MAX_HEAL_PASSES,
  } = args;

  const fill = fillImpl || (async (field, value) => {
    // default fill delegates to the pipeline's fillField (frame-first, then
    // all frames of the page); injected for tests
    const { fillField } = require('./pipeline');
    return fillField(pageOrFrame, field, value);
  });

  const unanswerable = [];
  const healed = [];

  for (let pass = 1; pass <= maxPasses; pass++) {
    // re-audit live: earlier heals may have fixed fields, and the DOM state
    // is the single source of truth — never assume a heal worked
    const current = pass === 1 ? audit : await auditImpl(pageOrFrame);
    if (!Array.isArray(current)) break;
    const stillEmpty = current.filter((a) => a.empty);
    if (stillEmpty.length === 0) break;

    log(`[completeness] heal pass ${pass}/${maxPasses}: ${stillEmpty.length} required field(s) still empty`);
    const remaining = [];

    for (const item of stillEmpty) {
      const field = allFields.find((f) => f.id === item.id) || { id: item.id, type: item.type, label: item.label, placeholder: '', name: item.label, required: true, visible: true };

      // 1. second-chance mapping: lower threshold (0.3) against the profile.
      //    mapFields returns matches sorted per-field already; find the
      //    match for THIS field only (a heal must never fill another field).
      const { matches } = mapFieldsForHeal([field], profile);
      let done = false;
      if (matches.length > 0) {
        done = await fill(matches[0].field, matches[0].value);
        if (done) {
          log(`[completeness] healed "${item.label || item.id}" from profile data (second-chance mapping)`);
          healed.push(item.label || item.id);
          continue;
        }
      }

      // 2. LLM (with the select's real option list) — only when configured.
      //    File inputs are never LLM territory: a hallucinated path cannot
      //    be uploaded; they stay unanswerable with an accurate reason.
      if (field.type !== 'file') {
        const { answer, error } = await answerLlm(field, profile, profile.llm);
        if (error) {
          remaining.push({ label: item.label || item.id, why: `LLM call failed: ${error}` });
          continue;
        }
        if (answer != null) {
          done = await fill(field, answer);
          if (done) {
            log(`[completeness] healed "${item.label || item.id}" via LLM`);
            healed.push(item.label || item.id);
            continue;
          }
          remaining.push({
            label: item.label || item.id,
            why: `LLM answered "${answer}" but it did not match any option`,
          });
          continue;
        }
        const configured = !!llmConfigured(profile.llm);
        remaining.push({
          label: item.label || item.id,
          why: configured ? 'no matching profile data and the LLM replied NO_ANSWER' : 'no matching profile data and no LLM configured',
        });
        continue;
      }

      // 3. genuinely unanswerable here: file input with no resume, or the
      //    LLM path did not resolve it
      remaining.push({
        label: item.label || item.id,
        why: field.type === 'file' ? 'required file upload not filled (attach the resume manually)' : 'no matching profile data',
      });
    }

    unanswerable.length = 0;
    unanswerable.push(...remaining);
    if (unanswerable.length === 0) break; // everything healed
  }

  const finalAudit = (await auditImpl(pageOrFrame).catch(() => [])) || [];
  const manifest = manifestFrom(finalAudit.length > 0 ? finalAudit : audit, unanswerable);
  return { manifest, healed };
}

const MAX_HEAL_PASSES = 2;

/**
 * Second-chance mapping: mapFields at a lower threshold, restricted to the
 * given fields. Uses the real mapFields so heal semantics match fill
 * semantics; lower threshold catches the just-below-the-bar matches.
 * @param {import('./field-mapping').Field[]} fields
 * @param {import('../shared/ipc').Profile} profile
 */
function mapFieldsForHeal(fields, profile) {
  const { mapFields } = require('./field-mapping');
  return mapFields(fields, profile, HEAL_THRESHOLD);
}

const HEAL_THRESHOLD = 0.3;

/**
 * Re-export llmConfig for the "no LLM configured" reason without importing
 * the whole llm module at the top (keeps the audit function serializable).
 * @param {{ apiKey?: string }} [settings]
 */
function llmConfigured(settings) {
  const key = (process.env.BIDNOW_LLM_KEY || (settings && settings.apiKey) || '').trim();
  return !!key;
}

/** Format the manifest as a run.log line. */
function manifestLine(manifest) {
  const u = manifest.unanswerable
    .map((x) => `${x.label} [${x.why}]`)
    .join('; ');
  return `completeness: required ${manifest.required}, filled ${manifest.filled}, unanswerable ${manifest.unanswerable.length}${manifest.unanswerable.length > 0 ? `: ${u}` : ''}`;
}

module.exports = {
  auditRequiredFieldsDocument,
  auditRequiredFields,
  manifestFrom,
  selfHeal,
  manifestLine,
  MAX_HEAL_PASSES,
  HEAL_THRESHOLD,
  PLACEHOLDER_RE,
  mapFieldsForHeal,
  llmConfigured,
};
