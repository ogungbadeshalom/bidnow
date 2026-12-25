'use strict';

/* global document, window, CSS */
// isApplicationFormDocument is serialized into the browser frame by
// frame.evaluate — browser globals by design, never Node scope.

/**
 * Self-contained form probe: decides whether the current document looks like
 * a job application form. Must stay dependency-free — Playwright serializes
 * this function and runs it inside the browser frame via frame.evaluate(fn),
 * which passes NO arguments, so it must use the global `document` (no
 * parameters) and nothing from Node scope.
 *
 * Issue #33: a single labeled email-ish input (e.g. Stripe careers pages'
 * "Enter work email" talent-pool form, present on BOTH the listing page and
 * the /careers/apply page) is NOT an application form. Treating it as one
 * made the pipeline stop at the top page and never click "Apply now" / enter
 * the Greenhouse iframe. A real application form always has at least two
 * labeled fields (name + email at minimum).
 *
 * @returns {boolean} true when this document holds an application form
 */
function isApplicationFormDocument() {
  function visible(el) {
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    const st = window.getComputedStyle(el);
    return st.display !== 'none' && st.visibility !== 'hidden';
  }
  const inputs = [...document.querySelectorAll('input, textarea')].filter(
    (el) => el.getAttribute('type') !== 'hidden' && visible(el)
  );
  const named = inputs.filter((el) => {
    const id = el.id || el.name;
    if (id && document.querySelector(`label[for="${CSS.escape(id)}"]`)) return true;
    return Boolean(el.closest('label') || el.getAttribute('aria-label'));
  });
  return named.length >= 2;
}

module.exports = { isApplicationFormDocument };
