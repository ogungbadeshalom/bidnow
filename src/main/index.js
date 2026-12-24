'use strict';

const path = require('path');
const fs = require('fs');

// Resume file types accepted by the picker dialog and the parse handler.
const RESUME_EXTENSIONS = ['pdf', 'docx', 'doc'];
const { app, BrowserWindow, ipcMain, dialog } = require('electron');
const { IPC } = require('../shared/ipc');
const { ProfileStore } = require('./profile-store');
const { RunLog } = require('./run-log');
const { runLinks, parseLinksWithReport } = require('./pipeline');
const { runAgentLinks } = require('./agent-pipeline');
const { testLlmConnection } = require('./llm');
const { parseResume } = require('./resume-parser');

let profileStore;
let runLog;
let resumeResolve = null;

/** All-empty parse result matching the ParsedResume typedef in shared/ipc.js. */
function emptyParsedResume() {
  return { fullName: '', email: '', phone: '', location: '', experienceSummary: '', skills: [] };
}

function userDataDir() {
  // Keep test/dev data next to the app when a dir is provided; real app uses userData.
  return process.env.BIDNOW_DATA_DIR || app.getPath('userData');
}

/** Boolean "a key is stored", for the renderer indicator — never the key itself. */
function hasSavedKey(llm) {
  return Boolean(llm && typeof llm === 'object' && llm.apiKey);
}

