/**
 * HiveLogic Desktop — main process.
 * - Wraps hivelogic-live.vercel.app in a native window
 * - Offline read cache: last-synced data still shows with no internet
 * - Auto-update via GitHub Releases (electron-updater)
 */
const {
  app,
  BrowserWindow,
  Menu,
  globalShortcut,
  net,
  screen,
  session,
  shell,
  ipcMain,
  dialog,
  desktopCapturer,
  systemPreferences,
  Tray,
  nativeImage,
} = require('electron');
const path = require('path');
const fs = require('fs');
const { OfflineCache, MAX_BODY_BYTES } = require('./cache');
const {
  TRUSTED_APP_ORIGIN,
  installCallMediaPolicy,
  isTrustedIpcSender,
} = require('./permissions');
const { installDisplayCapture } = require('./display-capture');
const { createNativeSpeechService } = require('./native-speech');
const { createShareBorder } = require('./share-border');
const { createSpeechAuthorization } = require('./speech-authorization');
const { createScreenAnnotate } = require('./screen-annotate');
const { shouldHideOnClose, showMainWindow, trayMenuTemplate, TRAY_TIP, TRAY_HINT } = require('./tray');

// Windows groups and names system popups by this id. Fixed, so alerts say "HiveLogic" and keep working across updates.
if (process.platform === 'win32') app.setAppUserModelId('net.ghgrp.hivelogic');

// HL_APP_URL / HL_SIMULATE_OFFLINE / HL_DEBUG are dev-only overrides.
const APP_URL = process.env.HL_APP_URL || 'https://hivelogic-live.vercel.app/';
const APP_HOST = new URL(APP_URL).hostname;
const SIMULATE_OFFLINE = process.env.HL_SIMULATE_OFFLINE === '1';
const DEBUG = process.env.HL_DEBUG === '1';

// Hosts whose GET responses are cached for offline use.
function isCacheableHost(hostname) {
  return (
    hostname === APP_HOST ||
    hostname.endsWith('.supabase.co') ||
    hostname.endsWith('.supabase.in')
  );
}

// A small log file (hivelogic.log in the app's data folder), so a call that will not share its screen can be looked into afterwards.
// Writing it never stops the app: a failure to log is ignored.
function log(message) {
  try {
    fs.appendFileSync(path.join(app.getPath('userData'), 'hivelogic.log'), new Date().toISOString() + ' ' + String(message).slice(0, 500) + '\n');
  } catch (_) { /* never let logging break the app */ }
}

let mainWindow = null;
// Tray (Windows). `quitting` is true once the app is really on its way out, so the window's close button stops hiding it.
let tray = null;
let quitting = false;

function ensureTray() {
  if (tray || process.platform !== 'win32') return;
  try {
    tray = new Tray(nativeImage.createFromPath(path.join(__dirname, '..', 'assets', 'tray.ico')));
    tray.setToolTip(TRAY_TIP);
    tray.setContextMenu(
      Menu.buildFromTemplate(
        trayMenuTemplate({
          onOpen: () => showMainWindow(mainWindow),
          onQuit: () => { quitting = true; app.quit(); },
        })
      )
    );
    tray.on('click', () => showMainWindow(mainWindow));
  } catch (e) {
    // No tray means the X must not hide the window, or HiveLogic would be running with nothing to click.
    tray = null;
    log('tray failed: ' + (e && e.message));
  }
}

// The first time the window goes to the tray, say once that the app is still running. Remembered in a small file so it is not repeated.
function showTrayHintOnce() {
  if (!tray) return;
  const flag = path.join(app.getPath('userData'), 'tray-hint-shown');
  try {
    if (fs.existsSync(flag)) return;
    tray.displayBalloon({ title: TRAY_HINT.title, content: TRAY_HINT.content });
    fs.writeFileSync(flag, new Date().toISOString());
  } catch (_) { /* a missing hint must never break closing the window */ }
}

let cache = null;
let lastServedFromCache = false;
const nativeSpeech = createNativeSpeechService();
const speechAuthorization = createSpeechAuthorization();
const wakeEnabledSenders = new Set();

