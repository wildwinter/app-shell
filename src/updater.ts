// ---------------------------------------------------------------------------
// In-app auto-update over electron-updater: the family's, lifted from Patterpad
// where it was hardened in the field.
//
// This is not a wrapper anybody should write twice. Every rule in it is a bug
// that reached a user:
//
//   - Downloads are driven HERE rather than by electron-updater's autoDownload,
//     because holding the CancellationToken is what lets a stall watchdog kill
//     and retry a download that hangs. A hung stream emits neither progress nor
//     `error`, so anything built on events alone sits "downloading" for ever
//     (Patterpad #33: a Windows user's download did exactly that, all day).
//   - Differential download is off. On Windows it stalled silently across an
//     Electron major bump, where almost no blocks match anyway.
//   - There is a PERSISTENT LOG in userData, because electron-updater is silent
//     by default and a stalled download otherwise leaves nothing to diagnose.
//   - Installing asks the renderer whether there is unsaved work, and offers
//     Save / Discard / Cancel. "Restart Now" must never silently drop an
//     author's afternoon.
//   - Every prompt is THEMED, in the renderer, never a stock OS dialog.
//   - Every prompt brings its window to the FRONT, past pinned tool windows,
//     for as long as it is open. It used to open under the Play window, so
//     the editor blurred behind a prompt nobody could see. A prompt that
//     arrives while the app is in the background waits for the app to come
//     back before it takes the front, and one nobody asked for puts focus on
//     its safe button, so a keystroke meant for the window it covered cannot
//     answer it.
//   - A macOS copy signed by a team the app has LEFT never downloads. macOS
//     installs an update only if the same Apple team signed it, so once an app
//     moves to a new Apple Developer account every older copy refuses every
//     later release, and fails where nobody sees it. Such a copy says a new
//     version is out and opens the download page instead (`manualUpdate`).
//
// Only runs in a packaged build; in development the manual check says so rather
// than failing obscurely.
//
// THE SEAMS: the app supplies its NAME (it appears in every message), a way to
// find the ACTIVE WINDOW, and a renderer that answers four channels - the
// contract below. Everything else is the same in every app.
// ---------------------------------------------------------------------------

import { app, BrowserWindow, ipcMain, shell } from "electron";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import type { ProgressInfo, UpdateDownloadedEvent, UpdateInfo } from "electron-updater";
import electronUpdater from "electron-updater";
import { needsManualUpdate, readSigningTeam } from "./signing-team.js";
import { frontForModal } from "./tool-window.js";

/** Download progress, broadcast to every window so a live dialog can show it. */
export interface UpdaterDownloadProgress {
  percent: number;
  transferred: number;
  total: number;
  bytesPerSecond: number;
  /** Which version is coming, so a dialog can name it. */
  version: string;
}

/** A themed prompt, answered by the renderer with the chosen button index -
 *  the same contract as `dialog.showMessageBox`'s `response`. */
export interface UpdaterPromptOptions {
  message: string;
  detail?: string;
  buttons: string[];
  defaultId?: number;
  cancelId?: number;
  /** Show live download progress in the dialog. */
  progress?: boolean;
  /** Nobody asked for this prompt: it arrived on its own (an update finished
   *  downloading). Focus starts on the cancel button, so a keystroke meant for
   *  whatever the prompt covered dismisses it rather than answering yes. */
  unasked?: boolean;
}

/** The channels the app's renderer must answer. Named here so both sides agree. */
export const UPDATER_CHANNELS = {
  /** main -> renderer: "are there unsaved edits?"; reply on `dirtyReply`. */
  checkDirty: "updater:check-dirty",
  dirtyReply: "updater:dirty-reply",
  /** main -> renderer: "save now"; reply `{ ok }` on `saveDone`. */
  saveBeforeInstall: "updater:save-before-install",
  saveDone: "updater:save-done",
  /** main -> renderer: show this prompt; reply with the button index. */
  prompt: "updater:prompt",
  promptReply: "updater:prompt-reply",
  /** main -> renderer: live download progress. */
  progress: "updater:download-progress",
  /** main -> renderer: an update has downloaded on its own and is ready, as
   *  `UpdaterReadyInfo`. The renderer shows a "Restart to update" chip, never
   *  a dialog (showUpdateReady in updater-view.ts). */
  ready: "updater:ready",
  /** renderer -> main: the chip was clicked; restart and install, asking
   *  about unsaved edits first. */
  restart: "updater:restart",
} as const;

