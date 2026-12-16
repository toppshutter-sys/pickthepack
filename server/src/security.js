"use strict";

/**
 * Input validation, rate limiting and security logging for the socket API.
 * Everything a client sends is untrusted: these helpers normalize it into
 * the exact shapes rooms.js expects, or throw a player-facing error.
 */

// ---------------------------------------------------------------- logging

/**
 * One JSON line per security-relevant event, prefixed so it's easy to
 * search for in Render's Logs tab ("[security]"). Never logs seat tokens,
 * push keys or full push endpoints.
 */
function logSecurity(event, details = {}) {
  console.warn(`[security] ${JSON.stringify({ event, at: new Date().toISOString(), ...details })}`);
}

// ------------------------------------------------------------- validation

const NAME_MAX = 20;
const ROOM_CODE_RE = /^[A-HJ-NP-Z2-9]{5}$/; // same alphabet makeRoomCode uses
const CARD_ID_RE = /^(A|[2-9]|10|J|Q|K)-(clubs|diamonds|spades|hearts)$/;

function asPayload(payload) {
  return payload && typeof payload === "object" && !Array.isArray(payload) ? payload : {};
}

function cleanName(raw) {
  if (typeof raw !== "string") throw new Error("Enter your name first");
  // Drop control/format characters (incl. zero-width and bidi overrides)
  // and collapse whitespace, so names can't be invisible or spoof others.
  const name = raw.replace(/[\p{C}]/gu, "").replace(/\s+/g, " ").trim();
  if (!name) throw new Error("Enter your name first");
  if ([...name].length > NAME_MAX) throw new Error(`Names can be at most ${NAME_MAX} characters`);
  return name;
}

/** Same "Room not found" a real miss gives — a malformed code isn't distinguishable from an unknown one. */
function cleanCode(raw) {
  const code = typeof raw === "string" ? raw.trim().toUpperCase() : "";
  if (!ROOM_CODE_RE.test(code)) throw new Error("Room not found");
  return code;
}

function cleanCardId(raw) {
  if (typeof raw !== "string" || !CARD_ID_RE.test(raw)) throw new Error("That isn't a valid card");
  return raw;
}

function cleanOptionalCardId(raw) {
  if (raw === undefined || raw === null) return undefined;
  return cleanCardId(raw);
}

function cleanSeatIndex(raw) {
  if (!Number.isInteger(raw) || raw < 0 || raw > 5) throw new Error("Invalid player");
  return raw;
}

// Penny Pinch sends money to a username or an email address.
const PAYMENT_HANDLE_MAX = 100;
const PAYMENT_HANDLE_RE = /^[\p{L}\p{N}._+\-@]*$/u;
const EMAIL_RE = /^[^@]+@[^@]+\.[^@.]+$/;

/** A player's own Penny Pinch username or email. "" clears it. */
function cleanPaymentHandle(raw) {
  if (raw === undefined || raw === null) return "";
  if (typeof raw !== "string") throw new Error("Enter your Penny Pinch username or email");
  const handle = raw.replace(/[\p{C}]/gu, "").trim();
  if (/\s/.test(handle)) throw new Error("Usernames and emails can't contain spaces");
  if ([...handle].length > PAYMENT_HANDLE_MAX) throw new Error(`Keep it under ${PAYMENT_HANDLE_MAX} characters`);
  if (!PAYMENT_HANDLE_RE.test(handle)) throw new Error("Use only letters, numbers and . _ + - @");
  if (handle.includes("@") && !EMAIL_RE.test(handle)) throw new Error("That email doesn't look right");
  return handle;
}

function cleanSettlementIndex(raw) {
  if (!Number.isInteger(raw) || raw < 0 || raw > 99) throw new Error("That entry isn't on the checklist anymore");
  return raw;
}

function cleanSettlementKind(raw) {
  if (raw !== "paid" && raw !== "received") throw new Error("Unknown square-up action");
  return raw;
}

function cleanSeatToken(raw) {
  return typeof raw === "string" && raw.length <= 64 ? raw : "";
}

// Browser push services. A subscription pointing anywhere else is refused,
// so nobody can make this server send requests to arbitrary addresses.
const PUSH_HOST_SUFFIXES = [
  "fcm.googleapis.com", // Chrome, Edge (Chromium), Android
  "push.services.mozilla.com", // Firefox
  "push.apple.com", // Safari / iOS home-screen web apps
  "notify.windows.com", // legacy Edge / Windows
];
const B64URL_RE = /^[A-Za-z0-9_-]+={0,2}$/;

