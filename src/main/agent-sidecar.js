'use strict';

/**
 * Node-side bridge to the Python browser-use sidecar.
 *
 * The sidecar (sidecar/browser_use_agent.py) reads one JSON request object
 * from stdin and writes one JSON result object to stdout:
 *
 *   request:  { url, profile, resumePath?, llm: { baseUrl, apiKey, model } }
 *   result:   { ok: true,  filled: [{ label, value }], notes }
 *             { ok: false, error }
 *
 * On success (browser left open for the user) the sidecar keeps running until
 * stdin closes, so the resolved result carries a done() that closes stdin —
 * the pipeline calls it after the user clicks Resume (issue #35). Failure
 * results resolve immediately with no done() (nothing left to review).
 *
 * It is spawned per link with `python -I` from the venv the user set up.
 * LLM config (including the API key) is passed only via the sidecar's stdin —
 * it never appears in argv, logs, or error messages.
 */

const { spawn } = require('child_process');

/** Kill the sidecar's whole process tree — the sidecar spawns its own headed
 * Chromium, so killing only the Python process would orphan the browser. */
function killProcessTree(spawnImpl, child, log) {
  try {
    if (process.platform === 'win32') {
      if (!child.pid) return;
      spawnImpl('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      // negative pid kills the process group; requires the child to be a group leader
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* not a group leader or already gone */ }
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
    }
  } catch (err) {
    log(`[sidecar] tree kill failed: ${err && err.message ? err.message : String(err)}`);
  }
}
const path = require('path');

const SIDECAR_PATH = path.join(__dirname, '..', '..', 'sidecar', 'browser_use_agent.py');
const SIDECAR_TIMEOUT_MS = 10 * 60 * 1000; // LLM agents are slow; 10 min per link

/**
 * Spawn the sidecar for one link.
 * @param {{ url: string, profile: object, resumePath?: string, llm?: { baseUrl: string, apiKey: string, model: string } }} req
 * @param {{ pythonPath?: string, timeoutMs?: number, spawnImpl?: typeof spawn, log?: (m: string) => void }} [opts]
 * @returns {Promise<{ ok: boolean, filled?: Array<{ label: string, value: string }>, notes?: string, error?: string, done?: () => Promise<void> }>}
 */
function runSidecar(req, opts = {}) {
  const spawnImpl = opts.spawnImpl || spawn;
  const pythonPath = opts.pythonPath || process.env.BIDNOW_SIDECAR_PYTHON || 'python';
  const timeoutMs = opts.timeoutMs || SIDECAR_TIMEOUT_MS;
  const log = opts.log || (() => {});
  const cancel = opts.cancel || null;
  const pollMs = opts.pollMs || 500;

  return new Promise((resolve) => {
    let child;
    try {
      child = spawnImpl(pythonPath, ['-I', SIDECAR_PATH], { stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (err) {
      resolve({ ok: false, error: `sidecar spawn failed: ${err && err.message ? err.message : String(err)}` });
      return;
    }

    // issue #98: the default killImpl must be created inside the executor,
    // after `child` is assigned — defining it in the outer scope closed over a
    // `child` that did not exist there, so a real Cancel (production never
    // injects killImpl) crashed the main process with
    // `ReferenceError: child is not defined` instead of killing the sidecar.
    const killImpl = opts.killImpl || (() => killProcessTree(spawnImpl, child, log));

    let stdout = '';
    let stderr = '';
    let settled = false;
    let resultSeen = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (cancelTimer) clearInterval(cancelTimer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      log(`[sidecar] timeout after ${timeoutMs}ms — killing sidecar process tree`);
      killProcessTree(spawnImpl, child, log);
      finish({ ok: false, error: `sidecar timed out after ${Math.round(timeoutMs / 1000)}s` });
    }, timeoutMs);

    // issue #76: cancel mid-fill kills the in-flight sidecar (browser included)
    // instead of letting it run for minutes after the user asked to stop. The
    // result reports ran: true — a browser was open, so the pipeline should
    // land this in needs-attention, not plain failed.
    let cancelTimer = null;
    if (cancel) {
      cancelTimer = setInterval(() => {
        if (!cancel.cancelled) return;
        clearInterval(cancelTimer);
        cancelTimer = null;
        log('[sidecar] cancel requested — killing sidecar process tree');
        killImpl();
        finish({ ok: false, ran: true, error: 'sidecar cancelled by user' });
      }, pollMs);
      cancelTimer.unref && cancelTimer.unref();
    }

    // extract the result JSON from accumulated stdout, if present
    const parseResult = () => {
      const trimmed = stdout.trim();
      if (!trimmed) return null;
      // the result is the last JSON object on stdout; anything before it is noise
      let parsed = null;
      let start = trimmed.lastIndexOf('{');
      while (start >= 0 && !parsed) {
        try {
          parsed = JSON.parse(trimmed.slice(start));
        } catch {
          start = trimmed.lastIndexOf('{', start - 1);
        }
      }
      return parsed && typeof parsed === 'object' ? parsed : null;
    };

    child.stdout.on('data', (d) => {
      stdout += d;
      // resolve as soon as the result line arrives — the sidecar keeps the
      // browser open until stdin closes (issue #35), so we must not wait for
      // child exit. done() closes stdin once the user clicks Resume.
      if (resultSeen) return;
      const parsed = parseResult();
      if (parsed) {
        resultSeen = true;
        if (parsed.ok) {
          parsed.done = async () => {
            log('[sidecar] Resume clicked — closing sidecar (browser closes)');
            try { child.stdin.end(); } catch { /* already gone */ }
            await new Promise((res) => { child.once('close', res); });
          };
        }
        finish(parsed);
      }
    });
    child.stderr.on('data', (d) => {
      stderr += d;
      // stream sidecar progress lines to run.log (LLM actions, fills)
      for (const line of String(d).split(/\r?\n/)) {
        const t = line.trim();
        if (t) log(`[sidecar] ${t}`);
      }
    });
    child.on('error', (err) => {
      finish({ ok: false, error: `sidecar failed to start (is Python installed?): ${err && err.message ? err.message : String(err)}` });
    });
    child.on('close', (code) => {
      if (resultSeen) return; // already resolved; child exit after done() is expected
      const trimmed = stdout.trim();
      if (!trimmed) {
        finish({ ok: false, error: `sidecar produced no output (exit ${code})${stderr ? ` — ${stderr.slice(-300)}` : ''}` });
        return;
      }
      const parsed = parseResult();
      if (!parsed) {
        finish({ ok: false, error: `sidecar returned non-JSON output (exit ${code}): ${trimmed.slice(0, 300)}` });
        return;
      }
      finish(parsed);
    });

    child.stdin.on('error', () => { /* EPIPE when the sidecar dies early; close handler resolves */ });
    // stdin stays open after the request: the sidecar blocks on a second
    // readline once the browser is open, and done() ends stdin on Resume.
    // Failure paths exit the sidecar on their own, so no end() is needed.
    child.stdin.write(JSON.stringify(req) + '\n');
  });
}

module.exports = { runSidecar, SIDECAR_PATH };
