'use strict';
// Windows popups and the tray (2026-12-04). Made-up windows; no Electron needed.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  TRUSTED_APP_ORIGIN,
  isAllowedNotificationRequest,
  isAllowedNotificationCheck,
  isAllowedCallMediaRequest,
  installCallMediaPolicy,
} = require('../src/permissions');
const { shouldHideOnClose, showMainWindow, trayMenuTemplate } = require('../src/tray');

const O = TRUSTED_APP_ORIGIN;

test('popups are allowed for the HiveLogic site only', () => {
  assert.equal(isAllowedNotificationRequest('notifications', { requestingUrl: O + '/x' }), true);
  assert.equal(isAllowedNotificationRequest('notifications', { requestingUrl: 'https://evil.example/' }), false);
  assert.equal(isAllowedNotificationRequest('notifications', { requestingUrl: O + '.evil.example/' }), false);
  assert.equal(isAllowedNotificationRequest('notifications', {}), false);
  assert.equal(isAllowedNotificationRequest('geolocation', { requestingUrl: O }), false);
  assert.equal(isAllowedNotificationCheck('notifications', O, {}), true);
  assert.equal(isAllowedNotificationCheck('notifications', '', { requestingUrl: O + '/a' }), true);
  assert.equal(isAllowedNotificationCheck('notifications', 'https://evil.example', {}), false);
  assert.equal(isAllowedNotificationCheck('clipboard-read', O, {}), false);
});

test('the call rule itself still refuses popups, and the installed policy answers both', () => {
  assert.equal(isAllowedCallMediaRequest('notifications', { requestingUrl: O }), false);
  let req, chk;
  installCallMediaPolicy({ setPermissionRequestHandler: (f) => { req = f; }, setPermissionCheckHandler: (f) => { chk = f; } });
  const ask = (perm, url) => { let r; req(null, perm, (v) => { r = v; }, { requestingUrl: url }); return r; };
  assert.equal(ask('notifications', O + '/'), true);
  assert.equal(ask('notifications', 'https://evil.example/'), false);
  assert.equal(ask('geolocation', O + '/'), false);
  assert.equal(chk(null, 'notifications', O, {}), true);
  assert.equal(chk(null, 'notifications', 'https://evil.example', {}), false);
});

test('the close button hides to the tray on Windows only, and never while quitting', () => {
  assert.equal(shouldHideOnClose({ platform: 'win32', quitting: false }), true);
  assert.equal(shouldHideOnClose({ platform: 'win32', quitting: true }), false);
  assert.equal(shouldHideOnClose({ platform: 'darwin', quitting: false }), false);
  assert.equal(shouldHideOnClose({ platform: 'linux', quitting: false }), false);
});

test('showing the window restores a minimised one, shows a hidden one, and ignores a gone one', () => {
  const calls = [];
  const win = (o) => ({ isDestroyed: () => !!o.gone, isMinimized: () => !!o.min, isVisible: () => o.vis !== false, restore: () => calls.push('restore'), show: () => calls.push('show'), focus: () => calls.push('focus') });
  assert.equal(showMainWindow(win({ vis: false })), true);
  assert.deepEqual(calls.splice(0), ['show', 'focus']);
  assert.equal(showMainWindow(win({ min: true })), true);
  assert.deepEqual(calls.splice(0), ['restore', 'focus']);
  assert.equal(showMainWindow(win({ gone: true })), false);
  assert.equal(showMainWindow(null), false);
  assert.deepEqual(calls, []);
});

test('the tray menu opens and quits', () => {
  const log = [];
  const m = trayMenuTemplate({ onOpen: () => log.push('open'), onQuit: () => log.push('quit') });
  assert.deepEqual(m.map((i) => i.label || i.type), ['Open HiveLogic', 'separator', 'Quit HiveLogic']);
  m[0].click(); m[2].click();
  assert.deepEqual(log, ['open', 'quit']);
});

test('the app is wired for it: tray icon ships in assets, preload bridge, window-id, version bumped', () => {
  const root = path.join(__dirname, '..');
  const main = fs.readFileSync(path.join(root, 'src/main.js'), 'utf8');
  const pre = fs.readFileSync(path.join(root, 'src/preload.js'), 'utf8');
  assert.ok(fs.existsSync(path.join(root, 'assets/tray.ico')), 'icon is under assets/, which is packaged');
  assert.ok(main.includes("setAppUserModelId('net.ghgrp.hivelogic')"));
  assert.ok(main.includes("ipcMain.handle('hl-show-window'") && main.includes('isTrustedIpcSender(event, TRUSTED_APP_ORIGIN)'));
  assert.ok(pre.includes("showWindow:") && pre.includes("'hl-show-window'"));
  assert.ok(main.includes('quitting = true'), 'real quits are told apart from the X');
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version, '1.1.3');
});
