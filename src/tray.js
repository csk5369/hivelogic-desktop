'use strict';

/* Windows: keep HiveLogic running in the tray when its window is closed, so message and call popups still arrive (2026-12-04).
   The pieces that decide things live here, with no Electron in them, so they can be tested. main.js wires them to the real window and tray. */

// Closing the window hides it, unless the app is really on its way out (Quit from the tray or menu, or an update installing).
function shouldHideOnClose({ platform, quitting }) {
  return platform === 'win32' && !quitting;
}

// Bring the window back from the tray or from being minimised, and put it in front. Returns false when there is no window to show.
function showMainWindow(win) {
  if (!win || (typeof win.isDestroyed === 'function' && win.isDestroyed())) return false;
  if (typeof win.isMinimized === 'function' && win.isMinimized()) win.restore();
  if (typeof win.isVisible === 'function' && !win.isVisible()) win.show();
  win.focus();
  return true;
}

function trayMenuTemplate({ onOpen, onQuit }) {
  return [
    { label: 'Open HiveLogic', click: onOpen },
    { type: 'separator' },
    { label: 'Quit HiveLogic', click: onQuit },
  ];
}

const TRAY_TIP = 'HiveLogic';
const TRAY_HINT = {
  title: 'HiveLogic is still running',
  content: 'You will keep getting message and call alerts. To close it completely, right-click this icon and choose Quit.',
};

module.exports = { shouldHideOnClose, showMainWindow, trayMenuTemplate, TRAY_TIP, TRAY_HINT };
