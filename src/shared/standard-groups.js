'use strict';

/* global window */
// Dual environment: required by main (CommonJS) and loaded in the renderer
// as a plain script — the window publish below is typeof-guarded.

/**
 * Schema of the Standard Answers section (issue #60), shared between the
 * main process (standard-answers.js) and the plain-script renderer (no
 * bundler — window global + CommonJS export, same pattern as ipc.js).
 *
 * Groups the standard question set into editable fieldsets for Profile Data.
 */

const STANDARD_GROUPS = [
  {
    id: 'name',
    title: 'Name',
    fields: [
      // issue #78: authoritative first/last names. Forms asking for First
      // Name / Last Name get exactly these — never a guessed split of
      // fullName ("San Francisco" is not First "San" / Last "Francisco").
      { key: 'firstName', label: 'First name', placeholder: 'First name as on legal documents' },
      { key: 'lastName', label: 'Last name', placeholder: 'Last name / family name' },
    ],
  },
  {
    id: 'location',
    title: 'Location & work authorization',
    fields: [
      { key: 'country', label: 'Country', placeholder: 'United States' },
      { key: 'city', label: 'City', placeholder: 'San Francisco' },
      { key: 'workAuthorization', label: 'Work authorization in country of residence', placeholder: 'Authorized to work in the US' },
      { key: 'visaSponsorship', label: 'Visa sponsorship needed now/future', placeholder: 'No' },
      { key: 'visaSponsorshipFuture', label: 'Visa sponsorship in the future', placeholder: 'No' },
      { key: 'relocation', label: 'Willing to relocate', placeholder: 'Yes' },
      { key: 'relocationCities', label: 'Relocation cities (optional)', placeholder: 'NYC, Boston' },
    ],
  },
  {
    id: 'experience',
    title: 'Experience & education',
    fields: [
      { key: 'yearsOfExperience', label: 'Total years of experience', placeholder: '5' },
      { key: 'degree', label: 'Highest degree', placeholder: 'BSc Computer Science' },
      { key: 'university', label: 'University', placeholder: 'MIT' },
      { key: 'graduationYear', label: 'Graduation year', placeholder: '2020' },
      { key: 'currentCompany', label: 'Current company', placeholder: 'Acme Inc' },
      { key: 'currentTitle', label: 'Current title', placeholder: 'Senior Engineer' },
      { key: 'noticePeriod', label: 'Notice period', placeholder: '2 weeks' },
      { key: 'earliestStartDate', label: 'Earliest start date', placeholder: 'Immediately' },
    ],
  },
  {
    id: 'compensation',
    title: 'Compensation & referral (all optional)',
    fields: [
      { key: 'salaryExpectation', label: 'Salary expectation (leave blank to leave blank)', placeholder: '' },
      { key: 'referralSource', label: 'How did you hear about us?', placeholder: 'LinkedIn' },
    ],
  },
  {
    id: 'demographics',
    title: 'US demographics (all optional; "prefer not to say" is a valid answer)',
    fields: [
      { key: 'gender', label: 'Gender', placeholder: 'Female / prefer not to say' },
      { key: 'raceEthnicity', label: 'Race / ethnicity', placeholder: 'Asian / prefer not to say' },
      { key: 'veteran', label: 'Veteran status', placeholder: 'No / prefer not to say' },
      { key: 'disability', label: 'Disability status', placeholder: 'No / prefer not to say' },
    ],
  },
  {
    id: 'profiles',
    title: 'Profiles & links',
    fields: [
      { key: 'linkedinUrl', label: 'LinkedIn URL', placeholder: 'https://linkedin.com/in/…' },
      { key: 'githubUrl', label: 'GitHub URL', placeholder: 'https://github.com/…' },
      { key: 'portfolioUrl', label: 'Portfolio / personal site URL', placeholder: 'https://…' },
    ],
  },
];

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { STANDARD_GROUPS };
}
if (typeof window !== 'undefined' && !window.STANDARD_GROUPS) {
  window.STANDARD_GROUPS = STANDARD_GROUPS;
}
