'use strict';

/**
 * LLM client tests against a mocked OpenAI-compatible server.
 * No real network calls: fetch is injected, and env overrides are cleaned up
 * after each test so the suite never depends on (or leaks) real credentials.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  answerWithLlm,
  testLlmConnection,
  llmConfig,
  profileForPrompt,
  chatCompletionsUrl,
  answerFromResponse,
} = require('../src/main/llm');

/** Minimal OpenAI-compatible response body. */
function completion(text) {
  return { choices: [{ message: { role: 'assistant', content: text } }] };
}

/** Injected fetch that records requests and replies from a script. */
function mockFetch(handler) {
  const calls = [];
  const impl = async (url, opts) => {
    calls.push({ url, opts });
    return handler(url, opts, calls);
  };
  impl.calls = calls;
  return impl;
}

function okFetch(body) {
  return mockFetch(async () => ({
    ok: true,
    json: async () => body,
    text: async () => JSON.stringify(body),
  }));
}

test.afterEach(() => {
  delete process.env.BIDNOW_LLM_KEY;
  delete process.env.BIDNOW_LLM_BASE_URL;
  delete process.env.BIDNOW_LLM_MODEL;
});

// --- config resolution ---

test('llmConfig: no key anywhere -> null (LLM disabled)', () => {
  delete process.env.BIDNOW_LLM_KEY;
  assert.equal(llmConfig({ baseUrl: 'https://x/v1', apiKey: '', model: 'm' }), null);
  assert.equal(llmConfig(undefined), null);
});

test('llmConfig: settings key wins when no env var', () => {
  delete process.env.BIDNOW_LLM_KEY;
  const c = llmConfig({ baseUrl: 'https://x/v1/', apiKey: 'sk-test', model: 'm-1' });
  assert.deepEqual(c, { baseUrl: 'https://x/v1', apiKey: 'sk-test', model: 'm-1' });
  assert.equal(chatCompletionsUrl(c.baseUrl), 'https://x/v1/chat/completions');
});

test('llmConfig: env vars override settings', () => {
  process.env.BIDNOW_LLM_KEY = 'env-key';
  process.env.BIDNOW_LLM_BASE_URL = 'https://env.example/v1';
  process.env.BIDNOW_LLM_MODEL = 'env-model';
  const c = llmConfig({ baseUrl: 'https://x/v1', apiKey: 'sk-test', model: 'm-1' });
  assert.deepEqual(c, { baseUrl: 'https://env.example/v1', apiKey: 'env-key', model: 'env-model' });
});

test('llmConfig: defaults for base URL and model', () => {
  delete process.env.BIDNOW_LLM_KEY;
  const c = llmConfig({ apiKey: 'sk-test' });
  assert.equal(c.baseUrl, 'https://freeinference.org/v1');
  assert.equal(c.model, 'deepseek-v4-flash');
});

// --- profile minimality (privacy: only relevant fields leave the device) ---

test('profileForPrompt: sends only answer-relevant fields, drops empties and resumePath', () => {
  const profile = {
    fullName: 'A B',
    email: 'a@b.co',
    phone: '',
    location: 'Earth',
    resumePath: 'C:\\secret\\resume.pdf',
    linkedinUrl: '',
    portfolioUrl: 'https://p.example',
    coverLetter: '',
    customAnswers: { workAuth: 'Yes' },
  };
  const out = profileForPrompt(profile);
  assert.deepEqual(out, { fullName: 'A B', email: 'a@b.co', location: 'Earth', portfolioUrl: 'https://p.example', customAnswers: { workAuth: 'Yes' } });
});

// --- answerWithLlm ---

test('answerWithLlm: happy path posts minimal payload and returns the answer', async () => {
  const f = okFetch(completion(JSON.stringify({ answer: 'Referral from a friend' })));
  const answer = await answerWithLlm(
    { id: 'q1', type: 'text', label: 'How did you hear about us?' },
    { fullName: 'A B', email: 'a@b.co', llm: {} },
    { baseUrl: 'https://mock/v1', apiKey: 'sk-test', model: 'm' },
    f
  );
  assert.equal(answer, 'Referral from a friend');
  assert.equal(f.calls.length, 1);
  const { url, opts } = f.calls[0];
  assert.equal(url, 'https://mock/v1/chat/completions');
  assert.equal(opts.headers.Authorization, 'Bearer sk-test');
  const body = JSON.parse(opts.body);
  assert.equal(body.model, 'm');
  assert.deepEqual(body.response_format, { type: 'json_object' });
  const userMsg = body.messages.find((m) => m.role === 'user').content;
  assert.match(userMsg, /How did you hear about us\?/);
  assert.match(userMsg, /A B/);
  assert.doesNotMatch(userMsg, /resumePath/);
});

test('answerWithLlm: unconfigured (no key) -> null without any network call', async () => {
  delete process.env.BIDNOW_LLM_KEY;
  const f = okFetch(completion(JSON.stringify({ answer: 'x' })));
  const answer = await answerWithLlm(
    { id: 'q1', type: 'text', label: 'Anything?' },
    {},
    { apiKey: '' },
    f
  );
  assert.equal(answer, null);
  assert.equal(f.calls.length, 0, 'no request should be made');
});

