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

module.exports = { IPC };