/** An update that downloaded on its own and is waiting for a restart. */
export interface UpdaterReadyInfo {
  appName: string;
  version: string;
}

export interface UpdaterOptions {
  /** The product name, as it should read in every message ("Patterpad"). */
  appName: string;
  /** Which window the prompts belong to. */
  activeWindow: () => BrowserWindow | null;
  /** The log file inside userData. */
  logFile?: string;
  /** macOS: copies that can't install an update themselves, and where to send
   *  their users instead. Set it when the app has moved to a new Apple team. */
  manualUpdate?: UpdaterManualUpdate;
}

/** macOS installs an update only if the team that signed the running copy also
 *  signed the download. A copy signed by one of `retiredMacTeams` therefore
 *  never downloads: it tells the user a new version is out and opens
 *  `downloadUrl`. Copies signed by any other team update as usual, so this
 *  stays set for good. */
export interface UpdaterManualUpdate {
  /** Apple Team IDs the app was once signed by and no longer is. */
  retiredMacTeams: readonly string[];
  /** The page a user downloads the app from. */
  downloadUrl: string;
}

let appName = "This app";
let activeWindowFn: () => BrowserWindow | null = () =>
  BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0] ?? null;
const activeWindow = (): BrowserWindow | null => activeWindowFn();

const { autoUpdater, CancellationToken } = electronUpdater;

let updateDownloaded: UpdateDownloadedEvent | null = null;

// A copy signed by a retired team (see UpdaterManualUpdate). `teamChecked` settles once the copy's own
// signature has been read; every check waits for it, so `manualOnly` is right before a feed answers.
let manualUpdate: UpdaterManualUpdate | null = null;
let manualOnly = false;
let teamChecked: Promise<void> = Promise.resolve();
let manualAvailable: UpdateInfo | null = null; // the newer version the feed last reported, in manual mode
let manualOffered: string | null = null;       // the version already offered unasked, this run
// Remember the last background error so the manual "Check for Updates" dialog can
// surface it - otherwise a broken feed (network policy, expired cert, GitHub outage)
// stays invisible and the user has no idea why updates never arrive.
let lastBackgroundError: string | null = null;

// Persistent updater log (userData/updater.log). electron-updater is silent by default; without a log a
// Windows download that stalls without emitting `error` (found in 0.1.5) leaves nothing to diagnose.
let logPath = join(app.getPath("userData"), "updater.log");
const writeLog = (level: string, args: unknown[]): void => {
  try { appendFileSync(logPath, `${new Date().toISOString()} [${level}] ${args.map((a) => (a instanceof Error ? a.stack || a.message : String(a))).join(" ")}\n`); } catch { /* logging must never throw */ }
};
autoUpdater.logger = {
  info: (...a: unknown[]) => writeLog("info", a),
  warn: (...a: unknown[]) => writeLog("warn", a),
  error: (...a: unknown[]) => writeLog("error", a),
  debug: (...a: unknown[]) => writeLog("debug", a),
};

// Downloads are driven by the download manager below, NOT electron-updater's autoDownload: holding
// the CancellationToken ourselves is what lets the stall watchdog kill and retry a download that
// hangs without ever erroring (#33 - a Windows user's download sat "in the background" all day; a
// hung stream emits neither progress nor `error`, so nothing built on events alone can recover it).
autoUpdater.autoDownload = false;
autoUpdater.autoInstallOnAppQuit = true;
// Force a plain full download instead of the block-by-block differential. On Windows the differential
// path stalled silently (0.1.5): across an Electron-major bump almost no blocks match, so it downloads
// nearly everything anyway, and it's fragile for unsigned installers. Full download is one reliable
// stream. No-op on macOS (Squirrel.Mac always fetches the whole zip).
autoUpdater.disableDifferentialDownload = true;

autoUpdater.on("error", (err) => {
  console.error("AutoUpdater error:", err?.message || err);
  lastBackgroundError = err?.message || String(err);
});

