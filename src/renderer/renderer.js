'use strict';

/* global bidnow, buildParseStatusMessage */

// --- tab switching ---
const tabs = document.querySelectorAll('.tab');
for (const tab of tabs) {
  tab.addEventListener('click', () => {
    tabs.forEach((t) => t.classList.remove('active'));
    tab.classList.add('active');
    document.getElementById('tab-profile').hidden = tab.dataset.tab !== 'profile';
    document.getElementById('tab-apply').hidden = tab.dataset.tab !== 'apply';
  });
}

// --- Standard Answers section (issue #60) ---
// Grouped, editable fields for the common application questions; persisted in
// profile.standardAnswers. "prefer not to say" is a valid stored answer.
const STD_SECTION = document.getElementById('standard-answers-section');
const STD_INPUTS = [];
if (STD_SECTION && typeof STANDARD_GROUPS !== 'undefined') {
  for (const group of STANDARD_GROUPS) {
    const fs = document.createElement('fieldset');
    const legend = document.createElement('legend');
    legend.textContent = group.title;
    fs.appendChild(legend);
    for (const f of group.fields) {
      const label = document.createElement('label');
      label.textContent = f.label;
      const input = document.createElement('input');
      input.dataset.stdKey = f.key;
      if (f.placeholder) input.placeholder = f.placeholder;
      label.appendChild(input);
      fs.appendChild(label);
      STD_INPUTS.push(input);
    }
    STD_SECTION.appendChild(fs);
  }
}

// --- profile form ---
const form = document.getElementById('profile-form');
const profileStatus = document.getElementById('profile-status');

const FIELDS = ['fullName', 'email', 'phone', 'location', 'resumePath', 'linkedinUrl', 'portfolioUrl', 'coverLetter'];
const LLM_FIELDS = ['llmBaseUrl', 'llmApiKey', 'llmModel'];

let savedLlm = { baseUrl: '', apiKey: '', model: '', apiKeySaved: false };

const keySavedIndicator = document.getElementById('llm-key-saved');
const removeKeyRow = document.getElementById('llm-remove-key-row');
const removeKeyCheckbox = document.getElementById('llm-remove-key');

// The renderer never sees the key itself — only the boolean apiKeySaved
// (issue #66), so it can show whether AI mode has a key and offer removal.
function syncKeySavedDisplay() {
  keySavedIndicator.hidden = !savedLlm.apiKeySaved;
  removeKeyRow.hidden = !savedLlm.apiKeySaved;
  if (!savedLlm.apiKeySaved) removeKeyCheckbox.checked = false;
}

bidnow.getProfile().then((profile) => {
  for (const field of FIELDS) form.elements[field].value = profile[field] || '';
  const savedStandard = profile.standardAnswers || {};
  for (const input of STD_INPUTS) input.value = savedStandard[input.dataset.stdKey] || '';
  savedLlm = profile.llm || { baseUrl: '', apiKey: '', model: '', apiKeySaved: false };
  form.elements.llmBaseUrl.value = savedLlm.baseUrl || '';
  form.elements.llmModel.value = savedLlm.model || '';
  // never echo the key back into the DOM; empty means "keep saved key"
  form.elements.llmApiKey.value = '';
  syncKeySavedDisplay();
  syncResumeDisplay();
});

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const data = {};
  for (const field of FIELDS) data[field] = form.elements[field].value;
  data.customAnswers = {};
  data.standardAnswers = {};
  for (const input of STD_INPUTS) {
    const v = input.value.trim();
    if (v) data.standardAnswers[input.dataset.stdKey] = v;
  }
  const typedKey = form.elements.llmApiKey.value;
  data.llm = {
    baseUrl: form.elements.llmBaseUrl.value.trim(),
    // only overwrite the stored key when a new one was typed
    apiKey: typedKey ? typedKey : savedLlm.apiKey,
    model: form.elements.llmModel.value.trim() || 'deepseek-v4-flash',
    // explicit sentinel: erase the stored key (issue #66)
    removeApiKey: typedKey ? false : removeKeyCheckbox.checked,
  };
  let savedProfile;
  try {
    savedProfile = await bidnow.saveProfile(data);
  } catch (err) {
    profileStatus.textContent = `Save failed: ${err.message || err}`;
    return;
  }
  // Use main's redacted response for apiKeySaved, and never keep the typed
  // plaintext key in renderer memory (issue #88).
  savedLlm = { ...data.llm, ...((savedProfile && savedProfile.llm) || {}), apiKey: '' };
  form.elements.llmApiKey.value = '';
  removeKeyCheckbox.checked = false;
  syncKeySavedDisplay();
  profileStatus.textContent = 'Saved';
  setTimeout(() => (profileStatus.textContent = ''), 2000);
});

