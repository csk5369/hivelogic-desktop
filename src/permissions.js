'use strict';

const TRUSTED_APP_ORIGIN = 'https://hivelogic-live.vercel.app';

function readOrigin(value) {
  if (typeof value !== 'string' || value.length > 2048) return null;
  try {
    return new URL(value).origin;
  } catch (_) {
    return null;
  }
}

function isTrustedOrigin(value, trustedOrigin = TRUSTED_APP_ORIGIN) {
  return readOrigin(value) === trustedOrigin;
}

function isTrustedIpcSender(event, trustedOrigin = TRUSTED_APP_ORIGIN) {
  try {
    const senderUrl =
      (event && event.senderFrame && event.senderFrame.url) ||
      (event && event.sender && typeof event.sender.getURL === 'function'
        ? event.sender.getURL()
        : '');
    return isTrustedOrigin(senderUrl, trustedOrigin);
  } catch (_) {
    return false;
  }
}

function isExactAudioMediaRequest(permission, details) {
  if (permission !== 'media' || !details || typeof details !== 'object') {
    return false;
  }

  if (Array.isArray(details.mediaTypes)) {
    return (
      details.mediaTypes.length === 1 &&
      details.mediaTypes[0] === 'audio'
    );
  }

  return details.mediaType === 'audio';
}

function isAllowedAudioPermissionRequest(
  permission,
  details,
  trustedOrigin = TRUSTED_APP_ORIGIN
) {
  if (!isExactAudioMediaRequest(permission, details)) return false;
  const requestingUrl = details.requestingUrl || details.securityOrigin || '';
  return isTrustedOrigin(requestingUrl, trustedOrigin);
}

function isAllowedAudioPermissionCheck(
  permission,
  requestingOrigin,
  details,
  trustedOrigin = TRUSTED_APP_ORIGIN
) {
  return (
    isExactAudioMediaRequest(permission, details) &&
    isTrustedOrigin(requestingOrigin, trustedOrigin)
  );
}

function installAudioPermissionPolicy(
  electronSession,
  trustedOrigin = TRUSTED_APP_ORIGIN
) {
  electronSession.setPermissionRequestHandler(
    (_webContents, permission, callback, details) => {
      let allowed = false;
      try {
        allowed = isAllowedAudioPermissionRequest(
          permission,
          details,
          trustedOrigin
        );
      } catch (_) {
        allowed = false;
      }
      callback(allowed);
    }
  );

  electronSession.setPermissionCheckHandler(
    (_webContents, permission, requestingOrigin, details) => {
      try {
        return isAllowedAudioPermissionCheck(
          permission,
          requestingOrigin,
          details,
          trustedOrigin
        );
      } catch (_) {
        return false;
      }
    }
  );
}

/* Calls: microphone, camera and screen sharing from the HiveLogic site only.
   Added for the Mac test build (2026-11-20): Kevin could not turn on his camera or share his screen in a HiveConnect call, because the app
   allowed the microphone alone. Every request still has to come from the exact HiveLogic origin, and only the media kinds below are allowed. */
function callMediaKinds(details) {
  if (!details || typeof details !== 'object') return [];
  if (Array.isArray(details.mediaTypes)) return details.mediaTypes;
  return details.mediaType ? [details.mediaType] : [];
}

// A screen share (getDisplayMedia) reaches this rule as a "media" request that names no media kinds at all (checked in Electron 37,
// 2026-11-30). It is allowed from the HiveLogic site because what is shared is still decided by the person, in the share question
// that display-capture.js asks; without this the share was refused before that question could appear.
function isScreenShareRequest(permission, details) {
  return permission === 'media' && callMediaKinds(details).length === 0;
}

function isAllowedCallMediaRequest(permission, details, trustedOrigin = TRUSTED_APP_ORIGIN) {
  if (permission !== 'media' && permission !== 'display-capture') return false;
  const requestingUrl = (details && (details.requestingUrl || details.securityOrigin)) || '';
  if (!isTrustedOrigin(requestingUrl, trustedOrigin)) return false;
  if (permission === 'display-capture' || isScreenShareRequest(permission, details)) return true;
  const kinds = callMediaKinds(details);
  return kinds.every((k) => k === 'audio' || k === 'video');
}

function isAllowedCallMediaCheck(permission, requestingOrigin, details, trustedOrigin = TRUSTED_APP_ORIGIN) {
  if (permission !== 'media' && permission !== 'display-capture') return false;
  // Electron can leave the origin blank on these checks; the page's own address is then in the details.
  const origin = requestingOrigin || (details && (details.requestingUrl || details.securityOrigin || details.embeddingOrigin)) || '';
  if (!isTrustedOrigin(origin, trustedOrigin)) return false;
  if (permission === 'display-capture') return true;
  const kinds = callMediaKinds(details);
  return kinds.length > 0 && kinds.every((k) => k === 'audio' || k === 'video');
}

/* Windows popups (2026-12-04): a message or call alert from HiveLogic may show as a system popup. Only the HiveLogic site can ask;
   every other site, and every other permission, is still refused. */
function isAllowedNotificationRequest(permission, details, trustedOrigin = TRUSTED_APP_ORIGIN) {
  if (permission !== 'notifications') return false;
  return isTrustedOrigin((details && (details.requestingUrl || details.securityOrigin)) || '', trustedOrigin);
}

function isAllowedNotificationCheck(permission, requestingOrigin, details, trustedOrigin = TRUSTED_APP_ORIGIN) {
  if (permission !== 'notifications') return false;
  const origin = requestingOrigin || (details && (details.requestingUrl || details.securityOrigin || details.embeddingOrigin)) || '';
  return isTrustedOrigin(origin, trustedOrigin);
}

function installCallMediaPolicy(electronSession, trustedOrigin = TRUSTED_APP_ORIGIN) {
  electronSession.setPermissionRequestHandler((_webContents, permission, callback, details) => {
    let allowed = false;
    try {
      allowed =
        isAllowedCallMediaRequest(permission, details, trustedOrigin) ||
        isAllowedNotificationRequest(permission, details, trustedOrigin);
    } catch (_) {
      allowed = false;
    }
    callback(allowed);
  });
  electronSession.setPermissionCheckHandler((_webContents, permission, requestingOrigin, details) => {
    try {
      return (
        isAllowedCallMediaCheck(permission, requestingOrigin, details, trustedOrigin) ||
        isAllowedNotificationCheck(permission, requestingOrigin, details, trustedOrigin)
      );
    } catch (_) {
      return false;
    }
  });
}

module.exports = {
  TRUSTED_APP_ORIGIN,
  installCallMediaPolicy,
  isAllowedCallMediaRequest,
  isAllowedCallMediaCheck,
  isAllowedNotificationRequest,
  isAllowedNotificationCheck,
  installAudioPermissionPolicy,
  isAllowedAudioPermissionCheck,
  isAllowedAudioPermissionRequest,
  isExactAudioMediaRequest,
  isTrustedIpcSender,
  isTrustedOrigin,
};
