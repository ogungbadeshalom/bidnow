# Vision

BidNow is a dead-simple Electron desktop app that applies to jobs for you. Open it, no login, no signup, no onboarding. Save your profile once, paste job links, click Apply Now, and watch a real browser window fill and submit each application using your data.

## Goals
- Ship a working v1 with two sidebar tabs: **Profile Data** and **Apply Now**
- Profile Data: fill everything manually or upload a resume (PDF/DOCX) that's parsed into editable fields; persists locally between launches
- Apply Now: multi-line textarea (one link per line) + "Apply Now" button; live per-link status (queued → filling → submitted / failed / needs attention)
- On Apply, launch a visible Playwright Chromium window outside the app, process links one by one: reach the form, map fields to profile data, upload resume, submit, confirm success
- Fields with no confident match (custom questions) are answered by an LLM (DeepSeek, OpenAI-compatible) using the profile JSON
- Reliably handle Greenhouse, Lever and Ashby first; generic best-effort matching for everything else
- Package for Windows via electron-builder

## Target users
- Job seekers mass-applying who want to stop retyping the same info into every form
- They need: zero setup friction, full visibility into what's being submitted, and their data staying on their machine

## Principles
- Small, well-tested changes
- Keep the public API stable (IPC channels between main and renderer, and the profile JSON schema)
- Simple over clever: no backend, no database, no accounts — one local JSON file in Electron's `userData`
- Main process owns Playwright and file I/O; renderer only talks to it through typed IPC via preload + contextBridge
- One bad link never kills the run: fail that link with a clear reason and move on
- When blocked (CAPTCHA, login wall, unknown step), pause, mark "needs attention", leave the page open for the user, resume on their click
- Human-like delays between actions; the browser always runs headed so the user can watch

## Out of scope
- Logins, signups, user accounts, cloud sync, telemetry or analytics
- Any server or hosted backend
- CAPTCHA solving or bot-detection evasion
- Job scraping, job discovery or recommendations
- Headless/background applying
- Multiple profiles, teams, or billing
- Browser extensions or a web version

## Quality bar
- Every behaviour change comes with tests
- CI is green before merge
- Field-mapping logic has unit tests against saved HTML fixtures of Greenhouse, Lever and Ashby forms
- Resume parsing has tests with sample PDF and DOCX files
- App launches with `npm run dev` and builds with `npm run build` on a clean clone
- Every run writes a local log file for debugging

## Protected areas
Paths (globs in backticks) and topics that always need a human. The factory never merges
changes that touch them; they go to your inbox.
- `**/storage/**` (profile data schema and persistence)
- `**/preload/**` (IPC surface)
- `electron-builder.*`
- `.github/workflows/**`
- `LICENSE`
- Anything that sends profile data off the device (LLM calls, new network requests)
- Changes to submit/confirm logic
- licensing
