'use strict';

/* global bidnow */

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

// --- profile form ---
const form = document.getElementById('profile-form');
const profileStatus = document.getElementById('profile-status');

const FIELDS = ['fullName', 'email', 'phone', 'location', 'resumePath', 'linkedinUrl', 'portfolioUrl', 'coverLetter'];

bidnow.getProfile().then((profile) => {
  for (const field of FIELDS) form.elements[field].value = profile[field] || '';
});

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const data = {};
  for (const field of FIELDS) data[field] = form.elements[field].value;
  data.customAnswers = {};
  await bidnow.saveProfile(data);
  profileStatus.textContent = 'Saved';
  setTimeout(() => (profileStatus.textContent = ''), 2000);
});

// --- apply now ---
const linksBox = document.getElementById('links');
const applyBtn = document.getElementById('apply-now');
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
  try {
    await bidnow.applyNow(linksBox.value);
  } finally {
    applyBtn.disabled = false;
    applyBtn.textContent = 'Apply Now';
  }
});