function wakePreferenceFile() {
  return path.join(app.getPath('userData'), 'reina-voice.json');
}
function loadWakePreference() {
  try {
    const value = JSON.parse(fs.readFileSync(wakePreferenceFile(), 'utf8'));
    return value && value.enabled === true;
  } catch (_) {
    return false;
  }
}
function saveWakePreference(enabled) {
  try {
    fs.writeFileSync(wakePreferenceFile(), JSON.stringify({ enabled: enabled === true }));
  } catch (_) {}
}

function trustedMainSender(event) {
  try {
    return Boolean(
      mainWindow &&
      !mainWindow.isDestroyed() &&
      event.sender === mainWindow.webContents &&
      isTrustedIpcSender(event, TRUSTED_APP_ORIGIN)
    );
  } catch (_) {
    return false;
  }
}

/* ------------------------------------------------------------------ */
/* Draw on the whole screen                                            */
/*                                                                      */
/* Chris, 2026-09-06: "i need to be able to draw on my whole screen on  */
/* a call, not just inside hivelogic".                                  */
/*                                                                      */
/* Cowork's canvas is a web page and a web page cannot paint outside    */
/* its own tab — that is the browser sandbox, not a Cowork bug. This    */
/* app can, because it owns real OS windows. The logic lives in         */
/* screen-annotate.js with no Electron import; everything Electron      */
/* touches is built here and handed in, so the window maths, the        */
/* cross-monitor undo order and every escape hatch stay unit-testable.  */
/*                                                                      */
/* Note what is NOT here: any sync of these marks to the other people   */
/* on the call. There is nothing to sync. The marks are real pixels on  */
/* the real desktop, so the screen-share capture already contains them. */
/* ------------------------------------------------------------------ */
let screenAnnotate = null;

function overlayWebPreferences(preloadFile) {
  return {
    preload: path.join(__dirname, 'overlay', preloadFile),
    contextIsolation: true,
    nodeIntegration: false,
    spellcheck: false,
  };
}

function buildOverlayWindow(plan) {
  const win = new BrowserWindow({
    x: plan.x,
    y: plan.y,
    width: plan.width,
    height: plan.height,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    // Left focusable ON PURPOSE. A non-focusable overlay would be tidier —
    // the app being demonstrated would keep its caret — but it would also
    // never receive a key press, and Escape on the sheet in front of you is
    // one of the three ways out of this mode. Being able to leave beats being
    // tidy.
    focusable: true,
    acceptFirstMouse: true,
    show: false,
    webPreferences: overlayWebPreferences('overlay-preload.js'),
  });
  // 'screen-saver' is the highest level Electron offers, so the sheet sits
  // over full-screen apps too — a presentation in full screen is exactly when
  // somebody wants to circle something on it.
  win.setAlwaysOnTop(true, 'screen-saver');
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  win.setIgnoreMouseEvents(true, { forward: true });
  win.loadFile(path.join(__dirname, 'overlay', 'overlay.html'));
  win.once('ready-to-show', () => win.showInactive());
  return win;
}

function buildToolbarWindow(plan) {
  const win = new BrowserWindow({
    x: plan.x,
    y: plan.y,
    width: plan.width,
    height: plan.height,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    show: false,
    webPreferences: overlayWebPreferences('toolbar-preload.js'),
  });
  win.setAlwaysOnTop(true, 'screen-saver');
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  win.loadFile(path.join(__dirname, 'overlay', 'toolbar.html'));
  win.once('ready-to-show', () => {
    win.showInactive();
    // Built after the sheets, so it already stacks above them; moveTop is the
    // belt to that braces. If the Stop button ends up UNDER a transparent
    // sheet, the way out is invisible and this feature has become the trap it
    // is supposed to never be.
    win.moveTop();
  });
  return win;
}

function anchorDisplayId() {
  try {
    if (!mainWindow || mainWindow.isDestroyed()) return null;
    const b = mainWindow.getBounds();
    const found = screen.getDisplayNearestPoint({
      x: Math.round(b.x + b.width / 2),
      y: Math.round(b.y + b.height / 2),
    });
    return found ? found.id : null;
  } catch (_) {
    return null;
  }
}