// ---------------------------------------------------------------------------
// Download manager: start, watch, retry. Platform-agnostic - it rides
// electron-updater's shared events, identical for NSIS (win), zip (mac), and
// AppImage (linux) feeds.
// ---------------------------------------------------------------------------

const STALL_MS = 3 * 60 * 1000;   // no progress event for this long = the download is hung
const WATCH_EVERY_MS = 30 * 1000; // how often the watchdog looks at the clock
const RETRY_DELAY_MS = 15 * 1000; // pause before re-attempting a killed/failed download
const MAX_ATTEMPTS = 3;           // per check cycle; the 6-hourly background check starts a fresh cycle

type DownloadState = {
  info: UpdateInfo;
  token: InstanceType<typeof CancellationToken>;
  attempts: number;        // attempts consumed this cycle, including the running one
  lastProgressAt: number;
  cancelledByWatchdog: boolean;
  watchdog: NodeJS.Timeout;
};
let download: DownloadState | null = null;

function broadcastProgress(p: UpdaterDownloadProgress): void {
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w.isDestroyed() && !w.webContents.isDestroyed()) w.webContents.send(UPDATER_CHANNELS.progress, p);
  }
}

function clearDownload(): void {
  if (download) clearInterval(download.watchdog);
  download = null;
}

/** Begin (or re-attempt) downloading `info`. One state machine for every platform. */
function beginDownload(info: UpdateInfo, attempts: number): void {
  clearDownload();
  const token = new CancellationToken();
  const state: DownloadState = {
    info, token, attempts: attempts + 1, lastProgressAt: Date.now(), cancelledByWatchdog: false,
    watchdog: setInterval(() => {
      if (download !== state) return;
      const quiet = Date.now() - state.lastProgressAt;
      if (quiet < STALL_MS) return;
      // Hung: no progress and no error for STALL_MS. Kill it; the download promise's catch retries.
      writeLog("warn", [`watchdog: no download progress for ${Math.round(quiet / 1000)}s - cancelling (attempt ${state.attempts}/${MAX_ATTEMPTS})`]);
      state.cancelledByWatchdog = true;
      state.token.cancel();
    }, WATCH_EVERY_MS),
  };
  download = state;
  writeLog("info", [`download: starting ${info.version} (attempt ${state.attempts}/${MAX_ATTEMPTS})`]);

  autoUpdater.downloadUpdate(token).then(() => {
    // Success is reported via the update-downloaded event; it clears the state.
  }).catch((err: unknown) => {
    if (download !== state) return; // superseded by a newer attempt/cycle
    const why = state.cancelledByWatchdog ? "stalled (killed by the watchdog)"
      : (err instanceof Error ? err.message : String(err));
    clearDownload();
    if (state.attempts < MAX_ATTEMPTS) {
      writeLog("warn", [`download: attempt ${state.attempts} failed - ${why}; retrying in ${RETRY_DELAY_MS / 1000}s`]);
      setTimeout(() => { if (!download && !updateDownloaded) beginDownload(info, state.attempts); }, RETRY_DELAY_MS);
    } else {
      // Out of attempts for this cycle. Record it where the manual check surfaces it; the next
      // background check (6-hourly, or Help > Check for Updates) starts a fresh cycle.
      lastBackgroundError = `Downloading ${info.version} failed ${MAX_ATTEMPTS} times, most recently with "${why}". It will be tried again on the next check.`;
      writeLog("error", [`download: giving up on ${info.version} this cycle - ${why}`]);
    }
  });
}

autoUpdater.on("update-available", (info: UpdateInfo) => {
  // This copy can't install it (a retired team signed it): note the version, and whoever ran the
  // check offers the download page.
  if (manualOnly) { manualAvailable = info; return; }
  if (download || updateDownloaded) return; // already downloading it, or already have it
  beginDownload(info, 0);
});

autoUpdater.on("download-progress", (p: ProgressInfo) => {
  if (download) download.lastProgressAt = Date.now();
  broadcastProgress({
    percent: p.percent, transferred: p.transferred, total: p.total,
    bytesPerSecond: p.bytesPerSecond, version: download?.info.version ?? "",
  });
});

