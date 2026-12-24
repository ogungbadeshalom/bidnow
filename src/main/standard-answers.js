'use strict';

/**
 * Standard Answers (issue #60): the questions that appear on virtually every
 * job application, answered from facts the user stored in Profile Data —
 * never guessed by the LLM.
 *
 * The user's answers live in profile.standardAnswers (a flat object keyed by
 * STANDARD_KEYS). "prefer not to say" is a valid stored answer for the US
 * demographic set and is matched to the form's equivalent option.
 *
 * Matching order in the pipeline (per question):
 *   (a) normal field mapping (field-mapping.js)
 *   (b) standard-answer fuzzy match — this module
 *   (c) LLM with the standard answers as authoritative facts (+ select option list)
 *   (d) LLM generates only for genuinely novel questions
 */

/** All standard answer keys, grouped for the Profile Data UI. */
const { STANDARD_GROUPS } = require('../shared/standard-groups');

const STANDARD_KEYS = STANDARD_GROUPS.flatMap((g) => g.fields.map((f) => f.key));

// Known phrasings for each standard answer. Matched case-insensitively,
// punctuation- and separator-insensitively, against the question's label and
// field name. A phrasing matches when the normalized question text contains
// the normalized phrasing (for short phrasings) or shares a keyword overlap
// (for longer ones) — see matchStandardAnswer.
//
// issue #90: a phrasing prefixed with '=' (the field-mapping.js convention,
// e.g. '=last') is label-equality-only: it matches just when the question's
// label equals the word after '='. normalizeQuestion must never erase the
// marker — it would turn the guarded token into a bare over-broad keyword.
const STANDARD_PHRASINGS = {
  // issue #78: explicit stored first/last names are authoritative for First
  // Name / Last Name form fields — never a guessed split of fullName.
  firstName: ['first name', 'given name', 'forename'],
  lastName: ['last name', 'surname', 'family name', '=last'],
  country: ['country', 'country of residence', 'in what country', 'which country'],
  city: ['city', 'what city', 'based in', 'are you located', 'current residence'],
  workAuthorization: [
    'are you legally authorized to work',
    'legally authorized',
    'authorized to work',
    'work authorization',
    'work authorization in',
    'eligible to work',
    'work in the country',
    'legally allowed to work',
  ],
  visaSponsorship: [
    'will you now or in the future require sponsorship',
    'require sponsorship',
    'sponsorship now',
    'visa sponsorship',
    'sponsorship for employment visa',
    'need sponsorship',
    'require visa',
    'do you need a visa',
  ],
  // issue #90: the future-only sponsorship question is its own stored key;
  // the combined now+future phrasing stays with visaSponsorship above.
  visaSponsorshipFuture: ['visa sponsorship in the future', 'sponsorship in the future'],
  relocation: ['willing to relocate', 'are you willing to relocate', 'able to relocate', 'open to relocating', 'relocate'],
  // issue #90: stored schema key. The longer 'are you willing to relocate to'
  // phrasing (cities question) out-scores relocation's yes/no phrasings via
  // the longer-phrasing tiebreak in matchStandardKey.
  relocationCities: ['relocation cities', 'are you willing to relocate to'],
  yearsOfExperience: ['years of experience', 'years of professional experience', 'how many years', 'years experience', 'years of relevant experience'],
  degree: ['highest degree', 'level of education', 'education level', 'degree'],
  university: ['university', 'college', 'school', 'institution'],
  graduationYear: ['graduation year', 'graduated', 'when did you graduate', 'year of graduation', 'expected graduation'],
  currentCompany: ['current company', 'current employer', 'most recent employer', 'where do you currently work', 'company you work'],
  currentTitle: ['current title', 'current role', 'job title', 'current position', 'most recent title'],
  noticePeriod: ['notice period', 'notice', 'when can you start', 'available to start', 'availability'],
  // issue #90: stored schema key — "Earliest start date" / "What is the
  // earliest date you can start?" want the stored date, not the notice weeks.
  earliestStartDate: ['earliest start date', 'earliest date you can start'],
  salaryExpectation: ['salary expectation', 'expected salary', 'salary requirement', 'compensation expectation', 'desired salary', 'what are your salary', 'pay expectation'],
  referralSource: ['how did you hear', 'referral source', 'where did you hear', 'how did you find', 'referred by'],
  gender: ['what is your gender', 'i identify my gender', 'gender'],
  raceEthnicity: ['race', 'ethnicity', 'race/ethnicity', 'i identify my race'],
  veteran: ['veteran', 'protected veteran', 'served in the military'],
  disability: ['disability', 'disabled', 'have a disability'],
  linkedinUrl: ['linkedin'],
  githubUrl: ['github'],
  portfolioUrl: ['portfolio', 'personal website', 'personal site'],
};