function ensureScreenAnnotate() {
  if (screenAnnotate) return screenAnnotate;
  screenAnnotate = createScreenAnnotate({
    screen,
    globalShortcut,
    createOverlayWindow: buildOverlayWindow,
    createToolbarWindow: buildToolbarWindow,
    getAnchorDisplayId: anchorDisplayId,
    // The page's button has to show the truth even when the session was ended
    // from somewhere the page cannot see — the toolbar's Stop, Escape on a
    // sheet, the global hotkey, or a monitor being unplugged.
    onStateChange(state) {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('hl-screen-annotate-state', {
          active: state.active === true,
          drawing: state.drawing === true,
        });
      }
    },
  });
  return screenAnnotate;
}

function stopScreenAnnotate() {
  if (!screenAnnotate) return;
  try {
    screenAnnotate.stop();
  } catch (_) {}
}

/* ------------------------------------------------------------------ */
/* Red border while sharing the entire screen                           */
/*                                                                      */
/* The page (HiveConnect) says when an entire-screen share starts and   */
/* renews that every few seconds; src/share-border.js puts a red frame  */
/* on every monitor and takes it down when the renewals stop. The       */
/* window is click-through, never takes focus, and is hidden from the   */
/* screen capture, so the presenter sees it and the call does not.      */
/* ------------------------------------------------------------------ */
let shareBorder = null;
// The id of the monitor the person picked in the share question (null when unknown, as with the macOS system picker).
let sharedDisplayId = null;

function buildBorderWindow(plan) {
  const win = new BrowserWindow({
    x: plan.x,
    y: plan.y,
    width: plan.width,
    height: plan.height,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    focusable: false,
    show: false,
    webPreferences: { contextIsolation: true, nodeIntegration: false, spellcheck: false },
  });
  win.setAlwaysOnTop(true, 'screen-saver');
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  win.setIgnoreMouseEvents(true);
  // Leave this window out of screen capture (Windows 10 2004 and later, and macOS): the border is for the presenter only.
  win.setContentProtection(true);
  win.loadFile(path.join(__dirname, 'overlay', 'border.html'));
  win.once('ready-to-show', () => win.showInactive());
  return win;
}

function ensureShareBorder() {
  if (shareBorder) return shareBorder;
  shareBorder = createShareBorder({ screen, createBorderWindow: buildBorderWindow, getTargetDisplayId: () => sharedDisplayId });
  return shareBorder;
}

function stopShareBorder() {
  if (!shareBorder) return;
  try {
    shareBorder.stop();
  } catch (_) {}
}

// Only a window this process created may drive the toolbar channels. These
// pages are local file:// documents, so isTrustedIpcSender() — which asks
// "did this come from the HiveLogic web origin" — correctly says no about
// them; identity is the right question for our own windows.
function overlaySender(event) {
  try {
    return Boolean(
      screenAnnotate &&
      event &&
      event.sender &&
      screenAnnotate.ownsSender(event.sender.id)
    );
  } catch (_) {
    return false;
  }
}

/* ------------------------------------------------------------------ */
/* Single instance                                                     */
/* ------------------------------------------------------------------ */
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  // Opening HiveLogic again (Start menu, shortcut) brings back the window, also when it is hidden in the tray.
  app.on('second-instance', () => showMainWindow(mainWindow));
}

/* ------------------------------------------------------------------ */
/* Window state persistence                                            */
/* ------------------------------------------------------------------ */
function windowStateFile() {
  return path.join(app.getPath('userData'), 'window-state.json');
}
function loadWindowState() {
  try {
    return JSON.parse(fs.readFileSync(windowStateFile(), 'utf8'));
  } catch (_) {
    return { width: 1440, height: 900 };
  }
}
function saveWindowState(win) {
  try {
    if (!win.isMinimized() && !win.isMaximized()) {
      const b = win.getBounds();
      fs.writeFileSync(
        windowStateFile(),
        JSON.stringify({ ...b, maximized: false })
      );
    } else if (win.isMaximized()) {
      const prev = loadWindowState();
      fs.writeFileSync(
        windowStateFile(),
        JSON.stringify({ ...prev, maximized: true })
      );
    }
  } catch (_) {}
}

/* ------------------------------------------------------------------ */
/* Offline cache: intercept https, serve from disk on network failure  */
/* ------------------------------------------------------------------ */
function setOfflineState(offline) {
  if (lastServedFromCache === offline) return;
  lastServedFromCache = offline;
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('hl-offline-state', offline);
  }
}

