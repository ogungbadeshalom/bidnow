'use strict';

const { contextBridge, ipcRenderer } = require('electron');
const { IPC } = require('../shared/ipc');

/**
 * Typed IPC bridge. The renderer sees only this `bidnow` API — no ipcRenderer,
 * no node. Channel names come exclusively from src/shared/ipc.js so the IPC
 * surface stays auditable in one place (protected area — keep minimal).
 */
contextBridge.exposeInMainWorld('bidnow', {
  /** @returns {Promise<import('../shared/ipc').Profile>} */
  getProfile: () => ipcRenderer.invoke(IPC.PROFILE_GET),

  /** @param {import('../shared/ipc').Profile} profile @returns {Promise<import('../shared/ipc').Profile>} */
  saveProfile: (profile) => ipcRenderer.invoke(IPC.PROFILE_SAVE, profile),

  /** @param {string} text textarea content, one link per line
   *  @param {'deterministic'|'ai'} [mode] 'ai' uses the browser-use agent sidecar */
  applyNow: (text, mode) => ipcRenderer.invoke(IPC.APPLY_RUN, { text, mode }),

  /** Resume the paused run after handling a needs-attention link manually. */
  resumeApply: () => ipcRenderer.invoke(IPC.APPLY_RESUME),

  /** Cancel the running apply batch: remaining links are failed, the current link finishes. */
  cancelApply: () => ipcRenderer.invoke(IPC.APPLY_CANCEL),

  /** @returns {Promise<string>} full run log */
  getRunLog: () => ipcRenderer.invoke(IPC.LOG_GET),

  /**
   * Parse a resume file (PDF/DOCX/TXT) into profile fields in main.
   * Never throws; on failure the result carries an `error` message.
   * @param {string} filePath path of the resume chosen by the user
   * @returns {Promise<{ fullName: string, email: string, phone: string,
   *   location: string, experienceSummary: string, skills: string[], error?: string }>}
   */
  parseResume: (filePath) => ipcRenderer.invoke(IPC.RESUME_PARSE, filePath),

  /**
   * One cheap LLM connectivity test. Settings (incl. API key) go to main;
   * the renderer never holds the key after saving the profile.
   * @param {{ baseUrl: string, apiKey: string, model: string }} settings
   * @returns {Promise<{ ok: boolean, error?: string }>}
   */
  testLlm: (settings) => ipcRenderer.invoke(IPC.LLM_TEST, settings),

  /**
   * Open the native resume file picker. Resolves to the absolute path of the
   * chosen file, or null when the dialog was cancelled.
   * @returns {Promise<string|null>}
   */
  pickResume: () => ipcRenderer.invoke(IPC.RESUME_PICK),

  /**
   * Parse the resume at the given absolute path into profile fields.
   * Malformed/missing files resolve to an all-empty ParsedResume, never reject.
   * @param {string} filePath
   * @returns {Promise<import('../shared/ipc').ParsedResume>}
   */
  parseResume: (filePath) => ipcRenderer.invoke(IPC.RESUME_PARSE, filePath),

  /**
   * Subscribe to per-link status updates.
   * @param {(update: import('../shared/ipc').LinkStatusUpdate) => void} cb
   * @returns {() => void} unsubscribe
   */
  onApplyStatus: (cb) => {
    const handler = (_event, update) => cb(update);
    ipcRenderer.on(IPC.APPLY_STATUS, handler);
    return () => ipcRenderer.removeListener(IPC.APPLY_STATUS, handler);
  },
});