/** Ambiguous short phrasings that must only match via contains, not overlap. */
const CONTAINS_ONLY = new Set([
  'country', 'city', 'gender', 'what is your gender', 'i identify my gender', 'race',
  'ethnicity', 'race/ethnicity', 'i identify my race', 'veteran', 'disability',
  'linkedin', 'github', 'portfolio', 'university', 'college', 'school', 'notice',
  'relocate', 'degree', 'salary',
]);

function normalizeQuestion(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s/]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function keywords(s) {
  return new Set(normalizeQuestion(s).split(' ').filter((w) => w.length > 2));
}

/**
 * issue #90: contains-match at token boundaries. Normalized text separates
 * tokens with spaces and slashes, so a phrasing must match whole tokens only —
 * a plain substring hit makes `city` match inside "ethni**city**" (Race /
 * Ethnicity would fill the City answer).
 */
function includesPhrase(text, p) {
  return new RegExp(`(?:^|[/\\s])${p}(?:$|[/\\s])`).test(text);
}

/**
 * Fuzzy-match a form question against the standard question set.
 * @param {{ label?: string, name?: string, placeholder?: string, type?: string }} question
 * @returns {string|null} the standard answer key, or null when the question
 *   is not a well-known standard question
 */
function matchStandardKey(question) {
  const label = normalizeQuestion(question.label);
  const text = normalizeQuestion([question.label, question.name, question.placeholder].filter(Boolean).join(' '));
  if (!text) return null;
  let best = null;
  let bestScore = 0;
  let bestWords = 0;
  for (const [key, phrasings] of Object.entries(STANDARD_PHRASINGS)) {
    for (const phrasing of phrasings) {
      let score = 0;
      let words = 0;
      if (phrasing.startsWith('=')) {
        // issue #90: '='-prefixed phrasings are label-equality-only (the
        // field-mapping.js convention). The '=' must not be normalized away —
        // that would leave a bare keyword that over-matches ("Last Company").
        const eq = normalizeQuestion(phrasing.slice(1));
        if (eq && label === eq) {
          score = 1.0;
          words = 1;
        }
      } else {
        const p = normalizeQuestion(phrasing);
        words = p.split(' ').length;
        if (includesPhrase(text, p)) {
          score = 0.6 + Math.min(words, 5) * 0.08;
        } else if (!CONTAINS_ONLY.has(p)) {
          const pk = keywords(phrasing);
          const overlap = [...pk].filter((w) => text.includes(w)).length;
          if (pk.size > 0 && overlap / pk.size >= 0.6) score = 0.5 + overlap / pk.size * 0.2;
        }
      }
      // equal scores: the longer matched phrasing is the more specific signal
      // (relocationCities' "are you willing to relocate to" outranks
      // relocation's "are you willing to relocate" on the cities question)
      if (score > bestScore || (score > 0 && score === bestScore && words > bestWords)) {
        bestScore = score;
        bestWords = words;
        best = key;
      }
    }
  }
  return bestScore >= 0.5 ? best : null;
}

/**
 * Get the stored standard answer for a form question.
 * @param {{ label?: string, name?: string, placeholder?: string }} question
 * @param {import('../shared/ipc').Profile} profile
 * @returns {{ key: string, value: string } | null} null when the question is
 *   not standard or the user has not stored an answer
 */
function matchStandardAnswer(question, profile) {
  const key = matchStandardKey(question);
  if (!key) return null;
  const answers = (profile && profile.standardAnswers) || {};
  const value = String(answers[key] || '').trim();
  if (!value) return null;
  return { key, value };
}

/**
 * Standard-answer text for the LLM prompt: only the answers the user stored,
 * phrased as authoritative facts. Never invents entries.
 * @param {import('../shared/ipc').Profile} profile
 * @returns {Record<string, string>} {} when nothing is stored
 */
function standardAnswersForPrompt(profile) {
  const answers = (profile && profile.standardAnswers) || {};
  const out = {};
  for (const key of STANDARD_KEYS) {
    const v = String(answers[key] || '').trim();
    if (v) out[key] = v;
  }
  return out;
}

module.exports = { STANDARD_GROUPS, STANDARD_KEYS, STANDARD_PHRASINGS, matchStandardKey, matchStandardAnswer, standardAnswersForPrompt };
