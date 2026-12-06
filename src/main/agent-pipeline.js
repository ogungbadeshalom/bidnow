'use strict';

/**
 * AI-agent pipeline mode: per link, hand the browser work to the Python
 * browser-use sidecar (see sidecar/browser_use_agent.py). The sidecar opens
 * a headed browser, fills the application form from the profile, uploads the
 * resume, and STOPS BEFORE the final submit — per VISION.md the user always
 * clicks submit themselves in AI mode.
 *
 * Contract is identical to pipeline.js runLinks: same statuses over the same
 * onStatus callback; one bad link never kills the run. Failures land in
 * needs-attention (sidecar ran but could not finish) or failed (sidecar
 * could not run at all), never a thrown error.
 */

const { runSidecar } = require('./agent-sidecar');

/**
 * @param {string[]} urls
 * @param {(update: import('../shared/ipc').LinkStatusUpdate) => void} onStatus
 * @param {Object} opts
 * @param {import('../shared/ipc').Profile} [opts.profile]
 * @param {import('./run-log').RunLog} [opts.runLog]
 * @param {{ pythonPath?: string, runImpl?: typeof runSidecar }} [opts.sidecar]
 */
async function runAgentLinks(urls, onStatus, opts = {}) {
  const profile = opts.profile || {};
  const runLog = opts.runLog;
  const log = (m) => { runLog && runLog.write(m); };
  const runImpl = (opts.sidecar && opts.sidecar.runImpl) || runSidecar;

  for (const url of urls) {
    onStatus({ url, status: 'filling' });
    try {
      const result = await runImpl(
        {
          url,
          profile,
          resumePath: profile.resumePath || undefined,
          llm: profile.llm || undefined,
        },
        { pythonPath: opts.sidecar && opts.sidecar.pythonPath, log }
      );

      if (!result.ok) {
        // sidecar could not complete (crash, timeout, LLM failure): the
        // browser may still be open — the user finishes that link manually
        const reason = `AI agent failed: ${result.error || 'unknown sidecar error'}`;
        log(`[needs-attention] ${url} - ${reason}`);
        onStatus({ url, status: 'needs-attention', reason });
        continue;
      }

      const filledCount = (result.filled || []).length;
      const parts = [];
      if (filledCount > 0) parts.push(`filled ${filledCount} field(s)`);
      if (result.notes) parts.push(result.notes);
      log(`[agent] ${url} - ${parts.join(' — ') || 'finished'}`);
      // VISION.md: the agent never clicks the final submit — the user
      // reviews the filled form and submits. Reported as needs-attention
      // with the filled state so the UI pauses for them.
      onStatus({
        url,
        status: 'needs-attention',
        reason: parts.length > 0
          ? `AI agent filled the form (${parts.join(' — ')}). Review and click Submit in the open browser window, then Resume.`
          : 'AI agent could not find or fill the form. Do it manually in the open browser window, then click Resume.',
      });
    } catch (err) {
      // defensive: the sidecar bridge already resolves instead of throwing,
      // but one bad link must never kill the run even if that changes
      const reason = `unexpected agent error: ${err && err.message ? err.message : String(err)}`;
      log(`[failed] ${url} - ${reason}`);
      onStatus({ url, status: 'failed', reason });
    }
  }
}

module.exports = { runAgentLinks };