/** Ask the renderer (one-shot, timeout-guarded) whether the open scene has unsaved edits.
 *  Resolves false on any error/timeout - the renderer's dirty flag is the only truth here. */
function askRendererIsDirty(win: BrowserWindow | null): Promise<boolean> {
  return new Promise((resolve) => {
    if (!win || win.isDestroyed() || win.webContents.isDestroyed()) { resolve(false); return; }
    const onReply = (_e: unknown, isDirty: boolean) => { clearTimeout(timeout); resolve(!!isDirty); };
    ipcMain.once(UPDATER_CHANNELS.dirtyReply, onReply);
    const timeout = setTimeout(() => {
      ipcMain.removeListener(UPDATER_CHANNELS.dirtyReply, onReply);
      console.warn("Updater dirty-check timed out; assuming clean.");
      resolve(false);
    }, 2000);
    win.webContents.send(UPDATER_CHANNELS.checkDirty);
  });
}

/** Trigger a save in the renderer and wait for completion. Saves run the lock-aware VC write path,
 *  so the timeout is generous; if it elapses we abort rather than install over a half-saved project. */
function triggerRendererSave(win: BrowserWindow | null): Promise<{ ok: boolean }> {
  return new Promise((resolve) => {
    if (!win || win.isDestroyed() || win.webContents.isDestroyed()) { resolve({ ok: false }); return; }
    const onReply = (_e: unknown, result: { ok: boolean }) => { clearTimeout(timeout); resolve(result || { ok: false }); };
    ipcMain.once(UPDATER_CHANNELS.saveDone, onReply);
    const timeout = setTimeout(() => {
      ipcMain.removeListener(UPDATER_CHANNELS.saveDone, onReply);
      console.warn("Updater save timed out.");
      resolve({ ok: false });
    }, 30000);
    win.webContents.send(UPDATER_CHANNELS.saveBeforeInstall);
  });
}

/** Show a THEMED prompt in the renderer (never a stock OS dialog; design-language "coherent to the edges")
 *  and resolve the chosen button index - the same contract as dialog.showMessageBox's `response`. Falls
 *  back to cancelId/defaultId if there's no live renderer to answer (so an install is never blocked on it). */
function themedPrompt(win: BrowserWindow | null, opts: UpdaterPromptOptions): Promise<number> {
  return new Promise((resolve) => {
    const fallback = opts.cancelId ?? opts.defaultId ?? 0;
    if (!win || win.isDestroyed() || win.webContents.isDestroyed()) { resolve(fallback); return; }
    const release = frontWhileOpen(win);
    const done = (idx: number): void => { release(); resolve(idx); };
    const onReply = (_e: unknown, idx: number) => { clearTimeout(timeout); done(typeof idx === "number" ? idx : fallback); };
    ipcMain.once(UPDATER_CHANNELS.promptReply, onReply);
    // Generous: these are user-facing prompts. If the renderer never answers (gone / hung), fall back safely.
    const timeout = setTimeout(() => { ipcMain.removeListener(UPDATER_CHANNELS.promptReply, onReply); done(fallback); }, 300000);
    win.webContents.send(UPDATER_CHANNELS.prompt, opts);
  });
}

/** Keep `win` in front of the app's other windows, pinned tool windows included, while a prompt is open
 *  on it, and return the release. If the app is in the background the fronting waits until one of its
 *  windows takes focus again: a prompt is no reason to pull an app over whatever the user went to. */
function frontWhileOpen(win: BrowserWindow): () => void {
  let release: (() => void) | null = null;
  let finished = false;
  const front = (): void => { if (!finished && !win.isDestroyed()) release = frontForModal(win); };
  if (BrowserWindow.getFocusedWindow()) front();
  else app.once("browser-window-focus", front);
  return () => {
    finished = true;
    app.removeListener("browser-window-focus", front);
    release?.();
  };
}

/** quitAndInstall, guarded by the unsaved-edits check. autoInstallOnAppQuit routes through the normal
 *  window-close save path already, so only this explicit "Restart Now" needs the guard. */