function registerIpc() {
  // The saved LLM API key stays in the main process (see llm.js). The renderer
  // treats an empty key field as "keep saved key", so stripping it here keeps
  // the profile form working without ever exposing the key to the renderer.
  ipcMain.handle(IPC.PROFILE_GET, () => {
    const profile = profileStore.load();
    const { apiKey, ...llm } = profile.llm || {};
    return { ...profile, llm: { ...llm, apiKeySaved: hasSavedKey(profile.llm) } };
  });

  // The renderer redacts PROFILE_GET, so its savedLlm.apiKey is always ''.
  // An empty incoming llm.apiKey therefore means "keep the stored key"
  // (issue #57), not "erase it" — main restores the stored key before
  // persisting, and strips the key from the response so it never reaches
  // the renderer even though save() returns the merged profile.
  //
  // Erasing the key (issue #66) is explicit: llm.removeApiKey === true.
  // A newly typed key wins over the sentinel, so "replace" and "remove"
  // never conflict. Responses carry llm.apiKeySaved (boolean) so the
  // renderer can show whether a key is stored without ever seeing it.
  ipcMain.handle(IPC.PROFILE_SAVE, (_event, profile) => {
    const incoming = profile && typeof profile === 'object' ? profile : {};
    const llm = incoming.llm && typeof incoming.llm === 'object' ? incoming.llm : null;
    const removeKey = Boolean(llm && llm.removeApiKey === true);
    if (llm) delete llm.removeApiKey;
    const stored = profileStore.load().llm || {};
    if (llm && !llm.apiKey) {
      llm.apiKey = removeKey ? '' : stored.apiKey || '';
    }
    const saved = profileStore.save(incoming);
    const { apiKey, ...savedLlm } = saved.llm || {};
    return { ...saved, llm: { ...savedLlm, apiKeySaved: hasSavedKey(saved.llm) } };
  });

  ipcMain.handle(IPC.LOG_GET, () => runLog.read());

  // Native file picker for the resume. Runs in main because only main can
  // open OS dialogs and return a real filesystem path. Cancelled dialog
  // resolves to null so the renderer leaves the field untouched.
  ipcMain.handle(IPC.RESUME_PICK, async (event) => {
    const result = await dialog.showOpenDialog(BrowserWindow.fromWebContents(event.sender), {
      title: 'Select resume',
      filters: [{ name: 'Resume', extensions: RESUME_EXTENSIONS }],
      properties: ['openFile'],
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    return result.filePaths[0];
  });

  // Parse the resume at the given path into profile fields. Runs in main
  // (file I/O + parsing stay off the renderer); malformed files return an
  // empty parse result, never a thrown error to the renderer. Enforces the
  // same resume extension allowlist as RESUME_PICK (issue #67) and rejects
  // directories, so an arbitrary path is never read or parsed.
  ipcMain.handle(IPC.RESUME_PARSE, async (_event, filePath) => {
    if (typeof filePath !== 'string' || filePath.trim() === '') return emptyParsedResume();
    if (!RESUME_EXTENSIONS.includes(path.extname(filePath).toLowerCase().replace(/^\./, ''))) {
      return emptyParsedResume();
    }
    try {
      if ((await fs.promises.stat(filePath)).isDirectory()) return emptyParsedResume();
      const parsed = await parseResume(filePath);
      return parsed && typeof parsed === 'object' ? parsed : emptyParsedResume();
    } catch {
      return emptyParsedResume();
    }
  });

  // One cheap LLM connectivity call. Runs in main so the API key never
  // reaches the renderer; env vars override whatever was typed. An empty
  // key from the renderer means "use the saved key" — PROFILE_GET is
  // redacted, so the renderer cannot supply it (issue #57).
  ipcMain.handle(IPC.LLM_TEST, (_event, settings) => {
    const saved = profileStore.load().llm || {};
    const s = settings && typeof settings === 'object' ? settings : {};
    return testLlmConnection({
      baseUrl: s.baseUrl || saved.baseUrl || undefined,
      apiKey: process.env.BIDNOW_LLM_KEY || s.apiKey || saved.apiKey || undefined,
      model: s.model || saved.model || undefined,
    });
  });

  // user handled a needs-attention link in the open browser window
  ipcMain.handle(IPC.APPLY_RESUME, () => {
    if (resumeResolve) {
      const resolve = resumeResolve;
      resumeResolve = null;
      resolve();
    }
    return { ok: true };
  });

  // The pause is cancel-aware (issue #89): if the user already clicked Cancel
  // while the link was still filling, the flag is set before any pause exists
  // — resolve immediately instead of parking the link forever.
  const waitForResume = () =>
    new Promise((resolve) => {
      if (cancelFlag && cancelFlag.cancelled) {
        resolve();
        return;
      }
      resumeResolve = resolve;
    });

  // user cancelled the running apply batch: flip the shared flag; the runner
  // checks it between links (the current link always finishes), and a run
  // paused at needs-attention is woken right here so Cancel ends the run
  // instead of leaving it stuck (issue #89). Safe to call when no run is
  // active — the flag object is simply replaced next run.
  ipcMain.handle(IPC.APPLY_CANCEL, () => {
    if (cancelFlag) cancelFlag.cancelled = true;
    if (resumeResolve) {
      const wake = resumeResolve;
      resumeResolve = null;
      wake();
    }
    return { ok: true };
  });
  let cancelFlag = null;

  ipcMain.handle(IPC.APPLY_RUN, async (_event, { text, mode }) => {
    const { urls, report } = parseLinksWithReport(text);
    const sender = _event.sender;
    // nothing to run (empty/garbage input): return the skip report so the
    // renderer can explain why nothing happened, instead of a dead click
    // that "finishes" instantly with 0 links (issue #58)
    if (urls.length === 0) {
      runLog.write(
        `Apply run skipped: no valid links (${report.empty} empty, ${report.invalid} invalid, ${report.duplicate} duplicate of ${report.totalLines} lines)`
      );
      return { ok: true, count: 0, report };
    }
    runLog.write(`Apply run started with ${urls.length} link(s)${mode === 'ai' ? ' [AI agent mode]' : ''}`);
    const onStatus = (update) => {
      runLog.write(`[${update.status}] ${update.url}${update.reason ? ` - ${update.reason}` : ''}`);
      if (!sender.isDestroyed()) sender.send(IPC.APPLY_STATUS, update);
    };
    // queue everything first so the UI shows the full list immediately
    for (const url of urls) onStatus({ url, status: 'queued' });
    const queued = new Set(urls);
    const runner = mode === 'ai' ? runAgentLinks : runLinks;
    cancelFlag = { cancelled: false };
    try {
      await runner(urls, (update) => {
        queued.delete(update.url);
        onStatus(update);
      }, {
        profile: profileStore.load(),
        runLog,
        waitForResume,
        cancel: cancelFlag,
      });
    } catch (err) {
      // a run-level failure (e.g. Playwright browser launch) must never
      // escape as an unhandled rejection: fail every still-queued link
      // with the reason so the UI and run.log both show it (issue #24)
      const reason = `run failed: ${err && err.message ? err.message : String(err)}`;
      runLog.write(reason);
      for (const url of queued) onStatus({ url, status: 'failed', reason });
      return { ok: false, count: urls.length, error: reason, report };
    }
    runLog.write('Apply run finished');
    cancelFlag = null;
    return { ok: true, count: urls.length, report };
  });
}

function createWindow() {
  const win = new BrowserWindow({
    width: 960,
    height: 680,
    title: 'BidNow',
    // ICO (multi-size) — Windows ignores SVG window icons, which left dev
    // mode on the default Electron icon (issue #72). Same asset
    // electron-builder uses (electron-builder.yml win.icon), so dev and
    // packaged builds show the BidNow "B".
    icon: path.join(__dirname, '..', '..', 'build', 'icon.ico'),
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      // sandbox stays off so the preload can require src/shared/ipc.js;
      // the renderer itself is fully sandboxed by contextIsolation+CSP
      sandbox: false,
    },
  });
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
}

app.whenReady().then(() => {
  const dir = userDataDir();
  profileStore = new ProfileStore(dir);
  runLog = new RunLog(dir);
  registerIpc();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
