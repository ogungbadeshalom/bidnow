"""BidNow AI-agent sidecar: browser-use driven form filling.

Contract (with src/main/agent-sidecar.js):
  stdin : one JSON object
          { url, profile, resumePath?, llm?: { baseUrl, apiKey, model } }
  stdout: one JSON object (the LAST one on stdout is the result)
          { ok: true,  ran: true, filled: [{label, value}], notes, unfilled_required: [str] }
          { ok: false, ran: bool, error }
  stderr: free-form progress lines (forwarded to run.log)

`ran` tells the pipeline whether the browser actually ran: false means the
sidecar failed before any browser opened (bad request, missing API key,
spawn/import failure), true means the agent ran but could not finish.

Behavior (VISION.md):
  - headed browser only (headless=False)
  - fills the application form from the profile, uploads the resume when a
    file input exists, then STOPS before the final submit — the user always
    clicks Submit themselves in AI mode
  - no CAPTCHA solving, no bot-detection evasion (captcha_solver disabled)
  - profile data reaches only the configured LLM and the target page
"""

import json
import re
import sys
from typing import Any

RESULT = {"ok": False, "error": "sidecar did not produce a result"}


def emit_progress(line: str) -> None:
    print(line, file=sys.stderr, flush=True)


def emit_result(result: dict[str, Any]) -> None:
    print(json.dumps(result), flush=True)


def extract_filled(history: Any) -> list[dict[str, str]]:
    """Pull the fields the agent actually typed/selected from the run history.

    browser-use records each browser action as one object per step with a
    discriminated-union attribute (input_text.text, select_option.option, ...).
    We only report what we can read off the actions — no guessing from the
    LLM's final message.
    """
    filled: list[dict[str, str]] = []
    try:
        for step in getattr(history, "history", None) or []:
            for action in getattr(step, "action_results", lambda: [])():
                actions = getattr(action, "model_actions", None) or getattr(action, "actions", None) or []
                for act in actions:
                    if act is None:
                        continue
                    input_text = getattr(act, "input_text", None)
                    if input_text is not None and getattr(input_text, "text", None):
                        filled.append({"label": getattr(act, "label", "") or "field", "value": str(input_text.text)})
                        continue
                    select_option = getattr(act, "select_option", None)
                    if select_option is not None:
                        option = getattr(select_option, "option", None)
                        if option:
                            filled.append({"label": getattr(act, "label", "") or "field", "value": str(option)})
                        continue
                    click = getattr(act, "click_element", None) or getattr(act, "click", None)
                    if click is not None and getattr(click, "label", None):
                        filled.append({"label": str(click.label), "value": "clicked"})
    except Exception:
        return filled  # never let extraction kill a successful fill
    return filled


def _stop_browser(browser: Any) -> None:
    try:
        import asyncio

        asyncio.run(browser.stop())
    except Exception:
        pass


def build_task(url: str, profile: dict[str, Any], resume_path: str | None) -> str:
    """Minimal task prompt: profile fields + goal, no page dumps."""
    profile_json = json.dumps({k: v for k, v in profile.items() if k not in ("llm", "resumePath") and v})
    full_name = str(profile.get("fullName") or "").strip()
    first = str((profile.get("standardAnswers") or {}).get("firstName") or "").strip()
    last = str((profile.get("standardAnswers") or {}).get("lastName") or "").strip()
    # issue #78: explicit name rules. Splitting fullName by whitespace is a
    # guess ("San Francisco" is not First "San" / Last "Francisco"): the
    # user's stored firstName/lastName are authoritative when present, and
    # otherwise the full name goes in Full Name fields only.
    name_rules = [
        "NAME RULES (important):",
        "- 'Full Name' fields: use the fullName from the profile exactly.",
        "- 'First Name' fields: use the profile's firstName if present."
        + (f" In this profile firstName is: {first}" if first else ""),
        "- 'Last Name' fields: use the profile's lastName if present."
        + (f" In this profile lastName is: {last}" if last else ""),
        "- Do NOT split, abbreviate, or rearrange the fullName to invent a "
        "first or last name. If the profile has no firstName/lastName and "
        "the form requires one, use the fullName as given (or leave it for "
        "the user) rather than guessing.",
    ]
    lines = [
        f"Go to {url} and find the job application form (it may be behind an "
        "'Apply' button or inside an iframe).",
        "Fill in the application form fields using ONLY this profile data:",
        profile_json,
    ]
    if full_name:
        lines += name_rules
    if resume_path:
        lines.append(
            f"If the form has a resume/CV file upload, upload the file at: {resume_path}"
        )
    lines += [
        "Answer any required custom questions briefly and truthfully using only "
        "the profile data; if a question cannot be answered from the profile, "
        "leave it empty.",
        "Do NOT create accounts, do NOT click any final submit / 'Submit "
        "application' button. STOP as soon as the form is filled (or you "
        "determine it cannot be filled) and report which fields you filled.",
        # issue #56: completeness verification — the agent must audit the form
        # before stopping and report every required field left empty, so the
        # app can tell the user exactly what is missing and why. Never leave a
        # required field empty without naming it in the final report.
        "BEFORE stopping, audit the form: list every required field that is "
        "still empty or unselected (inputs, dropdowns, radio groups, "
        "checkboxes, file uploads). Include that list in your final report as "
        "'Unfilled required fields: ...' (say 'none' when everything required "
        "is filled).",
    ]
    return "\n".join(lines)


