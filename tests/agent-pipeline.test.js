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
