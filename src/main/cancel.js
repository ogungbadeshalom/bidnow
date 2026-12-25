'use strict';

/**
 * Shared cancel semantics for both apply runners (issue #89). A Cancel click
 * must not only fail remaining links between runs — it must also unblock a
 * run paused at needs-attention: index.js wakes the pending pause and each
 * runner finalizes the paused link here, so the run always ends.
 */

const CANCEL_REASON = 'cancelled — apply run cancelled by user';

/**
 * True when a needs-attention pause was woken by Cancel instead of Resume:
 * the paused link is finalized as failed-cancelled (its page or sidecar
 * browser is closed by the caller) and the runner must stop here — never
 * continue filling or submitting the link, never move on to the next one
 * without the usual between-links cancel check.
 * @param {{ cancelled: boolean }} [cancel] shared cancel flag
 * @param {string} url
 * @param {(update: { url: string, status: string, reason?: string }) => void} onStatus
 * @param {(m: string) => void} log
 * @returns {boolean} true when the pause was woken by Cancel
 */
function cancelledAfterPause(cancel, url, onStatus, log) {
  if (!cancel || !cancel.cancelled) return false;
  log(`[failed] ${url} - ${CANCEL_REASON}`);
  onStatus({ url, status: 'failed', reason: CANCEL_REASON });
  return true;
}

module.exports = { CANCEL_REASON, cancelledAfterPause };