function installNetworkLayer(ses) {
  ses.protocol.handle('https', async (request) => {
    const url = new URL(request.url);
    const cacheable = request.method === 'GET' && isCacheableHost(url.hostname);

    try {
      if (SIMULATE_OFFLINE) throw new Error('simulated offline');
      const liveResponse = await net.fetch(request, {
        bypassCustomProtocolHandlers: true,
      });

      if (cacheable && liveResponse.ok) {
        const len = Number(liveResponse.headers.get('content-length') || 0);
        if (len <= MAX_BODY_BYTES) {
          // Buffer the body so we can both cache it and return it.
          const buf = await liveResponse.arrayBuffer();
          const headers = {};
          liveResponse.headers.forEach((v, k) => {
            headers[k] = v;
          });
          // Fire-and-forget cache write.
          cache.put(request.url, liveResponse.status, headers, buf);
          setOfflineState(false);
          return new Response(buf, {
            status: liveResponse.status,
            headers: liveResponse.headers,
          });
        }
      }
      if (cacheable) setOfflineState(false);
      return liveResponse;
    } catch (err) {
      // Network failure — try the offline cache.
      if (cacheable) {
        const hit = await cache.get(request.url);
        if (hit) {
          setOfflineState(true);
          if (DEBUG) console.log('[hl-cache] OFFLINE HIT', request.url);
          const headers = new Headers(hit.meta.headers);
          headers.set('x-hivelogic-cache', 'offline-hit');
          headers.delete('content-encoding'); // body stored decoded
          headers.set('content-length', String(hit.body.byteLength));
          return new Response(hit.body, {
            status: hit.meta.status,
            headers,
          });
        }
      }
      throw err;
    }
  });
}

/* ------------------------------------------------------------------ */
/* Window                                                               */
/* ------------------------------------------------------------------ */
function createWindow() {
  const state = loadWindowState();
  mainWindow = new BrowserWindow({
    width: state.width || 1440,
    height: state.height || 900,
    x: state.x,
    y: state.y,
    minWidth: 1024,
    minHeight: 640,
    backgroundColor: '#10131c',
    title: 'HiveLogic',
    icon: path.join(__dirname, '..', 'build', 'icon.png'),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: true,
      // Windows keeps the app running in the tray with the window hidden; the page must keep its live connection so alerts still arrive.
      backgroundThrottling: false,
    },
  });

  if (state.maximized) mainWindow.maximize();

  mainWindow.loadURL(APP_URL);

  // First-ever launch with no internet and no cache → branded offline page.
  mainWindow.webContents.on('did-fail-load', (_e, code, _desc, failedUrl, isMainFrame) => {
    if (isMainFrame && code !== -3 /* aborted */) {
      mainWindow.loadFile(path.join(__dirname, '..', 'assets', 'offline.html'));
    }
  });

  // Sign-in popups (Microsoft 365 / MSAL) must open INSIDE the app so the
  // auth flow can complete and hand the token back. MSAL popups start as
  // about:blank, then navigate to the identity provider. Everything else
  // external opens in the default browser.
  const AUTH_POPUP_HOSTS = /(^|\.)login\.microsoftonline\.com$|(^|\.)login\.live\.com$|(^|\.)login\.microsoft\.com$|(^|\.)account\.microsoft\.com$/;
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url === 'about:blank' || url === '') {
      return { action: 'allow', overrideBrowserWindowOptions: { autoHideMenuBar: true } };
    }
    try {
      const u = new URL(url);
      if (u.hostname === APP_HOST) return { action: 'allow' };
      if (AUTH_POPUP_HOSTS.test(u.hostname)) {
        return { action: 'allow', overrideBrowserWindowOptions: { autoHideMenuBar: true } };
      }
    } catch (_) {}
    shell.openExternal(url);
    return { action: 'deny' };
  });

  // A reload, a sign-out redirect or a crashed page ends the share with it, so the red border goes at once instead of waiting for its
  // renewals to stop.
  mainWindow.webContents.on('did-start-navigation', (event, _url, inPlaceLegacy, mainFrameLegacy) => {
    // Newer Electron puts these on the event; older versions pass them as arguments. Read either.
    const isMain = event && typeof event.isMainFrame === 'boolean' ? event.isMainFrame : mainFrameLegacy;
    const sameDoc = event && typeof event.isSameDocument === 'boolean' ? event.isSameDocument : inPlaceLegacy;
    if (isMain && !sameDoc) stopShareBorder();
  });
  mainWindow.webContents.on('render-process-gone', () => stopShareBorder());

  mainWindow.on('close', (e) => {
    saveWindowState(mainWindow);
    // Windows: the X hides HiveLogic into the tray so message and call popups keep coming. Quit from the tray really closes it.
    if (shouldHideOnClose({ platform: process.platform, quitting }) && (ensureTray(), tray)) {
      e.preventDefault();
      // A share or markup layer must not stay on screen over a hidden app.
      stopScreenAnnotate();
      stopShareBorder();
      mainWindow.hide();
      showTrayHintOnce();
    }
  });
  // Windows signing out or shutting down must not be held up by the tray.
  mainWindow.on('session-end', () => { quitting = true; });
  mainWindow.on('closed', () => {
    speechAuthorization.clear();
    wakeEnabledSenders.clear();
    nativeSpeech.cancelRecognition();
    // Two reasons, and the second one is the app-breaking one.
    //
    // Nobody should be left with transparent sheets over every monitor and
    // the window they started them from gone. And 'window-all-closed' only
    // fires when the LAST BrowserWindow closes — with overlays still alive,
    // closing HiveLogic would close the visible app while the process kept
    // running behind an invisible always-on-top layer, with no window left to
    // reach it from. Killing the overlays here is what lets that event fire.
    stopScreenAnnotate();
    stopShareBorder();
    mainWindow = null;
  });
}

