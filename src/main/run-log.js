'use strict';

/**
 * Run log: every apply run appends timestamped lines to run.log in userData.
 */

const fs = require('fs');
const path = require('path');

class RunLog {
  constructor(dir) {
    this.file = path.join(dir, 'run.log');
  }

  /**
   * Append a line. Never throws to the caller.
   * @param {string} message
   */
  write(message) {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.appendFileSync(this.file, `[${new Date().toISOString()}] ${message}\n`, 'utf8');
    } catch {
      // logging must never break the run
    }
  }

  /**
   * @returns {string} full log contents ('' if missing)
   */
  read() {
    try {
      return fs.readFileSync(this.file, 'utf8');
    } catch {
      return '';
    }
  }
}

module.exports = { RunLog };
