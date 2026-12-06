# BidNow live multi-ATS verification — 2026-12-06

Tested on main 9f0b050, test profile (fake data), test PDF resume, LLM enabled
(freeinference.org, deepseek-v4-flash). The harness (tmp-verify/live-run.js) reuses the
real pipeline logic but STOPS at the submit step and screenshots the filled form —
no application was ever submitted.

## Results

| # | Link | ATS | Filled | Resume | Stopped at | Screenshot |
|---|------|-----|--------|--------|------------|-----------|
| 1 | Chime (Greenhouse direct) | greenhouse | 13 (+ resume) | ✅ uploaded | submit step — 1 required unanswered (race/ethnicity select, no matching option) | 1-greenhouse-chime-filled.png |
| 2 | Palantir (Lever) | lever | 9 (+ resume) | ✅ uploaded | submit step — 6 required unanswered (card-format questions the mapper can't label) | 2-lever-palantir-filled.png |
| 3 | Plaid ML (Ashby) | ashby | 6 (+ resume) | ✅ uploaded | submit step — "Current/Last Company" mis-mapped to lastName, skipped (issue #41) | 3-ashby-plaid-a-filled.png |
| 4 | Plaid TSE (Ashby) | ashby | 6 (+ resume) | ✅ uploaded | same as #3 | 4-ashby-plaid-b-filled.png |
| 5 | Asana (careers page → Greenhouse iframe) | greenhouse | 15 (+ resume) | ✅ uploaded | submit step — 4 required unanswered (export-control Yes/No, arbitration agreement) | 5-asana-greenhouse-filled.png |

All 5 stopped at the submit step, as required. No submission was clicked.

## ATS coverage

- **Greenhouse — works fully.** Direct job-boards pages and employer-hosted iframes
  (Asana) both reach the form; fields map, resume uploads, LLM answers custom
  questions (with profile customAnswers present), selects only filled on confident
  option matches.
- **Lever — works, mostly.** Apply click, 7 profile fields, resume upload all work.
  Required "cards[uuid][fieldN]" questions (EEO/work-auth blocks) remain unanswered —
  the mapper can't get a human label for them (issue-grade gap; needs-attention reason
  shows raw ids).
- **Ashby — works after a retry.** Clicking Apply navigates to /application and the
  form fills + uploads fine. But the SPA can hang on its loader when the CDN is flaky
  (3 of 6 attempts); the pipeline then reports "no form fields found" without retrying
  (issue #43).

## Error-handling test (tab closed mid-run)

Two scenarios, both on the Lever link while a second link was queued behind it:

1. **Tab closed right after navigation**: page use after close throws Playwright's
   "Target page, context or browser has been closed"; the per-link try/catch converts
   it to a failed status with that reason; the next link ran normally; browser closed
   cleanly at end of run. No hang, no crash. ✅
2. **Tab closed mid-fill (7 fields + resume done)**: same — clean per-link failure,
   run continued to the Ashby link and completed it. ✅

Caveat: this harness caught the error the same way the real pipeline does (per-link
try/catch in runLinks). The one gap vs. the real app: the Electron UI would show the
link as "failed" with a Playwright-internal reason string ("Target page, context or
browser has been closed") rather than a human explanation — acceptable, not a hang.

## Defects filed

- #41 field-mapping: 'last' token matches "Current/Last Company"; location matches
  race/ethnicity demographic field
- #42 pipeline logs "answered custom question via LLM" even when the select fill failed
- #43 Ashby SPA hang → misleading "no form fields found" (no retry)
- #44 needs-attention reason quality (ATS detected / Apply clicked not surfaced)

## Notes

- LLM answering needs profile `customAnswers` for factual questions (country,
  sponsorship, demographics). With an empty profile the model correctly returns
  NO_ANSWER and those questions land in needs-attention — by design, but users should
  be told to fill customAnswers for common questions.
- Ashby "Current/Last Company" was matched to the lastName profile value — in the
  live run the fill failed (selector), so nothing was typed; on other pages this
  mis-map could type a wrong value (issue #41).
