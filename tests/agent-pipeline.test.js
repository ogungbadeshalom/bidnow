'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { runAgentLinks } = require('../src/main/agent-pipeline');

test('agent mode: successful sidecar fill reports needs-attention with the filled state (never auto-submits)', async () => {
  const updates = [];
  const runImpl = async (req) => {
    // the sidecar receives the profile, resume path and LLM config over stdin
    assert.equal(req.url, 'https://boards.greenhouse.io/jobs/1');
    assert.equal(req.profile.fullName, 'Test User');
    assert.equal(req.resumePath, 'C:/resume.pdf');
    assert.equal(req.llm.model, 'deepseek-v4-flash');
    return { ok: true, filled: [{ label: 'Name', value: 'Test User' }, { label: 'Email', value: 't@e.com' }], notes: 'stopped before submit' };
  };
  await runAgentLinks(['https://boards.greenhouse.io/jobs/1'], (u) => updates.push(u), { profile: { fullName: 'Test User', resumePath: 'C:/resume.pdf', llm: { model: 'deepseek-v4-flash' } }, sidecar: { runImpl } });
  assert.equal(updates.length, 2);
  assert.deepEqual(updates[0], { url: 'https://boards.greenhouse.io/jobs/1', status: 'filling' });
  assert.equal(updates[1].status, 'needs-attention');
  assert.match(updates[1].reason, /filled 2 field\(s\)/);
  assert.match(updates[1].reason, /Submit/);
});

test('agent mode: sidecar ran but failed lands in needs-attention, never kills the run', async () => {
  const updates = [];
  const runImpl = async () => ({ ok: false, ran: true, error: 'LLM unreachable' });
  await runAgentLinks(['https://a.com/1', 'https://a.com/2'], (u) => updates.push(u), { profile: {}, sidecar: { runImpl } });
  const statuses = updates.filter((u) => u.status !== 'filling').map((u) => u.status);
  assert.deepEqual(statuses, ['needs-attention', 'needs-attention']);
  assert.match(updates[3].reason, /LLM unreachable/);
});

test('agent mode: a throwing sidecar marks the link failed and the run continues', async () => {
  const updates = [];
  let n = 0;
  const runImpl = async () => {
    n++;
    if (n === 1) throw new Error('boom');
    return { ok: true, filled: [], notes: '' };
  };
  await runAgentLinks(['https://a.com/1', 'https://a.com/2'], (u) => updates.push(u), { profile: {}, sidecar: { runImpl } });
  const final = updates.filter((u) => u.status !== 'filling');
  assert.equal(final[0].status, 'failed');
  assert.match(final[0].reason, /boom/);
  assert.equal(final[1].status, 'needs-attention'); // empty fill -> pause for manual review
});

test('agent mode: waits for Resume (and sidecar done) before continuing to the next link', async () => {
  const updates = [];
  const events = [];
  const runImpl = async (req) => {
    events.push(`fill:${req.url}`);
    return {
      ok: true,
      filled: [{ label: 'Name', value: 'Test User' }],
      notes: '',
      // real bridge keeps the browser alive; done() closes it after Resume
      done: async () => { events.push('done'); },
    };
  };
  await runAgentLinks(['https://a.com/1', 'https://a.com/2'], (u) => updates.push(u), {
    profile: {},
    sidecar: { runImpl },
    waitForResume: async () => { events.push('resume'); },
  });
  assert.deepEqual(events, [
    'fill:https://a.com/1',
    'resume',
    'done',
    'fill:https://a.com/2',
    // the last link pauses too — its browser stays open until Resume
    'resume',
    'done',
  ]);
});

test('agent mode: empty filled list without notes tells the user to fill manually', async () => {
  const updates = [];
  const runImpl = async () => ({ ok: true, filled: [] });
  await runAgentLinks(['https://a.com/1'], (u) => updates.push(u), { profile: {}, sidecar: { runImpl } });
  assert.equal(updates[1].status, 'needs-attention');
  assert.match(updates[1].reason, /could not confirm any filled fields/);
});

test('agent mode: issue #75 — structured unfilled_required is surfaced in run.log even when notes are long', async () => {
  const updates = [];
  const logs = [];
  const longNotes = 'x'.repeat(600) + ' Unfilled required fields: Why do you want to work here?';
  const runImpl = async () => ({
    ok: true,
    filled: [{ label: 'Name', value: 'Test User' }],
    notes: longNotes,
    unfilled_required: ['Why do you want to work here?'],
  });
  await runAgentLinks(['https://a.com/1'], (u) => updates.push(u), {
    profile: {},
    sidecar: { runImpl },
    runLog: { write: (l) => logs.push(l) },
  });
  assert.ok(logs.some((l) => /unfilled required fields: Why do you want to work here\?/.test(l)), 'manifest in run.log');
  // the log line stays readable: notes are trimmed in the log, not dropped
  assert.ok(logs.some((l) => l.length < 1200));
});

test('agent mode: issue #75 — notes regex fallback still works without the structured field', async () => {
  const updates = [];
  const logs = [];
  const runImpl = async () => ({
    ok: true,
    filled: [{ label: 'Name', value: 'Test User' }],
    notes: 'Unfilled required fields: Portfolio link',
  });
  await runAgentLinks(['https://a.com/1'], (u) => updates.push(u), {
    profile: {},
    sidecar: { runImpl },
    runLog: { write: (l) => logs.push(l) },
  });
  assert.ok(logs.some((l) => /unfilled required fields: Portfolio link/.test(l)));
});