// --- resume parsing: prefill empty profile fields (user can edit before save) ---
document.getElementById('parse-resume').addEventListener('click', async () => {
  const status = document.getElementById('parse-status');
  const filePath = form.elements.resumePath.value.trim();
  if (!filePath) {
    status.textContent = 'Enter a resume path first';
    return;
  }
  status.textContent = 'Parsing…';
  let result;
  try {
    result = await bidnow.parseResume(filePath);
  } catch (err) {
    status.textContent = `Parse failed: ${err.message || err}`;
    return;
  }
  if (result.error) {
    status.textContent = result.error;
    return;
  }
  let filled = 0;
  for (const field of ['fullName', 'email', 'phone', 'location']) {
    // only populate empty inputs — never overwrite what the user typed
    if (!form.elements[field].value && result[field]) {
      form.elements[field].value = result[field];
      filled++;
    }
  }
  // always report the parser's extraction count (issue #19) — pre-filled
  // fields are skipped, not "found nothing"
  status.textContent = buildParseStatusMessage(result, filled);
});

// --- AI: test connection ---
document.getElementById('test-llm').addEventListener('click', async () => {
  const status = document.getElementById('llm-status');
  status.textContent = 'Testing…';
  let result;
  try {
    result = await bidnow.testLlm({
      baseUrl: form.elements.llmBaseUrl.value.trim(),
      apiKey: form.elements.llmApiKey.value || savedLlm.apiKey,
      model: form.elements.llmModel.value.trim(),
    });
  } catch (err) {
    status.textContent = `Test failed: ${err.message || err}`;
    return;
  }
  status.textContent = result.ok ? 'Connection OK' : `Failed: ${result.error || 'unknown error'}`;
});

// --- resume file picker ---
const resumeInput = form.elements.resumePath;
const resumeFileName = document.getElementById('resume-file-name');
const clearResumeBtn = document.getElementById('clear-resume');

function syncResumeDisplay() {
  const value = resumeInput.value.trim();
  // show file name only, never the full path
  resumeFileName.textContent = value ? value.split(/[\\/]/).pop() : '';
  clearResumeBtn.hidden = !value;
}

document.getElementById('upload-resume').addEventListener('click', async () => {
  const filePath = await bidnow.pickResume();
  if (!filePath) return; // dialog cancelled
  resumeInput.value = filePath;
  syncResumeDisplay();
});

clearResumeBtn.addEventListener('click', () => {
  resumeInput.value = '';
  syncResumeDisplay();
});

resumeInput.addEventListener('input', syncResumeDisplay);

// --- apply now ---
const linksBox = document.getElementById('links');
const applyBtn = document.getElementById('apply-now');
const cancelBtn = document.getElementById('cancel-run');
const needsAttentionHint = document.getElementById('needs-attention-hint');
const statusList = document.getElementById('link-statuses');

const rows = new Map(); // url -> <li>

bidnow.onApplyStatus(({ url, status, reason }) => {
  let li = rows.get(url);
  if (!li) {
    li = document.createElement('li');
    li.innerHTML = '<span class="url"></span><span class="state"></span>';
    li.querySelector('.url').textContent = url;
    statusList.appendChild(li);
    rows.set(url, li);
  }
  const state = li.querySelector('.state');
  state.textContent = reason ? `${status} — ${reason}` : status;
  state.className = `state ${status}`;
  document.getElementById('resume-run').hidden = status !== 'needs-attention';
  // ux-3: make the pause explicit — the run is waiting on the user, and the
  // flagged link is live in the Playwright window. Hidden again on any other
  // status (including the resumed link's next update).
  needsAttentionHint.hidden = status !== 'needs-attention';
});

// ux-2: a running apply batch can be cancelled. The current link finishes
// (never killed mid-fill); every remaining link is failed with a "cancelled"
// reason by the pipeline.
cancelBtn.addEventListener('click', async () => {
  cancelBtn.disabled = true;
  await bidnow.cancelApply();
});

