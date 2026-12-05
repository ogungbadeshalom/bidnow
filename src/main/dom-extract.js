'use strict';

/**
 * DOM extraction: turns page HTML into Field[] for the mapper.
 * Runs in the main process using a lightweight parse (no jsdom needed —
 * the pipeline can also extract via page.evaluate; this module is the
 * shared Field contract + a server-side extractor used by tests and
 * by the LLM question flow).
 */

const { Field } = require('./field-types');

/**
 * Extract form fields from an HTML string using a regex-lite DOM walk.
 * This is intentionally simple: it handles the common structures of
 * Greenhouse / Lever / Ashby forms (label[for] + input, aria-label, name/placeholder).
 * The live pipeline extracts fields via page.evaluate with the same output shape.
 * @param {string} html
 * @returns {import('./field-mapping').Field[]}
 */
function extractFields(html) {
  const fields = [];
  const labelFor = new Map();
  for (const m of html.matchAll(/<label[^>]*for="([^"]+)"[^>]*>([\s\S]*?)<\/label>/gi)) {
    labelFor.set(m[1], stripTags(m[2]));
  }
  for (const m of html.matchAll(/<(input|textarea|select)\b([^>]*)>/gi)) {
    const tag = m[1].toLowerCase();
    const attrs = parseAttrs(m[2]);
    const id = attrs.id || attrs.name || `field_${fields.length}`;
    const type = tag === 'textarea' ? 'textarea' : tag === 'select' ? 'select' : (attrs.type || 'text').toLowerCase();
    if (type === 'hidden' || type === 'submit' || type === 'button') continue;
    fields.push({
      id,
      type,
      label: labelFor.get(id) || attrs['aria-label'] || '',
      placeholder: attrs.placeholder || '',
      name: [attrs.name, attrs['aria-label'], attrs.autocomplete, attrs.id].filter(Boolean).join(' '),
      required: attrs.required != null || attrs['aria-required'] === 'true',
      visible: attrs.style ? !/display:\s*none|visibility:\s*hidden/.test(attrs.style) : true,
    });
  }
  return fields;
}

/**
 * Return the innerHTML of the first <form> (for logging/LLM context), or whole HTML.
 * @param {string} html
 */
function extractFormHtml(html) {
  const m = html.match(/<form\b[\s\S]*<\/form>/i);
  return m ? m[0] : html;
}

function parseAttrs(s) {
  const out = {};
  for (const m of String(s).matchAll(/([a-zA-Z0-9_:.-]+)="([^"]*)"/g)) out[m[1]] = m[2];
  return out;
}

function stripTags(s) {
  return String(s).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').replace(/\*/g, '').trim();
}

module.exports = { extractFields, extractFormHtml, Field: Field };