/* ------------------------------------------------------------------ */
/* Auto-update                                                          */
/* ------------------------------------------------------------------ */
function setupAutoUpdate() {
  if (!app.isPackaged) return;
  let autoUpdater;
  try {
    ({ autoUpdater } = require('electron-updater'));
  } catch (_) {
    return;
  }
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.on('error', () => {
    /* no release channel configured yet, or offline — never bother the user */
  });
  autoUpdater.on('update-downloaded', (info) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('hl-update-ready', info.version);
    }
    // Self-healing rollout: once an update is downloaded, apply it the next
    // time the app has clearly been left idle (no focus for 30+ minutes), so
    // machines that never get restarted still pick up new versions the same
    // day. Never interrupts someone actively working.
    const armed = Date.now();
    const idleTimer = setInterval(() => {
      const idle = !mainWindow || mainWindow.isDestroyed() || !mainWindow.isFocused();
      if (idle && Date.now() - armed > 30 * 60 * 1000) {
        clearInterval(idleTimer);
        try { autoUpdater.quitAndInstall(true, true); } catch (_) {}
      }
    }, 5 * 60 * 1000);
  });
  const check = () => autoUpdater.checkForUpdates().catch(() => {});
  check();
  setInterval(check, 30 * 60 * 1000); // every 30 minutes
}