async function quitAndInstallSafely(): Promise<void> {
  const win = activeWindow();
  if (!(await askRendererIsDirty(win))) { autoUpdater.quitAndInstall(); return; }

  const response = await themedPrompt(win, {
    buttons: ["Save and restart", "Discard and restart", "Cancel"],
    defaultId: 0,
    cancelId: 2,
    message: "You have unsaved changes.",
    detail: `Save them before restarting to install ${appName} ${updateDownloaded?.version || ""}?`,
  });

  if (response === 2) return; // Cancel - abort the install
  if (response === 0) {
    const result = await triggerRendererSave(win);
    if (!result.ok) {
      await themedPrompt(win, {
        message: "Save failed",
        detail: "Your changes could not be saved, so the update was not installed. Save manually, then try again.",
        buttons: ["OK"],
      });
      return;
    }
  }
  // response === 1 (Discard) falls through.
  autoUpdater.quitAndInstall();
}

autoUpdater.on("update-downloaded", (info: UpdateDownloadedEvent) => {
  clearDownload();
  updateDownloaded = info;
  lastBackgroundError = null; // it got here in the end; stale retry noise would only mislead
  writeLog("info", [`download: ${info.version} downloaded and ready to install`]);
  // Nobody asked, so nothing stops the author: the window shows a "Restart to update" chip and one
  // remark, and the update installs on quit if the chip is never clicked (the October 2026 review: the
  // launch-time modal blurred the window over the place the author had come to work).
  const win = activeWindow();
  if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return;
  const ready: UpdaterReadyInfo = { appName, version: info.version };
  win.webContents.send(UPDATER_CHANNELS.ready, ready);
});

/** Tell the user a newer version is out and offer the download page: all this copy can do when a
 *  retired team signed it. `unasked` is the background check's, which puts focus on Later. */
async function offerManualUpdate(win: BrowserWindow | null, info: UpdateInfo, unasked: boolean): Promise<void> {
  if (!manualUpdate) return;
  const response = await themedPrompt(win, {
    message: `${appName} ${info.version} is available`,
    detail: `This copy can't install the update for you, because ${appName}'s Apple Developer ID has changed. `
      + "Sorry, it won't happen again! "
      + `Download ${appName} ${info.version} and replace this copy with it. After that, updates install themselves again.`,
    buttons: ["Open the download page", "Later"],
    defaultId: 0,
    cancelId: 1,
    unasked,
  });
  if (response !== 0) return;
  writeLog("info", [`manual update: opening ${manualUpdate.downloadUrl} for ${info.version}`]);
  await shell.openExternal(manualUpdate.downloadUrl).catch((err: unknown) => writeLog("error", ["manual update: the download page didn't open -", err]));
}

/** Name the app and say how to find its window. Call once, at startup. */
export function configureUpdater(opts: UpdaterOptions): void {
  appName = opts.appName;
  activeWindowFn = opts.activeWindow;
  if (opts.logFile !== undefined) logPath = join(app.getPath("userData"), opts.logFile);
  manualUpdate = opts.manualUpdate ?? null;
  manualOnly = false;
  teamChecked = Promise.resolve();
  if (manualUpdate && app.isPackaged && process.platform === "darwin") {
    const retired = manualUpdate.retiredMacTeams;
    teamChecked = readSigningTeam(app.getPath("exe")).then((team) => {
      manualOnly = needsManualUpdate(team, retired);
      if (!manualOnly) return;
      // Nothing is ever downloaded in this mode, so there is nothing to install on quit either.
      autoUpdater.autoInstallOnAppQuit = false;
      writeLog("info", [`manual update: this copy is signed by team ${team}, which ${appName} has left; it will offer the download page instead of installing`]);
    });
  }
  // The chip's click. Only an update that is actually waiting restarts anything.
  ipcMain.removeAllListeners(UPDATER_CHANNELS.restart);
  ipcMain.on(UPDATER_CHANNELS.restart, () => { if (updateDownloaded) void quitAndInstallSafely(); });
}

