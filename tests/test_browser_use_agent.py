"""Reproduction + unit tests for sidecar/browser_use_agent.py.

browser_use is imported lazily inside main(), so we can stub it in
sys.modules and drive main() end-to-end with a scripted fake history.
Run with: py -3 -m unittest tests.test_browser_use_agent -v
"""

import io
import json
import sys
import types
import unittest
from unittest import mock

sys.path.insert(0, "sidecar")

import browser_use_agent  # noqa: E402


def install_fake_browser_use(history):
    """Stub the browser_use module so Agent.run_sync returns `history`."""
    mod = types.ModuleType("browser_use")

    class Browser:
        def __init__(self, *a, **k):
            pass

        async def stop(self):
            pass

    class ChatOpenAI:
        def __init__(self, *a, **k):
            pass

    class Agent:
        def __init__(self, *a, **k):
            pass

        def run_sync(self):
            return history

    mod.Agent = Agent
    mod.Browser = Browser
    mod.ChatOpenAI = ChatOpenAI
    sys.modules["browser_use"] = mod


def make_history_with_input_text(filled_text):
    """Scripted fake history: one step containing an input_text action."""

    class InputText:
        text = filled_text

    class Action:
        input_text = InputText()

    class ActionResult:
        model_actions = [Action()]
        extracted_content = None

    class Step:
        def action_results(self):
            return [ActionResult()]

    class History:
        status = "completed"
        error = None
        history = [Step()]

        def final_result(self):
            return "filled the form"

    return History()


def run_main_with(req):
    """Run sidecar main() with req on stdin; return the JSON result it printed."""
    instream = io.StringIO(json.dumps(req) + "\n")
    outstream = io.StringIO()
    with mock.patch.object(sys, "stdin", instream), mock.patch.object(sys, "stdout", outstream):
        browser_use_agent.main()
    lines = [l for l in outstream.getvalue().splitlines() if l.strip().startswith("{")]
    return json.loads(lines[-1])


REQ = {
    "url": "https://boards.greenhouse.io/jobs/1",
    "profile": {"fullName": "Test User"},
    "llm": {"baseUrl": "https://x/v1", "apiKey": "sk-test", "model": "m"},
}


class TestFilledExtraction(unittest.TestCase):
    def test_filled_fields_are_extracted_from_action_history(self):
        """Bug 2: filled is declared but never appended — stays empty."""
        history = make_history_with_input_text("Test User")
        install_fake_browser_use(history)
        result = run_main_with(REQ)
        self.assertTrue(result["ok"], result)
        self.assertEqual(len(result["filled"]), 1, "input_text action must be reported as filled")
        self.assertEqual(result["filled"][0]["value"], "Test User")

    def test_filled_is_empty_when_agent_did_nothing(self):
        install_fake_browser_use(types.SimpleNamespace(status="completed", error=None, history=[], final_result=lambda: None))
        result = run_main_with(REQ)
        self.assertTrue(result["ok"])
        self.assertEqual(result["filled"], [])


class TestRanFlag(unittest.TestCase):
    def test_missing_api_key_reports_ran_false(self):
        """Bug 1 (sidecar half): no browser was ever opened -> ran must be false/absent."""
        result = run_main_with({"url": "https://x/1", "profile": {}, "llm": {}})
        self.assertFalse(result["ok"])
        self.assertFalse(result.get("ran", False), "no-browser failure must not claim ran:true")

    def test_agent_run_failure_reports_ran_true(self):
        """A run_sync failure means the browser opened — ran must be true."""

        class Agent:
            def __init__(self, *a, **k):
                pass

            def run_sync(self):
                raise RuntimeError("browser closed unexpectedly")

        mod = types.ModuleType("browser_use")
        mod.Agent = Agent
        mod.Browser = lambda *a, **k: types.SimpleNamespace(stop=lambda: None)
        mod.ChatOpenAI = lambda *a, **k: None
        sys.modules["browser_use"] = mod
        result = run_main_with(REQ)
        self.assertFalse(result["ok"])
        self.assertTrue(result.get("ran", False), "browser opened, so ran must be true")