/* ------------------------------------------------------------------ */
/* IPC                                                                  */
/* ------------------------------------------------------------------ */
ipcMain.handle('hl-get-version', () => app.getVersion());
ipcMain.handle('hl-retry-online', () => {
  if (mainWindow) mainWindow.loadURL(APP_URL);
});
ipcMain.handle('hl-cache-stats', () => cache.stats());
// A clicked popup asks for the window to come forward (it may be hidden in the tray). Only the HiveLogic site can ask.
ipcMain.handle('hl-show-window', (event) => {
  if (!isTrustedIpcSender(event, TRUSTED_APP_ORIGIN)) return false;
  return showMainWindow(mainWindow);
});
ipcMain.handle('hl-restart-to-update', () => {
  try {
    const { autoUpdater } = require('electron-updater');
    autoUpdater.quitAndInstall();
  } catch (_) {}
});
ipcMain.on('hl-native-speech-arm', (event, token) => {
  // Compute the final answer first and assign event.returnValue exactly
  // once. Assigning it twice (a placeholder up front, then the real
  // result) silently locks in the FIRST assignment as what the renderer's
  // sendSync() actually receives -- the second assignment has no effect
  // on the reply, even though re-reading event.returnValue afterwards
  // still shows the newer value inside this same function. That made
  // arm() always report failure to the renderer regardless of its real
  // result, which is why a real, correctly-armed hold-to-talk press still
  // failed closed with "permission denied".
  let result = false;
  try {
    if (trustedMainSender(event)) {
      result = speechAuthorization.arm(event.sender.id, token) === true;
    }
  } catch (_) {
    result = false;
  }
  event.returnValue = result;
});
ipcMain.handle('hl-native-speech-recognize-once', (event, token) => {
  if (
    !trustedMainSender(event) ||
    !speechAuthorization.consume(event.sender.id, token)
  ) {
    return { ok: false, code: 'permission_denied' };
  }
  return nativeSpeech.recognizeOnce();
});
ipcMain.handle('hl-native-speech-cancel', (event) => {
  if (!trustedMainSender(event)) return { ok: false };
  // FIX (voice regression): cancel stops only the ACTIVE native recognition.
  // Clearing the armed authorization here let a stale cancel kill the token a
  // real Enable Voice click had just armed (-> false "permission denied").
  // The authorization is single-use with a 2s TTL; window close and app quit
  // still clear it explicitly.
  return nativeSpeech.cancelRecognition();
});
ipcMain.on('hl-native-wake-enable', (event, token) => {
  // Same fix as hl-native-speech-arm above: assign event.returnValue
  // exactly once, at the end, with the real result -- not a placeholder
  // followed by a real value, which silently locks in the placeholder.
  let result = false;
  try {
    if (trustedMainSender(event) && speechAuthorization.consume(event.sender.id, token)) {
      wakeEnabledSenders.add(event.sender.id);
      saveWakePreference(true);
      result = true;
    }
  } catch (_) {
    result = false;
  }
  event.returnValue = result;
});
ipcMain.handle('hl-native-wake-resume', (event) => {
  if (!trustedMainSender(event) || !loadWakePreference()) return { ok: false, enabled: false };
  wakeEnabledSenders.add(event.sender.id);
  return { ok: true, enabled: true };
});
ipcMain.handle('hl-native-wake-listen', async (event) => {
  if (!trustedMainSender(event) || !wakeEnabledSenders.has(event.sender.id)) {
    return { ok: false, code: 'permission_denied' };
  }
  const sender = event.sender;
  const ownerId = sender.id;
  const result = await nativeSpeech.listenForWakeWord({
    onWake() {
      if (wakeEnabledSenders.has(ownerId) && !sender.isDestroyed()) {
        sender.send('hl-native-wake-detected');
      }
    },
  });
  if (wakeEnabledSenders.has(ownerId) && !sender.isDestroyed()) {
    sender.send('hl-native-wake-result', result);
  }
  return result;
});
ipcMain.handle('hl-native-wake-cancel', async (event) => {
  if (!trustedMainSender(event) || !wakeEnabledSenders.has(event.sender.id)) return { ok: false };
  // A listener attempt ending is not an opt-out. Keep the persisted Voice
  // preference so the page can re-arm after a timeout or completed turn.
  return nativeSpeech.cancelRecognition();
});
ipcMain.handle('hl-native-wake-disable', async (event) => {
  if (!trustedMainSender(event)) return { ok: false };
  wakeEnabledSenders.delete(event.sender.id);
  saveWakePreference(false);
  await nativeSpeech.cancelRecognition();
  return { ok: true };
});

/* ---- screen markup: from the HiveLogic page ---- */
// Same trust boundary as Voice: the real HiveLogic origin, in the real main
// window, or nothing. Covering someone's entire screen with an always-on-top
// window is not something a stray frame gets to ask for.
ipcMain.handle('hl-screen-annotate-start', (event) => {
  if (!trustedMainSender(event)) return { ok: false, active: false, code: 'permission_denied' };
  return ensureScreenAnnotate().start();
});
ipcMain.handle('hl-screen-annotate-stop', (event) => {
  if (!trustedMainSender(event)) return { ok: false, active: false, code: 'permission_denied' };
  if (!screenAnnotate) return { ok: true, active: false };
  return screenAnnotate.stop();
});
ipcMain.handle('hl-screen-annotate-state', (event) => {
  if (!trustedMainSender(event)) return { active: false, drawing: false };
  if (!screenAnnotate) return { active: false, drawing: false };
  const state = screenAnnotate.state();
  return { active: state.active === true, drawing: state.drawing === true };
});

