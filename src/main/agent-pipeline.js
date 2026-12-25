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
 * needs-attention (sidecar ran — `ran: true` — but could not finish; the
 * browser may still be open) or failed (sidecar could not run at all —
 * spawn failure, missing API key, invalid request, no output), never a
 * thrown error. Sidecar results predating the `ran` flag map to failed,
 * which matches their old error strings (they were all could-not-run).
 */

const { runSidecar } = require('./agent-sidecar');
const { extractFilledFromReport } = require('./filled-from-report');
const { CANCEL_REASON, cancelledAfterPause } = require('./cancel');

/**
 * issue #75/#111: the agent's full report lives in `result.notes` with no cut
 * (the completeness manifest can sit at its tail), but the one-line status
 * reason and the run.log summary line must stay readable — trim only what is
 * interpolated into them. `result.notes` itself is never trimmed: the manifest
 * fallback regex reads the full report, and the sidecar's stderr lines keep
 * flowing to run.log in full.
 */
function trimReportForLine(notes) {
  return String(notes).slice(0, 500);
}

/**
 * @param {string[]} urls
 * @param {(update: import('../shared/ipc').LinkStatusUpdate) => void} onStatus
 * @param {Object} opts
 * @param {import('../shared/ipc').Profile} [opts.profile]
 * @param {import('./run-log').RunLog} [opts.runLog]
 * @param {() => Promise<void>} [opts.waitForResume] resolves when the user
 *        clicks Resume (IPC), or immediately once the run is cancelled
 *        (issue #89); awaited after the sidecar fills a link, so the run does
 *        not move on (or close the sidecar's browser) until then
 * @param {{ cancelled: boolean }} [opts.cancel] shared cancel flag; the APPLY_RUN
 *        handler flips `cancelled` when the user clicks Cancel. Checked between
 *        links (remaining links are failed with a "cancelled" reason and the
 *        sidecar never starts) and polled inside runSidecar: on cancel mid-fill
 *        the in-flight sidecar's process tree is killed and that link is failed
 *        too — the browser does not keep running for minutes afterwards (issue #76).
 * @param {{ pythonPath?: string, runImpl?: typeof runSidecar }} [opts.sidecar]
 */
async function runAgentLinks(urls, onStatus, opts = {}) {
  const profile = opts.profile || {};
  const runLog = opts.runLog;
  const waitForResume = opts.waitForResume || (() => Promise.resolve());
  const log = (m) => { runLog && runLog.write(m); };
  const runImpl = (opts.sidecar && opts.sidecar.runImpl) || runSidecar;
  const cancel = opts.cancel || { cancelled: false };
  const cancelReason = CANCEL_REASON;

  for (const url of urls) {
    if (cancel.cancelled) {
      log(`[failed] ${url} - ${cancelReason}`);
      onStatus({ url, status: 'failed', reason: cancelReason });
      continue;
    }
    onStatus({ url, status: 'filling' });
    try {
      const result = await runImpl(
        {
          url,
          profile,
          resumePath: profile.resumePath || undefined,
          llm: profile.llm || undefined,
        },
        { pythonPath: opts.sidecar && opts.sidecar.pythonPath, log, cancel }
      );

      if (!result.ok) {
        // Distinguish sidecar-could-not-run (spawn failure, missing API key,
        // invalid request, no output — no browser ever opened) from
        // ran-but-could-not-finish (crash, timeout, LLM failure mid-run —
        // the browser may still be open). The reason must be honest about
        // whether there is a browser window to finish in.
        const reason = `AI agent failed: ${result.error || 'unknown sidecar error'}`;
        if (/cancelled by user/i.test(result.error || '')) {
          // issue #76: the user cancelled mid-fill and the sidecar (and its
          // browser) was already killed — nothing left to review, so this is a
          // plain failed, not a needs-attention pause
          log(`[failed] ${url} - cancelled — apply run cancelled by user`);
          onStatus({ url, status: 'failed', reason: 'cancelled — apply run cancelled by user' });
        } else if (result.ran) {
          log(`[needs-attention] ${url} - ${reason}`);
          onStatus({ url, status: 'needs-attention', reason });
          // browser may still be open — pause for manual review before
          // continuing to the next link. A Cancel click wakes the pause too
          // (issue #89): finalize this link as cancelled, never just move on.
          await waitForResume();
          if (cancelledAfterPause(cancel, url, onStatus, log)) continue;
        } else {
          log(`[failed] ${url} - ${reason}`);
          onStatus({ url, status: 'failed', reason });
        }
        continue;
      }

      // issue #74: browser-use 1.x removed the action history, so the sidecar
      // may return filled: [] even on a successful fill. Fall back to the
      // agent's own "FILLED FIELDS:" report in notes before claiming the
      // form could not be confirmed filled.
      const filledCount =
        (result.filled || []).length || extractFilledFromReport(result.notes || '').length;
      const parts = [];
      if (filledCount > 0) parts.push(`filled ${filledCount} field(s)`);
      // issue #75: the full report now lives in notes (no 500-char cut) —
      // keep the run.log line readable by trimming only here
      if (result.notes) parts.push(trimReportForLine(result.notes));
      log(`[agent] ${url} - ${parts.join(' — ') || 'finished'}`);
      // issue #56/#75: surface the agent's completeness audit so the user
      // sees exactly what is missing before they submit. Prefer the sidecar's
      // structured `unfilled_required` field; fall back to the notes regex
      // for older sidecars.
      const unfilledList = Array.isArray(result.unfilled_required)
        ? result.unfilled_required.join('; ')
        : (/unfilled required fields:?\s*(.+)/i.exec(result.notes || '') || [])[1]?.trim();
      const notNone = unfilledList && !/^none\b/i.test(unfilledList);
      const reason =
        filledCount > 0
          ? `AI agent filled ${filledCount} field(s)${result.notes ? ` — ${trimReportForLine(result.notes)}` : ''}. Review and click Submit in the open browser window, then Resume.`
          : 'AI agent could not confirm any filled fields. Check the form and fill anything missing in the open browser window, then click Resume.';
      if (notNone) {
        log(`[completeness] agent reports unfilled required fields: ${unfilledList}`);
      }
      onStatus({ url, status: 'needs-attention', reason });
      // issue #35: wait for the user's Resume before continuing — the sidecar
      // holds the browser open for this exact pause; after resume, tell the
      // sidecar it can close (it blocks on stdin until now). A Cancel click
      // wakes the pause too (issue #89): the browser is closed either way,
      // but a cancelled link is finalized as failed-cancelled instead of
      // continuing to the next link.
      await waitForResume();
      if (typeof result.done === 'function') await result.done();
      if (cancelledAfterPause(cancel, url, onStatus, log)) continue;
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