FINAL_BODY = (
    "Form filled as far as the profile allows.\n**Filled fields (verified via DOM values and screenshot):**\n"
    "- Resume/CV: uploaded `daniel morgan.pdf`\n"
    "- Links: LinkedIn https://linkedin.com/in/john-smith, GitHub https://github.com/john-smith, Portfolio https://example.com\n"
    "- Name, email, phone, location all filled.\n"
    "- Referred by: John Smith (Employee referral).\n"
    "- Additional comments: I have been following the company's work on privacy-preserving analytics for several years.\n"
    "Unfilled required fields: Why do you want to work here?"
)

assert len(FINAL_BODY) > 500, "fixture must exceed the 500-char cap to reproduce issue #75"
LONG_FINAL = FINAL_BODY


class TestUnfilledManifest(unittest.TestCase):
    """Issue #75: the completeness manifest must survive into the result."""

    def _with_final(self, final):
        history = make_history_with_input_text("Test User")
        history.final_result = lambda: final
        install_fake_browser_use(history)
        return run_main_with(REQ)

    def test_manifest_survives_when_final_report_exceeds_500_chars(self):
        result = self._with_final(LONG_FINAL)
        self.assertTrue(result["ok"], result)
        self.assertIn("Unfilled required fields: Why do you want to work here?", result["notes"])

    def test_unfilled_required_is_a_structured_field(self):
        result = self._with_final(LONG_FINAL)
        self.assertEqual(result["unfilled_required"], ["Why do you want to work here?"])

    def test_unfilled_required_empty_when_none(self):
        result = self._with_final("All required fields filled. Unfilled required fields: none")
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["unfilled_required"], [])

    def test_multi_line_bullet_manifest_captures_every_item(self):
        """Issue #102: the task prompt tells the agent to report the manifest
        as 'Unfilled required fields:' followed by a bullet list — the normal
        output shape is multi-line, and every bullet must land in the
        structured field, not just the first one."""
        final = (
            "Form filled as far as the profile allows.\n"
            "- First Name: filled\n"
            "- Resume: uploaded\n"
            "Unfilled required fields:\n"
            "- Phone number\n"
            "- Why do you want to work here?\n"
            "- Portfolio URL"
        )
        result = self._with_final(final)
        self.assertTrue(result["ok"], result)
        self.assertEqual(
            result["unfilled_required"],
            ["Phone number", "Why do you want to work here?", "Portfolio URL"],
        )

    def test_single_line_semicolon_manifest_still_captures_every_item(self):
        # the inline one-line shape must keep working
        final = "Unfilled required fields: Phone number; Portfolio URL"
        result = self._with_final(final)
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["unfilled_required"], ["Phone number", "Portfolio URL"])


def make_error_history(status_error_message, filled_text=None):
    """Scripted fake history: run ended with status 'error' (e.g. LLM 503)
    after optionally filling some fields."""
    if filled_text is None:
        steps = []
    else:
        steps = make_history_with_input_text(filled_text).history

    class History:
        status = "error"
        error = status_error_message
        history = steps

        def final_result(self):
            return None

    return History()


class TestPartialFillOnError(unittest.TestCase):
    """Issue #77: a ModelUnavailableError (503) mid-run ends the run with
    status 'error' — the fields already filled must not be discarded, and the
    open browser must stay open for the user to review (needs-attention pause,
    not a discarded run)."""

    def test_provider_unavailable_with_partial_fill_reports_ok_with_fields(self):
        history = make_error_history("ModelUnavailableError: 503", "Test User")
        install_fake_browser_use(history)
        result = run_main_with(REQ)
        self.assertTrue(result["ok"], result)
        self.assertEqual(len(result["filled"]), 1)
        self.assertIn("unavailable", result.get("notes", "").lower())

    def test_provider_unavailable_with_no_fill_still_fails(self):
        history = make_error_history("ModelUnavailableError: 503")
        install_fake_browser_use(history)
        result = run_main_with(REQ)
        self.assertFalse(result["ok"])
        self.assertIn("503", result.get("error", ""))

    def test_other_error_with_partial_fill_also_reports_partial(self):
        # any mid-run death keeps what was filled, whatever the cause
        history = make_error_history("SomeOtherError: boom", "Test User")
        install_fake_browser_use(history)
        result = run_main_with(REQ)
        self.assertTrue(result["ok"], result)
        self.assertEqual(len(result["filled"]), 1)


if __name__ == "__main__":
    unittest.main()
