'use strict';

/**
 * Shared JSDoc typedef holder for Field objects (see field-mapping.js).
 * Kept as a tiny module so tests can import the type contract too.
 */

/** Field descriptor extracted from a page form.
 * @typedef {Object} Field
 * @property {string} id
 * @property {string} type
 * @property {string} label
 * @property {string} placeholder
 * @property {string} name
 * @property {boolean} required
 * @property {boolean} visible
 */

const Field = {}; // type-only module
module.exports = { Field };