test('agent mode: issue #111 — the needs-attention reason trims the agent report instead of embedding it whole', async () => {
  const updates = [];
  const tail = 'UNIQUE-REPORT-TAIL ' + 'y'.repeat(900);
  const longNotes = 'x'.repeat(900) + tail; // far past the 500-char cut the log line uses
  const runImpl = async () => ({ ok: true, filled: [{ label: 'Name', value: 'Test User' }], notes: longNotes });
  await runAgentLinks(['https://a.com/1'], (u) => updates.push(u), { profile: {}, sidecar: { runImpl } });
  assert.equal(updates[1].status, 'needs-attention');
  const reason = updates[1].reason;
  // the signal stays visible: the head of the report is still in the reason
  assert.ok(reason.includes(longNotes.slice(0, 500)), 'trimmed report head stays in the reason');
  // and the reason stays bounded: the rest of the report must not leak into the status row
  assert.ok(!reason.includes(tail), 'report tail beyond the 500-char cut must not leak into the reason');
  assert.ok(reason.length < 1000, `reason should stay readable, got ${reason.length} chars`);
});

test('agent mode: issue #111 — the unfilled-manifest fallback still reads the full notes beyond the 500-char cut', async () => {
  const updates = [];
  const logs = [];
  const runImpl = async () => ({
    ok: true,
    filled: [{ label: 'Name', value: 'Test User' }],
    notes: 'x'.repeat(600) + ' Unfilled required fields: Why do you want to work here?',
  });
  await runAgentLinks(['https://a.com/1'], (u) => updates.push(u), {
    profile: {},
    sidecar: { runImpl },
    runLog: { write: (l) => logs.push(l) },
  });
  // result.notes itself stays untrimmed: the manifest regex runs on the full report
  assert.ok(
    logs.some((l) => /unfilled required fields: Why do you want to work here\?/.test(l)),
    'manifest fallback still reads the full notes'
  );
});

test('agent mode: cancel flag fails remaining links and never calls the sidecar for them', async () => {
  const updates = [];
  const cancel = { cancelled: false };
  const filledUrls = [];
  const runImpl = async (req) => {
    filledUrls.push(req.url);
    cancel.cancelled = true; // cancel after the first link's sidecar run
    return { ok: true, filled: [{ label: 'Name', value: 'Test User' }], notes: '' };
  };
  await runAgentLinks(['https://a.com/1', 'https://a.com/2', 'https://a.com/3'], (u) => updates.push(u), {
    profile: {},
    sidecar: { runImpl },
    cancel,
  });
  // link 1 pauses (filling + needs-attention), but Cancel lands during its
  // run, so the pause is woken by Cancel and the link is finalized as
  // cancelled — its sidecar browser is closed and the run ends (issue #89).
  // Links 2 and 3 are failed with a cancelled reason; the sidecar is never
  // invoked for them.
  assert.deepEqual(filledUrls, ['https://a.com/1']);
  const nonFilling = updates.filter((u) => u.status !== 'filling');
  assert.deepEqual(nonFilling.map((u) => u.status), ['needs-attention', 'failed', 'failed', 'failed']);
  assert.ok(nonFilling.slice(1).every((u) => /cancelled/i.test(u.reason)));
});

test('agent mode: cancel mid-fill (sidecar killed) marks that link failed with a cancelled reason, no needs-attention pause', async () => {
  const updates = [];
  let resumed = 0;
  const runImpl = async () => ({ ok: false, ran: true, error: 'sidecar cancelled by user' });
  await runAgentLinks(['https://a.com/1', 'https://a.com/2'], (u) => updates.push(u), {
    profile: {},
    sidecar: { runImpl },
    waitForResume: async () => { resumed++; },
  });
  const nonFilling = updates.filter((u) => u.status !== 'filling');
  assert.deepEqual(nonFilling.map((u) => u.status), ['failed', 'failed']);
  assert.match(nonFilling[0].reason, /cancelled/i);
  assert.equal(resumed, 0, 'a killed sidecar has no browser to review — no pause');
});

test('agent mode: could-not-run failure (no browser ever opened) lands in failed, not needs-attention', async () => {
  const updates = [];
  // e.g. missing API key: the sidecar exited before any browser opened
  const runImpl = async () => ({ ok: false, ran: false, error: 'no LLM API key configured (Profile Data > AI)' });
  await runAgentLinks(['https://a.com/1'], (u) => updates.push(u), { profile: {}, sidecar: { runImpl } });
  assert.equal(updates[1].status, 'failed');
  assert.match(updates[1].reason, /no LLM API key/);
  assert.doesNotMatch(updates[1].reason, /browser window/);
});

test('agent mode: ran-but-could-not-finish failure stays needs-attention with an honest reason', async () => {
  const updates = [];
  const runImpl = async () => ({ ok: false, ran: true, error: 'agent run failed (status error): browser closed mid-run' });
  await runAgentLinks(['https://a.com/1'], (u) => updates.push(u), { profile: {}, sidecar: { runImpl } });
  assert.equal(updates[1].status, 'needs-attention');
  assert.match(updates[1].reason, /browser closed mid-run/);
});
