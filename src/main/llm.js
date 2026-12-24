'use strict';

/**
 * LLM answering for custom questions, via an OpenAI-compatible chat
 * completions endpoint.
 *
 * Configuration (first non-empty wins):
 *   settings.llm.*         saved in the local profile JSON (main process only)
 *   BIDNOW_LLM_KEY         env override for the API key
 *   BIDNOW_LLM_BASE_URL    env override for the base URL
 *   BIDNOW_LLM_MODEL       env override for the model
 *
 * Privacy: the key stays on device; main process is the only caller.
 * The prompt carries the question plus only the profile fields relevant to
 * answering it — never the resume path. Failures return null so the pipeline
 * falls back to needs-attention; they never throw to the caller.
 */

const DEFAULT_BASE_URL = 'https://freeinference.org/v1';
const DEFAULT_MODEL = 'deepseek-v4-flash';

/** Profile fields that are safe and useful to send with a question. */
const ANSWER_FIELDS = ['fullName', 'email', 'phone', 'location', 'linkedinUrl', 'portfolioUrl', 'coverLetter', 'customAnswers', 'demographics', 'standardAnswers'];

/**
 * Resolve LLM config from settings, with env-var overrides.
 * @param {{ baseUrl?: string, apiKey?: string, model?: string }} [settings]
 * @returns {{ baseUrl: string, apiKey: string, model: string } | null}
 *   null when no API key is configured
 */
function llmConfig(settings) {
  const key = (process.env.BIDNOW_LLM_KEY || (settings && settings.apiKey) || '').trim();
  if (!key) return null;
  const baseUrl = (process.env.BIDNOW_LLM_BASE_URL || (settings && settings.baseUrl) || DEFAULT_BASE_URL).trim().replace(/\/+$/, '');
  const model = (process.env.BIDNOW_LLM_MODEL || (settings && settings.model) || DEFAULT_MODEL).trim();
  return { baseUrl, apiKey: key, model: model || DEFAULT_MODEL };
}

/** Trim a base URL so `${baseUrl}/chat/completions` is correct. */
function chatCompletionsUrl(baseUrl) {
  return `${baseUrl.replace(/\/+$/, '')}/chat/completions`;
}

/**
 * Minimal profile JSON for the prompt: only fields that can answer questions.
 * @param {import('../shared/ipc').Profile} profile
 */
function profileForPrompt(profile) {
  const out = {};
  for (const f of ANSWER_FIELDS) {
    const v = profile[f];
    if (f === 'customAnswers' || f === 'demographics' || f === 'standardAnswers') {
      if (v && typeof v === 'object' && Object.keys(v).length > 0) out[f] = v;
    } else if (typeof v === 'string' && v.trim()) {
      out[f] = v;
    }
  }
  return out;
}

function messagesFor(question, profileJson) {
  const system =
    'You are filling out a job application on behalf of the user. ' +
    'Given the user profile JSON and one form question, answer the question briefly and truthfully ' +
    'using only the profile. If the profile does not contain the answer, reply exactly "NO_ANSWER". ' +
    // issue #60: standard answers are authoritative facts — select them verbatim, never invent
    'The profile field "standardAnswers" contains FACTS the user has provided for common application questions: ' +
    'if it has an entry relevant to the question, use it verbatim (for a select question, pick the option that matches it); ' +
    'do not rephrase, reinterpret, or invent a different answer. ' +
    'Only genuinely novel questions (no standard answer, no profile field) may be generated, briefly and conservatively. ' +
    'Reply with JSON: {"answer": string}. The answer is plain text — no quotes, no explanation.';
  // issue #55: select-type questions carry the real option list — the model
  // must pick one option verbatim, or NO_ANSWER when none fits. Free text can
  // never match a <select> option, so it would be discarded downstream.
  if (question.type === 'select' && Array.isArray(question.options) && question.options.length > 0) {
    const selectSystem =
      system +
      ' This question is a dropdown/select: answer with EXACTLY one of the listed options, ' +
      'copied verbatim (case-insensitive match is fine, but do not paraphrase). ' +
      'If no option fits the profile, reply exactly "NO_ANSWER".';
    const user =
      `Profile:\n${profileJson}\n\nQuestion (label: "${question.label}", field type: select). ` +
      `Options:\n${question.options.map((o) => `- ${o}`).join('\n')}\n`;
    return [
      { role: 'system', content: selectSystem },
      { role: 'user', content: user },
    ];
  }
  const user = `Profile:\n${profileJson}\n\nQuestion (label: "${question.label}", field type: ${question.type}):\n`;
  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
}