def main() -> int:
    try:
        req = json.loads(sys.stdin.readline())
    except Exception as err:
        emit_result({"ok": False, "ran": False, "error": f"invalid request JSON: {err}"})
        return 1

    url = req.get("url") or ""
    profile = req.get("profile") or {}
    resume_path = req.get("resumePath")
    llm = req.get("llm") or {}
    if not url:
        emit_result({"ok": False, "ran": False, "error": "missing url"})
        return 1
    if not llm.get("apiKey"):
        emit_result({"ok": False, "ran": False, "error": "no LLM API key configured (Profile Data > AI)"})
        return 1

    # set once a headed browser exists; then the process must stay alive after
    # the result until stdin closes (issue #35) so the user can review and
    # click Submit in the open window — the Node bridge closes stdin on Resume
    browser_open = False

    try:
        # imports are lazy so a bad request still produces a clean JSON error
        from browser_use import Agent, Browser, ChatOpenAI

        chat_llm = ChatOpenAI(
            llm.get("model") or "deepseek-v4-flash",
            base_url=llm.get("baseUrl") or "https://freeinference.org/v1",
            api_key=llm.get("apiKey"),
        )
        # headed always (VISION.md); no captcha solver is used (local
        # Chromium has none) — no CAPTCHA solving, no bot-detection evasion
        browser = Browser("chromium", headless=False)
        browser_open = True
        agent = Agent(
            build_task(url, profile, resume_path),
            llm=chat_llm,
            browser=browser,
        )
        emit_progress("[sidecar] agent starting")
        try:
            history = agent.run_sync()
        except Exception as err:
            # the browser opened but the run died — ran:true so the pipeline
            # reports needs-attention (page may still be open), never failed.
            # Close the browser here: nothing is left to review.
            if browser_open:
                _stop_browser(browser)
            emit_result({"ok": False, "ran": True, "error": f"{type(err).__name__}: {err}"})
            return 1
        # the loop reports LLM auth/network/model failures through
        # history.status == 'error' (with .error set), not by raising
        status = getattr(history, "status", "completed")
        error = getattr(history, "error", None)
        if status != "completed" or error:
            # issue #77: a transient LLM failure (e.g. deepseek-v4-flash 503
            # bursts) ends the run with status 'error' after browser-use's one
            # provider retry — that must not discard the fields already filled.
            # Salvage what history shows was filled and report it, keeping the
            # browser open for the user to review (the pipeline pauses on the
            # success path, which is exactly the 'needs attention' pause the
            # vision asks for when something is left to finish by hand).
            filled = extract_filled(history)
            if filled:
                emit_progress(
                    f"[sidecar] agent run failed (status {status}: {error or 'unknown error'}) "
                    f"— reporting {len(filled)} field(s) already filled"
                )
                emit_result(
                    {
                        "ok": True,
                        "ran": True,
                        "filled": filled,
                        "notes": f"agent stopped early: {error or status}. Fields already filled are listed; review the form and fill anything missing before submitting.",
                    }
                )
                if browser_open:
                    emit_progress("[sidecar] keeping browser open — waiting for Resume")
                    sys.stdin.readline()
                _stop_browser(browser)
                return 0
            if browser_open:
                _stop_browser(browser)
            emit_result(
                {
                    "ok": False,
                    "ran": True,
                    "error": f"agent run failed (status {status}): {error or 'unknown error'}",
                }
            )
            return 1
        filled = extract_filled(history)
        notes = ""
        unfilled_required: list[str] = []
        if history is not None:
            try:
                final = history.final_result()
                if final:
                    # issue #75: keep the full report (the completeness
                    # manifest sits at the tail and a 500-char cut hid it);
                    # the run.log line still trims to one readable entry.
                    notes = str(final)
            except Exception:
                pass
        # issue #75: emit the manifest as a structured field so the pipeline
        # does not depend on a regex surviving inside truncated notes
        # issue #102: re.DOTALL — the manifest is a multi-line bullet list
        # (that is the shape the task prompt asks for), and without DOTALL
        # `.` stops at the header's newline, capturing only the first bullet.
        match = re.search(
            r"unfilled required fields:?\s*(.+)",
            notes or "",
            re.IGNORECASE | re.DOTALL,
        )
        if match:
            text = match.group(1).strip()
            if text and not re.match(r"none\b", text, re.IGNORECASE):
                unfilled_required = [
                    item.strip(" -")
                    for item in re.split(r"(?:;|\n(?=\s*[-•])|^[-•]\s*)", text)
                    if item.strip(" -")
                ]
        emit_progress(f"[sidecar] agent finished (stopped before submit) — {len(filled)} field(s) filled")
        emit_result({
            "ok": True,
            "ran": True,
            "filled": filled,
            "notes": notes or "form fill finished; review before submitting",
            "unfilled_required": unfilled_required,
        })
        # issue #35: keep the headed browser open for the user to review and
        # click Submit — block until the Node bridge closes stdin (Resume
        # clicked) or the process is killed. Only when a browser is actually
        # open; without one there is nothing to review, so exit immediately.
        if browser_open:
            emit_progress("[sidecar] keeping browser open — waiting for Resume")
            sys.stdin.readline()
        _stop_browser(browser)
        return 0
    except Exception as err:
        # lazy import / browser construction failed: no browser ever opened
        emit_result({"ok": False, "ran": False, "error": f"{type(err).__name__}: {err}"})
        return 1


if __name__ == "__main__":
    sys.exit(main())
