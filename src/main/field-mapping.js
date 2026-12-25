'use strict';

/**
 * Field mapping: pure functions that turn a parsed form description into
 * confident matches against the profile, plus leftovers (custom questions).
 *
 * The pipeline parses the live DOM into a list of Field objects:
 * @typedef {Object} Field
 * @property {string} id          selector-safe unique id for the input element
 * @property {string} type        'text'|'email'|'tel'|'url'|'textarea'|'select'|'file'|'checkbox'|'radio'|'date'
 * @property {string} label       associated <label> text (may be '')
 * @property {string} placeholder
 * @property {string} name        name/aria-label/autocomplete/id attributes, joined
 * @property {boolean} required
 * @property {boolean} visible
 */

/**
 * @typedef {Object} Match
 * @property {Field} field
 * @property {string} value        value to fill
 * @property {number} confidence   0..1
 */

// ordered per profile key: [matchers (lowercased substrings), value getter, weight]
const PROFILE_FIELDS = [
  {
    key: 'fullName',
    tokens: ['full name', 'your name', 'name', 'first and last', 'candidate name', 'applicant name'],
    // 'name' alone is broad — lower weight; handled by scoring below
    get: (p) => p.fullName,
  },
  {
    key: 'firstName',
    tokens: ['first name', 'given name', 'forename'],
    // issue #78: the user's stored First name (Standard Answers) is
    // authoritative; fall back to splitting fullName only when absent
    get: (p) => stdAnswer(p, 'firstName') || splitName(p.fullName).first,
  },
  {
    key: 'lastName',
    // 'last' alone is too broad ("Current/Last Company") — '='-prefixed
    // tokens only match when the whole label equals the token
    tokens: ['last name', 'surname', 'family name', '=last', '=lastname'],
    get: (p) => stdAnswer(p, 'lastName') || splitName(p.fullName).last,
  },
  {
    key: 'email',
    tokens: ['email', 'e-mail'],
    get: (p) => p.email,
  },
  {
    key: 'phone',
    tokens: ['phone', 'mobile', 'telephone', 'cell'],
    get: (p) => p.phone,
  },
  {
    key: 'location',
    tokens: ['location', 'city', 'where are you', 'current residence', 'address'],
    get: (p) => p.location,
  },
  {
    key: 'linkedinUrl',
    tokens: ['linkedin'],
    get: (p) => p.linkedinUrl,
  },
  {
    key: 'githubUrl',
    // issue #96: GitHub form fields fill from the stored GitHub Standard
    // Answer, never the top-level portfolio URL; when nothing is stored the
    // field stays a custom question (no fallback to portfolioUrl)
    tokens: ['github'],
    get: (p) => stdAnswer(p, 'githubUrl'),
  },
  {
    key: 'portfolioUrl',
    // no 'github' token (issue #96): a GitHub-labelled field belongs to
    // githubUrl above, even when it is an <input type=url>
    tokens: ['portfolio', 'website', 'personal site', 'blog'],
    get: (p) => p.portfolioUrl,
  },
  {
    key: 'coverLetter',
    tokens: ['cover letter', 'why do you want', 'why are you', 'tell us about yourself', 'additional information', 'anything else'],
    get: (p) => p.coverLetter,
  },
];

// generic, weak tokens checked against type hints (e.g. <input type=email>)
const TYPE_HINTS = { email: 'email', tel: 'phone', url: 'portfolioUrl' };

/**
 * Score one field against one profile-key candidate. 0 = no match.
 * Higher for exact-token label hits, lower for name/attribute hits.
 * @returns {number}
 */
function scoreField(field, candidate) {
  if (field.type === 'file' || field.type === 'checkbox') return 0;
  let best = 0;
  const hay = (text) => normalize(text);
  for (const token of candidate.tokens) {
    let t = normalize(token);
    // '='-prefixed tokens require label equality (guard against over-broad words)
    const eqOnly = t.startsWith('=') ? t.slice(1) : null;
    if (eqOnly) t = eqOnly;
    if (hay(field.label) === t) best = Math.max(best, 1.0);
    else if (eqOnly) continue;
    else if (hay(field.label).includes(t)) best = Math.max(best, 0.85);
    else if (hay(field.placeholder).includes(t)) best = Math.max(best, 0.7);
    else if (hay(field.name).includes(t)) best = Math.max(best, 0.6);
  }
  // generic 'name' token must not win over a more specific candidate:
  // labels naming someone/something else ("Company name", "School name",
  // "First name") are not the applicant's full name
  if (
    candidate.key === 'fullName' &&
    best > 0 &&
    (hay(field.label) + ' ' + hay(field.name)).match(/\b(first|last|company|school|organization|organisation|reference|emergency|contact|account|user|business)\b/)
  ) {
    best *= 0.3;
  }
  // demographic self-identification fields (race, gender, veteran status,
  // disability, ...) are never the applicant's name or location, whatever
  // words their labels contain
  if (
    best > 0 &&
    (hay(field.label) + ' ' + hay(field.name)).match(/\b(race|ethnicity|gender|veteran|disability|disabled|demographic|identify|identification|ethnic)\b/)
  ) {
    best *= 0.2;
  }
  // type hints are a weak floor
  const hint = TYPE_HINTS[field.type];
  if (hint && candidate.key === hint) best = Math.max(best, 0.55);
  return best;
}

