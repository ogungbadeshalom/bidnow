'use strict';

/**
 * Placeholder apply pipeline.
 *
 * v1 scaffold: no real Playwright yet. This walks the queued links one by one,
 * emits per-link status over the given emitter, and always "submits" successfully
 * after a short delay. The real Playwright pipeline will implement the same
 * runLinks(urls, onStatus) contract — swap it in here and the UI never changes.
 */

/**
 * @param {string[]} urls
 * @param {(update: import('../shared/ipc').LinkStatusUpdate) => void} onStatus
 */
async function runLinks(urls, onStatus) {
  for (const url of urls) {
    onStatus({ url, status: 'filling' });
    await delay(400); // placeholder for Playwright form-filling
    onStatus({ url, status: 'submitted' });
  }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Parse the textarea content into clean, deduplicated URLs. */
function parseLinks(text) {
  const seen = new Set();
  const out = [];
  for (const line of String(text).split(/\r?\n/)) {
    const url = line.trim();
    if (url && !seen.has(url)) {
      seen.add(url);
      out.push(url);
    }
  }
  return out;
}

module.exports = { runLinks, parseLinks };