/* ---- red border while sharing the entire screen: from the HiveLogic page ---- */
// Same trust boundary as screen markup: the real HiveLogic origin, in the real main window, or nothing.
ipcMain.handle('hl-share-border-set', (event, on) => {
  if (!trustedMainSender(event)) return { ok: false, active: false, code: 'permission_denied' };
  if (on !== true && !shareBorder) return { ok: true, active: false };
  return ensureShareBorder().set(on === true);
});

/* ---- screen markup: from our own overlay windows ---- */
ipcMain.on('hl-overlay-stroke', (event) => {
  if (!overlaySender(event)) return;
  screenAnnotate.recordStroke(event.sender.id);
});
ipcMain.on('hl-overlay-set-drawing', (event, on) => {
  if (!overlaySender(event)) return;
  screenAnnotate.setDrawing(on === true);
});
ipcMain.on('hl-overlay-set-color', (event, value) => {
  if (!overlaySender(event)) return;
  screenAnnotate.setColor(value);
});
ipcMain.on('hl-overlay-undo-request', (event) => {
  if (!overlaySender(event)) return;
  screenAnnotate.undo();
});
ipcMain.on('hl-overlay-clear-request', (event) => {
  if (!overlaySender(event)) return;
  screenAnnotate.clear();
});
// The escape hatch, reachable from the toolbar's Stop button and from Escape
// on any sheet. Left unguarded on purpose beyond "it is one of our windows":
// getting OUT of this mode must never be the thing that fails a check.
ipcMain.on('hl-overlay-panic', (event) => {
  if (!overlaySender(event)) return;
  screenAnnotate.stop();
});

/* ------------------------------------------------------------------ */
/* App lifecycle                                                        */
/* ------------------------------------------------------------------ */
app.whenReady().then(() => {
  cache = new OfflineCache(path.join(app.getPath('userData'), 'offline-cache'));
  // Microphone, camera and screen sharing for calls, from the HiveLogic site only (see permissions.js and display-capture.js).
  installCallMediaPolicy(session.defaultSession, TRUSTED_APP_ORIGIN);
  installDisplayCapture(
    session.defaultSession,
    { desktopCapturer, dialog, systemPreferences, shell, BrowserWindow, log: (m) => log(m), onScreenChosen: (id) => { sharedDisplayId = id; if (shareBorder) shareBorder.refresh(); } },
    TRUSTED_APP_ORIGIN
  );
  installNetworkLayer(session.defaultSession);

  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      {
        label: 'HiveLogic',
        submenu: [
          { role: 'reload' },
          { role: 'forceReload' },
          { type: 'separator' },
          { role: 'resetZoom' },
          // Electron's zoomIn role only binds "CmdOrCtrl+Plus" -- the literal
          // '+' character. On a normal keyboard the physical key next to '0'
          // sends '=' unless Shift is held, so the shortcut people actually
          // press (Ctrl and the +/= key, no Shift) never matched, while
          // resetZoom (Ctrl+0) and zoomOut (Ctrl+-) worked fine because '0'
          // and '-' have no such ambiguity. A second, hidden accelerator for
          // the literal '=' key fixes it without changing what shows in the
          // menu. (Chris, 2026-09-07: zoomed out worked, zoom back in did not.)
          {
            label: 'Zoom In',
            accelerator: 'CommandOrControl+=',
            click: (menuItem, browserWindow) => {
              if (!browserWindow) return;
              const wc = browserWindow.webContents;
              wc.setZoomLevel(wc.getZoomLevel() + 0.5);
            },
          },
          { role: 'zoomIn', visible: false, acceleratorWorksWhenHidden: true },
          { role: 'zoomOut' },
          { type: 'separator' },
          { role: 'togglefullscreen' },
          { type: 'separator' },
          { role: 'quit' },
        ],
      },
      { role: 'editMenu' },
    ])
  );

  createWindow();
  setupAutoUpdate();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
  quitting = true;
  speechAuthorization.clear();
  wakeEnabledSenders.clear();
  nativeSpeech.cancelRecognition();
  stopScreenAnnotate();
  stopShareBorder();
});

// Belt and braces on the global hotkey: whatever else happens on the way out,
// the machine does not keep a HiveLogic key binding after HiveLogic is gone.
app.on('will-quit', () => {
  stopScreenAnnotate();
  stopShareBorder();
  try { if (tray) tray.destroy(); } catch (_) {}
  tray = null;
  try {
    globalShortcut.unregisterAll();
  } catch (_) {}
});