/**
 * Map fields to profile data.
 * @param {Field[]} fields
 * @param {import('../shared/ipc').Profile} profile
 * @param {number} threshold minimum confidence (default 0.5)
 * @returns {{matches: Match[], customQuestions: Field[], unmatchedRequired: Field[]}}
 */
function mapFields(fields, profile, threshold = 0.5) {
  const matches = [];
  const customQuestions = [];
  const usedKeys = new Set();
  for (const field of fields) {
    if (!field.visible) continue;
    if (field.type === 'file' || field.type === 'checkbox') continue; // handled separately by pipeline
    let bestKey = null;
    let bestScore = 0;
    for (const candidate of PROFILE_FIELDS) {
      if (usedKeys.has(candidate.key)) continue;
      const s = scoreField(field, candidate);
      if (s > bestScore) {
        bestScore = s;
        bestKey = candidate.key;
      }
    }
    if (bestKey && bestScore >= threshold) {
      const value = (PROFILE_FIELDS.find((c) => c.key === bestKey).get)(profile);
      if (String(value || '').trim()) {
        matches.push({ field, value: String(value).trim(), confidence: bestScore });
        usedKeys.add(bestKey);
        continue;
      }
    }
    customQuestions.push(field);
  }
  return { matches, customQuestions };
}

/** issues #78/#96: stored Standard Answer string (trimmed), when present. */
function stdAnswer(profile, key) {
  const v = profile && profile.standardAnswers && profile.standardAnswers[key];
  return typeof v === 'string' ? v.trim() : '';
}

/** @param {string} fullName */
function splitName(fullName) {
  const parts = String(fullName || '').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return { first: '', last: '' };
  if (parts.length === 1) return { first: parts[0], last: '' };
  return { first: parts[0], last: parts[parts.length - 1] };
}

function normalize(s) {
  return String(s || '').toLowerCase().replace(/[_\-.]/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * Detect which ATS a page is on from URL + page content.
 * @param {string} url
 * @param {string} pageText lowercased page text (body innerText or title+head)
 * @returns {'greenhouse'|'lever'|'ashby'|'generic'}
 */
function detectAts(url, pageText) {
  const u = String(url).toLowerCase();
  if (/boards\.greenhouse\.io|job-boards\.greenhouse\.io|greenhouse\.io\/embed/.test(u)) return 'greenhouse';
  if (/jobs\.lever\.co|jobs\.eu\.lever\.co/.test(u)) return 'lever';
  if (/jobs\.ashbyhq\.com/.test(u)) return 'ashby';
  const t = String(pageText || '').toLowerCase();
  if (/powered by green house|greenhouse\.io/.test(t)) return 'greenhouse';
  if (/powered by lever|lever\.co/.test(t)) return 'lever';
  if (/ashby/.test(t)) return 'ashby';
  return 'generic';
}

/**
 * Detect the ATS from the URLs of all frames on a page (top frame + iframes).
 * The application form often lives in an ATS iframe on an otherwise
 * employer-branded page (e.g. stripe.com hosting a job-boards.greenhouse.io
 * iframe), so the top-frame URL alone reports "generic".
 * @param {string[]} frameUrls
 * @returns {'greenhouse'|'lever'|'ashby'|'generic'}
 */
function detectAtsFromFrameUrls(frameUrls) {
  for (const u of (frameUrls || []).map(String)) {
    const detected = detectAts(u, '');
    if (detected !== 'generic') return detected;
  }
  return 'generic';
}

module.exports = { mapFields, detectAts, detectAtsFromFrameUrls, splitName, scoreField, PROFILE_FIELDS };