/** Pull the answer text out of a chat-completions response body. */
function answerFromResponse(data) {
  const content = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
  const text = String(content || '').trim();
  if (!text || text === 'NO_ANSWER') return null;
  try {
    const parsed = JSON.parse(text);
    // issue #99: a reply that parses as JSON must be a string or the
    // {"answer": string} envelope — never fall back to the raw JSON text.
    if (typeof parsed === 'string') {
      const s = parsed.trim();
      return s && s !== 'NO_ANSWER' ? s : null;
    }
    if (parsed && typeof parsed === 'object') {
      const a = typeof parsed.answer === 'string' ? parsed.answer.trim() : '';
      return a && a !== 'NO_ANSWER' ? a : null;
    }
    return null; // JSON number / boolean / null reply — nothing usable
  } catch {
    // model replied with plain text despite the JSON instruction — accept it
  }
  return text;
}

/** @returns {Record<string, unknown>} request body for chat completions */
function chatRequestBody(model, messages) {
  return {
    model,
    messages,
    response_format: { type: 'json_object' },
    max_tokens: 200,
    temperature: 0,
  };
}

/**
 * Like answerWithLlm, but distinguishes WHY there is no answer so the
 * pipeline can give an honest needs-attention reason (issue #55).
 * @returns {Promise<{answer: string|null, error: string|null}>}
 *   answer null + error null: no LLM configured, no question, or the model
 *   said NO_ANSWER. answer null + error set: the LLM call itself failed.
 */
async function answerWithLlmDetailed(question, profile, llmSettings, fetchImpl = fetch) {
  const config = llmConfig(llmSettings);
  if (!config) return { answer: null, error: null };
  if (!question || !String(question.label || '').trim()) return { answer: null, error: null };

  const messages = messagesFor(question, JSON.stringify(profileForPrompt(profile), null, 2));

  try {
    const res = await fetchImpl(chatCompletionsUrl(config.baseUrl), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.apiKey}` },
      body: JSON.stringify(chatRequestBody(config.model, messages)),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      return { answer: null, error: `HTTP ${res.status}${body ? `: ${body.slice(0, 200)}` : ''}` };
    }
    return { answer: answerFromResponse(await res.json()), error: null };
  } catch (err) {
    return { answer: null, error: (err && err.message) || String(err) };
  }
}

/**
 * @param {import('./field-mapping').Field} question
 * @param {import('../shared/ipc').Profile} profile
 * @param {{ baseUrl?: string, apiKey?: string, model?: string }} [llmSettings]
 * @param {typeof fetch} [fetchImpl] injectable for tests
 * @returns {Promise<string|null>} answer, or null when unanswered
 */
async function answerWithLlm(question, profile, llmSettings, fetchImpl = fetch) {
  const { answer } = await answerWithLlmDetailed(question, profile, llmSettings, fetchImpl);
  return answer;
}

/**
 * One cheap connectivity test for the settings screen. Sends a tiny prompt
 * (no profile data) and reports ok or a failure reason.
 * @param {{ baseUrl?: string, apiKey?: string, model?: string }} llmSettings
 * @param {typeof fetch} [fetchImpl] injectable for tests
 * @returns {Promise<{ ok: boolean, error?: string }>}
 */
async function testLlmConnection(llmSettings, fetchImpl = fetch) {
  const config = llmConfig(llmSettings);
  if (!config) return { ok: false, error: 'No API key configured.' };
  try {
    const res = await fetchImpl(chatCompletionsUrl(config.baseUrl), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.apiKey}` },
      body: JSON.stringify({
        model: config.model,
        messages: [{ role: 'user', content: 'Reply with the single word: ok' }],
        max_tokens: 5,
        temperature: 0,
      }),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      const detail = body.slice(0, 200);
      return { ok: false, error: `HTTP ${res.status}${detail ? `: ${detail}` : ''}` };
    }
    const data = await res.json();
    const content = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
    if (typeof content === 'string' && content.trim()) return { ok: true };
    return { ok: false, error: 'Endpoint responded but returned no message content.' };
  } catch (err) {
    return { ok: false, error: (err && err.message) || String(err) };
  }
}

module.exports = { answerWithLlm, answerWithLlmDetailed, testLlmConnection, llmConfig, profileForPrompt, chatCompletionsUrl, answerFromResponse, chatRequestBody, DEFAULT_BASE_URL, DEFAULT_MODEL };