test('answerWithLlm: env key alone enables calls (settings omitted)', async () => {
  process.env.BIDNOW_LLM_KEY = 'env-key';
  const f = okFetch(completion(JSON.stringify({ answer: 'Yes' })));
  const answer = await answerWithLlm({ id: 'q1', type: 'text', label: 'Authorized to work?' }, {}, undefined, f);
  assert.equal(answer, 'Yes');
  assert.equal(f.calls[0].opts.headers.Authorization, 'Bearer env-key');
});

test('answerWithLlm: NO_ANSWER -> null (falls back to needs-attention)', async () => {
  const f = okFetch(completion(JSON.stringify({ answer: 'NO_ANSWER' })));
  assert.equal(await answerWithLlm({ id: 'q', type: 'text', label: 'Q' }, {}, { apiKey: 'k' }, f), null);
});

test('answerWithLlm: plain-text reply (no JSON) is still accepted', async () => {
  const f = okFetch(completion('I heard from a recruiter'));
  assert.equal(await answerWithLlm({ id: 'q', type: 'text', label: 'Q' }, {}, { apiKey: 'k' }, f), 'I heard from a recruiter');
});

test('answerWithLlm: HTTP error -> null', async () => {
  const f = mockFetch(async () => ({ ok: false, status: 401, json: async () => ({}), text: async () => 'bad key' }));
  assert.equal(await answerWithLlm({ id: 'q', type: 'text', label: 'Q' }, {}, { apiKey: 'k' }, f), null);
});

test('answerWithLlm: network throw -> null', async () => {
  const f = mockFetch(async () => { throw new Error('ECONNREFUSED'); });
  assert.equal(await answerWithLlm({ id: 'q', type: 'text', label: 'Q' }, {}, { apiKey: 'k' }, f), null);
});

test('answerWithLlm: empty or missing question label -> null without calling', async () => {
  const f = okFetch(completion(JSON.stringify({ answer: 'x' })));
  assert.equal(await answerWithLlm({ id: 'q', type: 'text', label: '  ' }, {}, { apiKey: 'k' }, f), null);
  assert.equal(f.calls.length, 0);
});

// --- response parsing ---

test('answerFromResponse: garbage / missing content -> null', () => {
  assert.equal(answerFromResponse({}), null);
  assert.equal(answerFromResponse({ choices: [{ message: { content: '   ' } }] }), null);
});

// issue #99: JSON that parses but is not exactly {"answer": string} must never
// leak back as the raw JSON string for the pipeline to type into a form.
test('answerFromResponse: JSON object whose answer is not a string -> null (not raw JSON)', () => {
  assert.equal(answerFromResponse(completion('{"answer": null}')), null);
  assert.equal(answerFromResponse(completion('{"answer": {"text": "5 years"}}')), null);
  assert.equal(answerFromResponse(completion('{"answer": 5}')), null);
  assert.equal(answerFromResponse(completion('{"unrelated": true}')), null);
});

test('answerFromResponse: JSON-object reply with empty or NO_ANSWER answer -> null', () => {
  assert.equal(answerFromResponse(completion('{"answer": ""}')), null);
  assert.equal(answerFromResponse(completion('{"answer": "NO_ANSWER"}')), null);
});

test('answerFromResponse: quoted sentinel reply "NO_ANSWER" -> null (quotes stripped)', () => {
  assert.equal(answerFromResponse(completion('"NO_ANSWER"')), null);
});

test('answerFromResponse: JSON string reply is the answer itself (quotes stripped)', () => {
  assert.equal(answerFromResponse(completion('"5 years"')), '5 years');
});

test('answerFromResponse: bare JSON literal reply (null / number) -> null, not raw text', () => {
  assert.equal(answerFromResponse(completion('null')), null);
  assert.equal(answerFromResponse(completion('42')), null);
});

// --- testLlmConnection (settings "Test connection" button) ---

test('testLlmConnection: ok on a cheap successful call', async () => {
  const f = okFetch(completion('ok'));
  const r = await testLlmConnection({ baseUrl: 'https://mock/v1', apiKey: 'sk-test', model: 'm' }, f);
  assert.deepEqual(r, { ok: true });
  const body = JSON.parse(f.calls[0].opts.body);
  assert.equal(body.max_tokens, 5);
});

test('testLlmConnection: no key -> ok:false, no request', async () => {
  const f = okFetch(completion('ok'));
  const r = await testLlmConnection({ apiKey: '' }, f);
  assert.equal(r.ok, false);
  assert.match(r.error, /No API key/);
  assert.equal(f.calls.length, 0);
});

test('testLlmConnection: HTTP failure reports the status', async () => {
  const f = mockFetch(async () => ({ ok: false, status: 401, json: async () => ({}), text: async () => 'invalid key' }));
  const r = await testLlmConnection({ apiKey: 'k' }, f);
  assert.equal(r.ok, false);
  assert.match(r.error, /401/);
});

test('testLlmConnection: unreachable endpoint reports the error', async () => {
  const f = mockFetch(async () => { throw new Error('fetch failed'); });
  const r = await testLlmConnection({ apiKey: 'k' }, f);
  assert.equal(r.ok, false);
  assert.match(r.error, /fetch failed/);
});
