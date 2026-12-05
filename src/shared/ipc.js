'use strict';

/**
 * Typed IPC channel contract between renderer and main.
 * The renderer must only ever call these channels via the `bidnow` bridge.
 *
 * @typedef {'profile:get'|'profile:save'|'apply:run'|'apply:resume'|'log:get'|'llm:test'|'resume:pick'|'resume:parse'} IpcInvokeChannel
 * @typedef {'apply:status'} IpcEventChannel
 *
 * Profile JSON schema (stable public API — see VISION.md):
 * @typedef {Object} Profile
 * @property {string} fullName
 * @property {string} email
 * @property {string} phone
 * @property {string} location
 * @property {string} resumePath
 * @property {string} linkedinUrl
 * @property {string} portfolioUrl
 * @property {string} coverLetter
 * @property {Record<string, string>} customAnswers
 * @property {{ baseUrl: string, apiKey: string, model: string }} [llm]
 *   LLM settings. The API key never leaves this device: it lives in the
 *   local profile JSON and is only used by main-process LLM calls.
 */

/**
 * Result of parsing a resume file (see issue #11 / resume-parser module).
 * Only fields actually found are set; missing ones are '' / [], and a
 * malformed file yields all-empty fields rather than a thrown error.
 * @typedef {Object} ParsedResume
 * @property {string} fullName
 * @property {string} email
 * @property {string} phone
 * @property {string} location
 * @property {string} experienceSummary
 * @property {string[]} skills
 */

/**
 * Count the non-empty fields of a ParsedResume, for the renderer's
 * "Parsed N fields from resume" confirmation. A skills array counts as one
 * field when it has at least one entry. Returns 0 for an all-empty result.
 * Kept here (shared) so main and renderer agree on the definition of "N".
 * @param {ParsedResume} parsed
 * @returns {number}
 */
function countParsedFields(parsed) {
  if (!parsed || typeof parsed !== 'object') return 0;
  const scalarFields = ['fullName', 'email', 'phone', 'location', 'experienceSummary'];
  let count = 0;
  for (const field of scalarFields) {
    if (typeof parsed[field] === 'string' && parsed[field].trim() !== '') count += 1;
  }
  if (Array.isArray(parsed.skills) && parsed.skills.length > 0) count += 1;
  return count;
}

const IPC = Object.freeze({
  // invoke channels (renderer -> main, request/response)
  PROFILE_GET: 'profile:get',
  PROFILE_SAVE: 'profile:save',
  APPLY_RUN: 'apply:run',
  APPLY_RESUME: 'apply:resume',
  LOG_GET: 'log:get',
  LLM_TEST: 'llm:test',
  RESUME_PICK: 'resume:pick',
  RESUME_PARSE: 'resume:parse',
  // event channels (main -> renderer, push)
  APPLY_STATUS: 'apply:status',
});

/**
 * @typedef {Object} LinkStatusUpdate
 * @property {string} url
 * @property {'queued'|'filling'|'submitted'|'failed'|'needs-attention'} status
 * @property {string} [reason]
 */

// CommonJS export for main/preload/tests; also expose the helpers for the
// plain-script renderer (no bundler). Both guards keep either environment happy.
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { IPC, countParsedFields };
}
// eslint-disable-next-line no-undef
if (typeof window !== 'undefined' && !window.countParsedFields) {
  // eslint-disable-next-line no-undef
  window.countParsedFields = countParsedFields;
}
