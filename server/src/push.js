"use strict";

const webpush = require("web-push");

/**
 * VAPID keys authenticate this server to browser push services (Google's,
 * Mozilla's, Apple's, etc.). The public half is handed to every subscribing
 * browser; the PRIVATE half must stay secret, so both are read only from
 * environment variables — never committed. Set them in Render's dashboard
 * (Environment tab) for production, or in server/.env (git-ignored) for
 * local runs via `npm run start:local`. Generate a fresh pair with
 * `npx web-push generate-vapid-keys`.
 *
 * If they're missing, push notifications are simply switched off (the rest
 * of the game works normally) and a warning is logged at startup.
 */
const VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY || "";
const VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY || "";
const VAPID_SUBJECT = process.env.VAPID_SUBJECT || "mailto:visionnaireent@gmail.com";

const PUSH_ENABLED = Boolean(VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY);

if (PUSH_ENABLED) {
  webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
} else {
  console.warn("[push] VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY not set — push notifications are disabled.");
}

/**
 * Sends one push notification, swallowing the failure modes that just mean
 * "this subscription is dead" (uninstalled, permissions revoked, browser
 * storage cleared) rather than anything the caller can act on — there's no
 * retry that makes sense here, and the only reference to a bad
 * subscription is the in-memory player object that handed it to us, which
 * naturally gets overwritten the next time (if ever) that player
 * re-subscribes.
 */
function sendPush(subscription, payload) {
  if (!PUSH_ENABLED || !subscription) return Promise.resolve();
  return webpush.sendNotification(subscription, JSON.stringify(payload)).catch(() => {});
}

module.exports = { VAPID_PUBLIC_KEY, PUSH_ENABLED, sendPush };