function cleanPushSubscription(raw) {
  const bad = () => new Error("That notification subscription isn't valid");
  if (!raw || typeof raw !== "object") throw bad();
  const { endpoint, keys } = raw;
  if (typeof endpoint !== "string" || endpoint.length > 1024) throw bad();
  let url;
  try {
    url = new URL(endpoint);
  } catch {
    throw bad();
  }
  const host = url.hostname.toLowerCase();
  const allowed = PUSH_HOST_SUFFIXES.some((s) => host === s || host.endsWith(`.${s}`));
  if (url.protocol !== "https:" || url.port || url.username || url.password || !allowed) throw bad();
  if (!keys || typeof keys !== "object") throw bad();
  const { p256dh, auth } = keys;
  if (typeof p256dh !== "string" || p256dh.length > 200 || !B64URL_RE.test(p256dh)) throw bad();
  if (typeof auth !== "string" || auth.length > 100 || !B64URL_RE.test(auth)) throw bad();
  // Rebuilt from scratch: only these three fields are ever stored.
  return { endpoint, keys: { p256dh, auth } };
}

// ----------------------------------------------------------- rate limits

/** Fixed-window counter keyed by an arbitrary string (an IP, a socket id). */
class WindowLimiter {
  constructor({ limit, windowMs }) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.hits = new Map(); // key -> { count, resetAt }
  }

  /** Records one hit; returns true if it's allowed, false if over the limit. */
  hit(key, now = Date.now()) {
    let entry = this.hits.get(key);
    if (!entry || now >= entry.resetAt) {
      entry = { count: 0, resetAt: now + this.windowMs };
      this.hits.set(key, entry);
    }
    entry.count += 1;
    return entry.count <= this.limit;
  }

  /** Drops expired entries so the map can't grow without bound. */
  sweep(now = Date.now()) {
    for (const [key, entry] of this.hits) if (now >= entry.resetAt) this.hits.delete(key);
  }
}

/** A positive whole number from an environment variable, or the default. */
function envInt(name, fallback) {
  const n = Number(process.env[name]);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

// Every limit below can be changed on Render (Environment tab) without a
// code change — e.g. raise MAX_ROOMS after moving to a bigger instance.
const LIMITS = {
  // Any socket event. Fast tapping in a real game is a few per second.
  eventsPerSocket: { limit: 30, windowMs: 5_000 },
  // A socket that keeps hammering after being told to slow down is cut off.
  rejectionsBeforeDisconnect: 50,
  // The per-IP limits are deliberately roomy: everyone on the same wifi —
  // and often everyone on the same mobile carrier, behind carrier NAT —
  // shares one public IP. Room codes come from 32^5 ≈ 33 million
  // possibilities, so even the higher join limit makes guessing a code
  // hopeless.
  // New rooms per IP.
  createsPerIp: { limit: envInt("CREATES_PER_IP", 30), windowMs: 10 * 60_000 },
  // Join / rejoin attempts per IP — stops guessing room codes or seat tokens.
  joinsPerIp: { limit: envInt("JOINS_PER_IP", 150), windowMs: 10 * 60_000 },
  // Simultaneous connections per IP.
  connectionsPerIp: envInt("CONNECTIONS_PER_IP", 100),
  // Rooms on the whole server at once. ~500 rooms is ~2,000 players and
  // fits comfortably in a 512 MB instance (load test: ~320 MB at 500 rooms).
  maxRooms: envInt("MAX_ROOMS", 500),
  // Rooms where everyone has been disconnected this long are deleted.
  abandonedRoomMs: 30 * 60_000,
};

/**
 * The real client IP. Render sits behind Cloudflare, which sets
 * CF-Connecting-IP itself (a client can't spoof it through Cloudflare);
 * X-Forwarded-For and the raw address are fallbacks for local runs.
 */
function clientIp(socket) {
  const h = socket.handshake.headers || {};
  const cf = h["cf-connecting-ip"];
  if (typeof cf === "string" && cf) return cf.trim();
  const xff = h["x-forwarded-for"];
  if (typeof xff === "string" && xff) return xff.split(",")[0].trim();
  return socket.handshake.address || "unknown";
}

module.exports = {
  logSecurity,
  asPayload,
  cleanName,
  cleanCode,
  cleanCardId,
  cleanOptionalCardId,
  cleanSeatIndex,
  cleanSeatToken,
  cleanPaymentHandle,
  cleanSettlementIndex,
  cleanSettlementKind,
  cleanPushSubscription,
  WindowLimiter,
  LIMITS,
  clientIp,
  NAME_MAX,
};
