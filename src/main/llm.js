'use strict';

/**
 * LLM answering for custom questions.
 * OpenAI-compatible endpoint (e.g. DeepSeek), configured by env vars:
 *   BIDNOW_LLM_KEY        API key; when absent, LLM answering is disabled
 *   BIDNOW_LLM_BASE_URL   default https://api.deepseek.com
 *   BIDNOW_LLM_MODEL      default deepseek-chat
 *
 * Nothing about the user leaves the device unless the key is set.
 * Never throws to the pipeline: failures simply return null (needs-attention).
 */

const DEFAULT_BASE_URL = 'https://api.deepseek.com';
const DEFAULT_MODEL = 'deepseek-chat';

/**
 * @param {import('./field-mapping').Field} question
 * @param {import('../shared/ipc').Profile} profile
 * @returns {Promise<string|null>} answer, or null when unanswered
 */
async function answerWithLlm(question, profile) {
  const key = process.env.BIDNOW_LLM_KEY;
  if (!key) return null;
  if (!question || !String(question.label || '').trim()) return null;

  const baseUrl = process.env.BIDNOW_LLM_BASE_URL || DEFAULT_BASE_URL;
  const model = process.env.BIDNOW_LLM_MODEL || DEFAULT_MODEL;

  const profileJson = JSON.stringify(
    {
      fullName: profile.fullName,
      email: profile.email,
      phone: profile.phone,
      location: profile.location,
      linkedinUrl: profile.linkedinUrl,
      portfolioUrl: profile.portfolioUrl,
      coverLetter: profile.coverLetter,
      customAnswers: profile.customAnswers || {},
    },
    null,
    2
  );

  const system =
    'You are filling out a job application on behalf of the user. ' +
    'Given the user profile JSON and one form question, answer the question briefly and truthfully ' +
    'using only the profile. If the profile does not contain the answer, reply exactly "NO_ANSWER". ' +
    'Reply with the answer text only — no quotes, no explanation.';
  const user = `Profile:\n${profileJson}\n\nQuestion (label: "${question.label}", field type: ${question.type}):\n`;

  try {
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
        max_tokens: 200,
        temperature: 0,
      }),
    });
    if (!res.ok) return null;
    const data = await res.json();
    const answer = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
    const text = String(answer || '').trim();
    if (!text || text === 'NO_ANSWER') return null;
    return text;
  } catch {
    return null;
  }
}

module.exports = { answerWithLlm };