document.getElementById('resume-run').addEventListener('click', async () => {
  document.getElementById('resume-run').hidden = true;
  await bidnow.resumeApply();
});

applyBtn.addEventListener('click', async () => {
  rows.clear();
  statusList.innerHTML = '';
  applyBtn.disabled = true;
  applyBtn.textContent = 'Applying…';
  // the Cancel button is live exactly while a run is active (ux-2)
  cancelBtn.hidden = false;
  cancelBtn.disabled = false;
  needsAttentionHint.hidden = true;
  const showRunFailure = (message) => {
    // run-level failure (e.g. browser launch): show it visibly instead of
    // leaving the list silent or rejecting unhandled (issue #24)
    const li = document.createElement('li');
    li.innerHTML = '<span class="url"></span><span class="state"></span>';
    li.querySelector('.url').textContent = 'Apply run';
    li.querySelector('.state').textContent = `failed — ${message}`;
    li.querySelector('.state').className = 'state failed';
    statusList.appendChild(li);
  };

  /** Explain a 0-link run: why nothing happened (issue #58). */
  const showSkippedInput = (report) => {
    const r = report || { empty: 0, invalid: 0, duplicate: 0 };
    const li = document.createElement('li');
    li.className = 'notice';
    li.innerHTML = '<span class="url"></span><span class="state"></span>';
    li.querySelector('.url').textContent = 'Apply run';
    li.querySelector('.state').className = 'state notice';
    let message;
    if (!linksBox.value.trim()) {
      message = 'No links to apply — the input is empty.';
    } else {
      const skipped = [];
      if (r.invalid) skipped.push(`${r.invalid} invalid line${r.invalid === 1 ? '' : 's'} skipped`);
      if (r.duplicate) skipped.push(`${r.duplicate} duplicate${r.duplicate === 1 ? '' : 's'} skipped`);
      message = `No links to apply.${skipped.length ? ` ${skipped.join(', ')}.` : ''}`;
    }
    li.querySelector('.state').textContent = message;
    statusList.appendChild(li);
  };

  /** Count final states of the run's rows. Pure so tests can check it. */
  function summarizeRowStates(rowMap) {
    const counts = { submitted: 0, failed: 0, 'needs-attention': 0 };
    for (const li of rowMap.values()) {
      const state = li.querySelector('.state');
      const status = (state.className || '').split(/\s+/).filter((c) => c !== 'state').join(' ');
      if (status in counts) counts[status] += 1;
    }
    return counts;
  }
  window.__bidnowSummarizeRowStates = summarizeRowStates;

  /**
   * One-line run summary computed from the final row states, so the user
   * knows whether to close the window or re-run failures (issue #58).
   */
  const showRunSummary = (result, rowMap) => {
    const counts = summarizeRowStates(rowMap);
    const parts = [];
    if (counts.submitted) parts.push(`${counts.submitted} submitted`);
    if (counts.failed) parts.push(`${counts.failed} failed`);
    if (counts['needs-attention']) parts.push(`${counts['needs-attention']} needs attention`);
    const notes = [];
    if (result.report && result.report.duplicate) {
      notes.push(`${result.report.duplicate} duplicate${result.report.duplicate === 1 ? '' : 's'} skipped`);
    }
    const li = document.createElement('li');
    li.className = 'summary';
    li.innerHTML = '<span class="url"></span><span class="state"></span>';
    li.querySelector('.url').textContent = 'Summary';
    let message = parts.length ? `Done: ${parts.join(', ')}.` : 'Done.';
    if (notes.length) message += ` (${notes.join(', ')})`;
    li.querySelector('.state').textContent = message;
    li.querySelector('.state').className = 'state summary';
    statusList.appendChild(li);
  };

  try {
    const result = await bidnow.applyNow(linksBox.value, document.getElementById('ai-mode').checked ? 'ai' : 'deterministic');
    if (result && result.ok === false && result.error) showRunFailure(result.error);
    else if (result && result.count === 0) showSkippedInput(result.report);
    else if (result && result.ok) showRunSummary(result, rows);
  } catch (err) {
    showRunFailure(err && err.message ? err.message : String(err));
  } finally {
    applyBtn.disabled = false;
    applyBtn.textContent = 'Apply Now';
    cancelBtn.hidden = true;
    needsAttentionHint.hidden = true;
  }
});
