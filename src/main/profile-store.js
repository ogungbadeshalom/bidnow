'use strict';

/**
 * Profile store: plain JSON file in Electron userData (or a injected dir for tests).
 * Main process owns all file I/O.
 */

const fs = require('fs');
const path = require('path');

/** @returns {import('../shared/ipc').Profile} */
function defaultProfile() {
  return {
    fullName: '',
    email: '',
    phone: '',
    location: '',
    resumePath: '',
    linkedinUrl: '',
    portfolioUrl: '',
    coverLetter: '',
    customAnswers: {},
    // US standard demographic / self-identification answers. Filled by the
    // user in Profile Data; sent to the LLM so demographic form questions
    // ("U.S. Standard Demographic Questions" sections) can be answered.
    demographics: {},
    // Standard answers (issue #60): facts for the questions that appear on
    // virtually every job application. Keyed by standard-answers.js keys;
    // filled by the user in Profile Data > Standard Answers.
    standardAnswers: {},
    // LLM settings: the API key stays in this local JSON, on device only.
    llm: { baseUrl: 'https://freeinference.org/v1', apiKey: '', model: 'deepseek-v4-flash' },
  };
}

class ProfileStore {
  /**
   * @param {string} dir directory holding profile.json
   */
  constructor(dir) {
    this.file = path.join(dir, 'profile.json');
  }

  /**
   * Load profile, merging over defaults so new fields appear on old files.
   * Corrupt or missing file -> defaults (never throws to the renderer).
   * @returns {import('../shared/ipc').Profile}
   */
  load() {
    let raw = {};
    try {
      raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) raw = {};
    } catch {
      raw = {};
    }
    return {
      ...defaultProfile(),
      ...raw,
      customAnswers: { ...(raw.customAnswers || {}) },
      demographics: { ...(raw.demographics || {}) },
      standardAnswers: { ...(raw.standardAnswers || {}) },
      llm: { ...defaultProfile().llm, ...(raw.llm || {}) },
    };
  }

  /**
   * Persist profile. Writes atomically (tmp + rename) so a crash mid-write
   * cannot corrupt the file.
   * @param {Partial<import('../shared/ipc').Profile>} profile
   * @returns {import('../shared/ipc').Profile} the saved profile
   */
  save(profile) {
    const merged = { ...this.load(), ...profile, customAnswers: { ...(profile.customAnswers || {}) }, demographics: { ...(profile.demographics || {}) }, standardAnswers: { ...(profile.standardAnswers || {}) } };
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(merged, null, 2), 'utf8');
    fs.renameSync(tmp, this.file);
    return merged;
  }
}

module.exports = { ProfileStore, defaultProfile };