/** Fire-and-forget background check; periodic + on launch. No-op in dev. */
export function startBackgroundUpdateCheck(): void {
  if (!app.isPackaged) return;
  void teamChecked.then(() => autoUpdater.checkForUpdates()).then(() => {
    // A copy that can't install the update says so once per run and version, not every six hours.
    const found = manualAvailable;
    if (!manualOnly || !found || manualOffered === found.version) return;
    manualOffered = found.version;
    writeLog("info", [`manual update: ${found.version} is available; offering the download page`]);
    return offerManualUpdate(activeWindow(), found, true);
  }).catch((err) => {
    console.error("AutoUpdater background check failed:", err?.message || err);
  });
}

/** The Help ▸ Check for Updates… handler: always gives the user feedback (downloading / up to date /
 *  error), unlike the silent background check. */
export async function manualCheckForUpdates(win?: BrowserWindow | null): Promise<void> {
  const parent = win || activeWindow();

  if (!app.isPackaged) {
    await themedPrompt(parent, {
      message: "Updates unavailable in a development build",
      detail: `Auto-update only runs in a packaged build. This is version ${app.getVersion()}.`,
      buttons: ["OK"],
    });
    return;
  }

  if (updateDownloaded) {
    const response = await themedPrompt(parent, {
      buttons: ["Restart now", "Later"],
      defaultId: 0,
      cancelId: 1,
      message: "Update ready to install",
      detail: `${appName} ${updateDownloaded.version} has been downloaded. Restart now to install it.`,
    });
    if (response === 0) await quitAndInstallSafely();
    return;
  }

  if (download) {
    // A download is already in flight: show it, live (the dialog subscribes to progress events).
    await themedPrompt(parent, {
      message: "Update available",
      detail: `${appName} ${download.info.version} is downloading. You'll be prompted to restart when it's ready.`,
      buttons: ["OK"],
      progress: true,
    });
    return;
  }

  try {
    await teamChecked;
    if (manualOnly) {
      // This copy can't install an update: say what the feed has, and offer the download page.
      manualAvailable = null;
      await autoUpdater.checkForUpdates();
      const found = manualAvailable as UpdateInfo | null;
      if (found) {
        manualOffered = found.version;
        await offerManualUpdate(parent, found, false);
      } else {
        await themedPrompt(parent, {
          message: "You're on the latest version.",
          detail: `${appName} ${app.getVersion()} is up to date.`,
          buttons: ["OK"],
        });
      }
      lastBackgroundError = null;
      return;
    }
    // A manual check starts a fresh retry cycle: if the last one gave up, this is the user asking again.
    await autoUpdater.checkForUpdates();
    // With autoDownload off, `update-available` (fired during the await) starts the managed download,
    // so by here `download` is set iff the feed had something newer. (Read through locals: TS narrows the
    // module-level `download` to null after the guard above and cannot see the event handler mutate it.)
    const started = download as DownloadState | null;
    const ready = updateDownloaded as UpdateDownloadedEvent | null;
    if (started) {
      await themedPrompt(parent, {
        message: "Update available",
        detail: `${appName} ${started.info.version} is downloading. You'll be prompted to restart when it's ready.`,
        buttons: ["OK"],
        progress: true,
      });
      lastBackgroundError = null;
    } else if (ready) {
      // The check completed a download between our earlier guard and now (tiny window, but free to handle).
      const response = await themedPrompt(parent, {
        buttons: ["Restart now", "Later"], defaultId: 0, cancelId: 1,
        message: "Update ready to install",
        detail: `${appName} ${ready.version} has been downloaded. Restart now to install it.`,
      });
      if (response === 0) await quitAndInstallSafely();
    } else if (lastBackgroundError) {
      await themedPrompt(parent, {
        message: "You're on the latest version.",
        detail: `${appName} ${app.getVersion()} is up to date. The last update check reported an error:\n${lastBackgroundError}`,
        buttons: ["OK"],
      });
      lastBackgroundError = null;
    } else {
      await themedPrompt(parent, {
        message: "You're on the latest version.",
        detail: `${appName} ${app.getVersion()} is up to date.`,
        buttons: ["OK"],
      });
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const detail = lastBackgroundError && lastBackgroundError !== message
      ? `${message}\n\nA previous background check also failed with:\n${lastBackgroundError}`
      : message;
    await themedPrompt(parent, { message: "Update check failed", detail, buttons: ["OK"] });
    lastBackgroundError = null;
  }
}
