"use strict";

const http = require("http");
const path = require("path");
const fs = require("fs");
const express = require("express");
const cors = require("cors");
const { Server } = require("socket.io");
const { RoomManager } = require("./rooms");
const { VAPID_PUBLIC_KEY, PUSH_ENABLED, sendPush } = require("./push");
const sec = require("./security");
const { PENNY_PINCH_ENABLED } = require("./features");

const PORT = process.env.PORT || 4000;

// Sites allowed to talk to this server from a browser. Override with a
// comma-separated ALLOWED_ORIGINS env var (e.g. if you add a custom domain).
const ALLOWED_ORIGINS = (
  process.env.ALLOWED_ORIGINS ||
  "https://pick-the-pack-server.onrender.com,https://pickthepack.onrender.com,http://localhost:4000,http://localhost:8081,http://localhost:19006"
)
  .split(",")
  .map((o) => o.trim())
  .filter(Boolean);

/** Requests with no Origin header (the native app, curl, health checks) aren't browser cross-site requests. */
function originAllowed(origin) {
  return !origin || ALLOWED_ORIGINS.includes(origin);
}

const app = express();
app.disable("x-powered-by");

// Security headers on every response.
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  // react-native-web writes its styles into a <style> tag at runtime.
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "media-src 'self' data: blob:",
  // The game's socket server (the app's configured server address) plus
  // any other allowed origin, over both https and wss.
  `connect-src 'self' ${ALLOWED_ORIGINS.flatMap((o) => [o, o.replace(/^http/, "ws")]).join(" ")}`,
  "worker-src 'self'",
  "manifest-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

app.use((req, res, next) => {
  res.setHeader("Content-Security-Policy", CSP);
  res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  // no-referrer: invite links carry the room code (?code=...), which
  // shouldn't leak to any other site.
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=()");
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  next();
});

app.use(
  cors({
    origin(origin, cb) {
      cb(null, originAllowed(origin));
    },
  })
);
app.use(express.json({ limit: "16kb" }));

app.get("/health", (req, res) => {
  res.json({ ok: true, service: "pick-the-pack-server" });
});

// The VAPID public key doesn't need to be secret — it's handed to every
// subscribing browser as part of PushManager.subscribe() anyway — so a
// plain unauthenticated GET is fine. Fetched once, client-side, before a
// player's first subscribe attempt.
app.get("/push/public-key", (req, res) => {
  if (!PUSH_ENABLED) return res.status(503).json({ error: "Push notifications aren't configured on this server." });
  res.json({ publicKey: VAPID_PUBLIC_KEY });
});

// The web build of the mobile app (produced by `npx expo export -p web`)
// is copied into ./public at deploy time — see DEPLOYMENT.md. Serving it
// from this same server means the web app and the game server share one
// origin (no CORS to configure between them) and one Render service.
// No wildcard fallback to index.html here: this app has no client-side
// routing (every screen is in-memory React state, not a URL) — "/" is
// already served by express.static's default index-file behavior, and
// anything else genuinely not found should 404 rather than silently
// return the app shell.
const webBuildDir = path.join(__dirname, "..", "public");
if (fs.existsSync(webBuildDir)) {
  app.use(express.static(webBuildDir, { dotfiles: "deny" }));
}

// Anything else is a 404. Requests that look like someone probing for
// secrets or admin panels are logged so they show up in Render's logs.
const PROBE_RE = /(^|\/)\.(env|git|svn|ht|aws|ssh)|wp-admin|wp-login|phpmyadmin|\.php$|\/admin|\/config|\/backup|\.sql$/i;
app.use((req, res) => {
  if (PROBE_RE.test(req.path)) {
    sec.logSecurity("probe", { ip: req.headers["cf-connecting-ip"] || req.ip, method: req.method, path: req.path.slice(0, 200) });
  }
  res.status(404).type("text/plain").send("Not found");
});

const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin(origin, cb) {
      cb(null, originAllowed(origin));
    },
  },
  // The cors option above only covers HTTP long-polling; WebSocket
  // connections skip CORS entirely, so the Origin is checked here too.
  allowRequest(req, cb) {
    const origin = req.headers.origin;
    if (originAllowed(origin)) return cb(null, true);
    sec.logSecurity("origin-rejected", { ip: req.headers["cf-connecting-ip"] || req.socket.remoteAddress, origin: String(origin).slice(0, 200) });
    cb("Origin not allowed", false);
  },
  // Largest single message accepted. A push subscription (the biggest
  // legitimate payload) is well under 1 KB; socket.io's default is 1 MB.
  maxHttpBufferSize: 16 * 1024,
});

const rooms = new RoomManager();

const eventLimiter = new sec.WindowLimiter(sec.LIMITS.eventsPerSocket);
const createLimiter = new sec.WindowLimiter(sec.LIMITS.createsPerIp);
const joinLimiter = new sec.WindowLimiter(sec.LIMITS.joinsPerIp);
const connectionsByIp = new Map();

// Housekeeping once a minute: forget expired rate-limit windows, and delete
// rooms everyone has been disconnected from for a long time (otherwise
// abandoned rooms would pile up in memory forever).
setInterval(() => {
  eventLimiter.sweep();
  createLimiter.sweep();
  joinLimiter.sweep();
  const removed = rooms.sweepAbandoned(sec.LIMITS.abandonedRoomMs);
  if (removed > 0) console.log(`Removed ${removed} abandoned room(s); ${rooms.rooms.size} active.`);
}, 60_000).unref();

// Keeps hands moving when the player whose turn it is has disconnected:
// after a short wait the server makes their forced move for them (see
// autoSkipDisconnected in rooms.js). Checked every 2 s — cheap, it only
// looks at round-active tables.
setInterval(() => {
  for (const room of rooms.autoSkipDisconnected()) {
    rooms.broadcastState(room, io);
    notifyAfterAction(room);
  }
}, 2_000).unref();

// Caps simultaneous connections per IP before any event handler runs.
io.use((socket, next) => {
  const ip = sec.clientIp(socket);
  const count = (connectionsByIp.get(ip) || 0) + 1;
  if (count > sec.LIMITS.connectionsPerIp) {
    sec.logSecurity("too-many-connections", { ip, count });
    return next(new Error("Too many connections from your network — try again shortly"));
  }
  connectionsByIp.set(ip, count);
  socket.data.ip = ip;
  socket.data.rejections = 0;
  socket.once("disconnect", () => {
    const n = (connectionsByIp.get(ip) || 1) - 1;
    if (n <= 0) connectionsByIp.delete(ip);
    else connectionsByIp.set(ip, n);
  });
  next();
});

/** Errors rooms.js/gameEngine.js throw on purpose are plain Errors with player-facing messages. */
function isExpectedError(err) {
  return err && err.constructor === Error;
}

/**
 * Wraps every socket event: rate-limits it, normalizes the payload and ack,
 * and turns thrown errors into an { ok: false, error } reply. Unexpected
 * errors (bugs, malformed input that slipped through) are logged with
 * their stack server-side and the client only gets a generic message.
 */
function safeHandler(socket, fn, eventName = "event") {
  return (payload, ack) => {
    const reply = typeof ack === "function" ? ack : null;
    const fail = (message) => {
      if (reply) reply({ ok: false, error: message });
      else socket.emit("game-error", { error: message });
    };

    if (!eventLimiter.hit(socket.id)) {
      socket.data.rejections += 1;
      if (socket.data.rejections === 1 || socket.data.rejections % 10 === 0) {
        sec.logSecurity("rate-limited", { ip: socket.data.ip, action: eventName, rejections: socket.data.rejections });
      }
      if (socket.data.rejections >= sec.LIMITS.rejectionsBeforeDisconnect) {
        sec.logSecurity("disconnected-for-flooding", { ip: socket.data.ip });
        socket.disconnect(true);
        return;
      }
      return fail("Slow down a little — too many actions too quickly");
    }

    try {
      fn(sec.asPayload(payload), reply || (() => {}));
    } catch (err) {
      if (isExpectedError(err)) return fail(err.message);
      console.error(`[error] ${eventName} from ${socket.data.ip}:`, err);
      fail("Something went wrong — please try again");
    }
  };
}

/**
 * Push-notifies whoever the flip-turn (or placement-turn) just passed to,
 * if it genuinely changed and they have a subscription registered. Safe
 * to call after every action that could possibly move the turn — see
 * checkTurnNotification, which tracks its own "already notified for this"
 * state so this never double-fires for the same turn.
 */
function notifyTurnIfChanged(room) {
  const idx = rooms.checkTurnNotification(room);
  if (idx === null) return;
  const player = room.players[idx];
  if (!player || !player.pushSubscription) return;
  const isPlacement = room.round && room.round.pendingPlacement === idx;
  sendPush(player.pushSubscription, {
    title: "Pick the Pack",
    body: isPlacement ? "Your turn — place a new target card" : "It's your turn to flip the deck!",
  });
}

/** A player's Penny Pinch handle, or always "" while the feature is off (so older cached clients can't show one either). */
function cleanHandle(raw) {
  return PENNY_PINCH_ENABLED ? sec.cleanPaymentHandle(raw) : "";
}

/**
 * Push-notifies one losing player who took the pot and the winner's Penny
 * Pinch handle (no amounts, no "owe"/"pay" wording). Only reaches players who
 * turned on notifications. Wording stays scorekeeper-neutral ("square
 * up", never "payout") — same as the in-app checklist.
 */
function sendSettlementNotice(room, { playerIdx, debts }) {
  const player = room.players[playerIdx];
  if (!player || !player.pushSubscription) return;
  const lines = debts.map((d) =>
    !PENNY_PINCH_ENABLED
      ? `${d.to} took the pot.`
      : d.handle
      ? `${d.to} took the pot. Square up on Penny Pinch: ${d.handle}`
      : `${d.to} took the pot (no Penny Pinch added yet)`
  );
  sendPush(player.pushSubscription, {
    title: "Round over: time to square up",
    body: lines.join("\n"),
    tag: "pick-the-pack-settle",
  });
}

function notifySettlementIfNew(room) {
  for (const notice of rooms.takeNewSettlementNotices(room)) sendSettlementNotice(room, notice);
}

/** Every post-action notification check: whose turn it is, and who now owes whom. */
function notifyAfterAction(room) {
  notifyTurnIfChanged(room);
  notifySettlementIfNew(room);
}

io.on("connection", (socket) => {
  socket.on(
    "create-room",
    safeHandler(socket, ({ playerName, packAmount, paymentHandle }, ack) => {
      const name = sec.cleanName(playerName);
      if (packAmount !== 5 && packAmount !== 10) throw new Error("Pack must be 5 or 10");
      // Optional — "" is a perfectly valid handle, meaning the player just
      // hasn't added one yet (see SettleUpPanel's "hasn't added their
      // Penny Pinch yet" fallback). cleanPaymentHandle itself still throws
      // for a genuinely invalid (not just empty) value.
      const handle = cleanHandle(paymentHandle);
      if (!createLimiter.hit(socket.data.ip)) {
        sec.logSecurity("create-room-limit", { ip: socket.data.ip });
        throw new Error("You've opened a lot of rooms recently — try again in a few minutes");
      }
      if (rooms.rooms.size >= sec.LIMITS.maxRooms) {
        sec.logSecurity("server-room-cap", { ip: socket.data.ip, rooms: rooms.rooms.size });
        throw new Error("The server is full right now — try again shortly");
      }

      const room = rooms.createRoom({ hostSocketId: socket.id, hostName: name, packAmount, paymentHandle: handle });
      socket.join(room.code);
      socket.data.roomCode = room.code;
      ack({ ok: true, code: room.code, seatToken: rooms.seatTokenFor(room, socket.id) });
      rooms.broadcastState(room, io);
    }, "create-room")
  );

  socket.on(
    "join-room",
    safeHandler(socket, ({ code, playerName, paymentHandle }, ack) => {
      const name = sec.cleanName(playerName);
      // Optional — see the identical note in create-room above.
      const handle = cleanHandle(paymentHandle);
      if (!joinLimiter.hit(socket.data.ip)) {
        sec.logSecurity("join-limit", { ip: socket.data.ip });
        throw new Error("Too many attempts — wait a few minutes and try again");
      }
      const room = rooms.joinRoom({ code: sec.cleanCode(code), socketId: socket.id, playerName: name, paymentHandle: handle });
      socket.join(room.code);
      socket.data.roomCode = room.code;
      ack({ ok: true, code: room.code, seatToken: rooms.seatTokenFor(room, socket.id) });
      rooms.broadcastState(room, io);
    }, "join-room")
  );

  // Fired by the client when its socket reconnects mid-session (see
  // App.js) — reclaims the existing seat. Requires the secret seat token
  // that only the seat's own player received (see rooms.js makeSeatToken).
  socket.on(
    "rejoin-room",
    safeHandler(socket, ({ code, playerName, seatToken }, ack) => {
      if (!joinLimiter.hit(socket.data.ip)) {
        sec.logSecurity("join-limit", { ip: socket.data.ip });
        throw new Error("Too many attempts — wait a few minutes and try again");
      }
      const cleanCode = sec.cleanCode(code);
      let room;
      try {
        room = rooms.rejoinRoom({
          code: cleanCode,
          socketId: socket.id,
          playerName: typeof playerName === "string" ? playerName : "",
          seatToken: sec.cleanSeatToken(seatToken),
        });
      } catch (err) {
        if (/No matching seat/.test(err.message)) sec.logSecurity("rejoin-rejected", { ip: socket.data.ip, code: cleanCode });
        throw err;
      }
      socket.join(room.code);
      socket.data.roomCode = room.code;
      ack({ ok: true });
      rooms.broadcastState(room, io);
    }, "rejoin-room")
  );

  socket.on(
    "leave-room",
    safeHandler(socket, ({ code }, ack) => {
      const roomCode = sec.cleanCode(code);
      const room = rooms.leaveRoom(roomCode, socket.id);
      socket.leave(roomCode);
      if (socket.data.roomCode === roomCode) socket.data.roomCode = null;
      ack({ ok: true });
      if (room) rooms.broadcastState(room, io);
    }, "leave-room")
  );

  // Deals the very first hand from the lobby, before anyone's won
  // anything yet — anyone seated may trigger it. Continuing after a round
  // ends instead goes through ready-for-next-round below, which requires
  // every player to individually opt in (or leave), not just one player
  // deciding for the whole table.
  socket.on(
    "start-round",
    safeHandler(socket, ({ code: rawCode }, ack) => {
      const code = sec.cleanCode(rawCode);
      // Only someone seated at this table may deal it.
      const seated = rooms.rooms.get(code);
      if (!seated) throw new Error("Room not found");
      if (!seated.players.some((p) => p.id === socket.id)) throw new Error("You're not seated in this room");
      // Checked here, not inside startRound itself — anyone whose net can
      // no longer cover this table's ante is removed BEFORE a new hand is
      // dealt, so nobody's ever charged into a negative balance. Their
      // own client gets no ordinary room-state update (they're no longer
      // in room.players by the time one goes out), so tell them directly.
      const booted = rooms.bootIneligiblePlayers(code);
      for (const b of booted) {
        io.to(b.socketId).emit("booted", { reason: "Your balance can't cover this room's ante anymore." });
      }
      const roomAfterBoot = rooms.rooms.get(code);
      if (roomAfterBoot && roomAfterBoot.players.length < 2) {
        // Booting dropped the table below 2 players — nothing left to
        // deal, but the room itself is still real. Reflect its new state
        // rather than surfacing a "need at least 2 players" error nobody
        // asked for.
        ack({ ok: true });
        rooms.broadcastState(roomAfterBoot, io);
        return;
      }
      // No room at all (bad/stale code, or the server lost its in-memory
      // state) — let startRound throw its own "Room not found" below,
      // same as it always has, instead of silently acking ok:true.
      const room = rooms.startRound(code, socket.id);
      ack({ ok: true });
      rooms.broadcastState(room, io);
      notifyAfterAction(room);
    }, "start-round")
  );

  // A dealer's-card (J/6) win pauses the round for everyone to confirm
  // they want to re-ante and continue with the same dealt hands.
  socket.on(
    "recast-bet",
    safeHandler(socket, ({ code }, ack) => {
      const room = rooms.recastBet(sec.cleanCode(code), socket.id);
      ack({ ok: true });
      rooms.broadcastState(room, io);
      notifyAfterAction(room);
    }, "recast-bet")
  );

  // Once a round ends, every other player can signal they're in — purely
  // informational (see readyForNextRound's own doc comment). It never
  // deals; only the winner's deal-next-hand below does that.
  socket.on(
    "ready-for-next-round",
    safeHandler(socket, ({ code }, ack) => {
      const { room, booted } = rooms.readyForNextRound(sec.cleanCode(code), socket.id);
      for (const b of booted) {
        io.to(b.socketId).emit("booted", { reason: "Your balance can't cover this room's ante anymore." });
      }
      ack({ ok: true });
      rooms.broadcastState(room, io);
      notifyAfterAction(room);
    }, "ready-for-next-round")
  );

  // The winner of the last hand deals the next one, whenever they decide
  // to — not gated on anyone else's "I'm in" or on the settle-up checklist
  // (see dealNextHand's own doc comment for why: the app never blocks the
  // game on payment).
  socket.on(
    "deal-next-hand",
    safeHandler(socket, ({ code }, ack) => {
      const { room, booted } = rooms.dealNextHand(sec.cleanCode(code), socket.id);
      for (const b of booted) {
        io.to(b.socketId).emit("booted", { reason: "Your balance can't cover this room's ante anymore." });
      }
      ack({ ok: true });
      rooms.broadcastState(room, io);
      notifyAfterAction(room);
    }, "deal-next-hand")
  );

  // Player tapped one of their own cards, asserting it matches the target.
  // Allowed for any seated player at any moment (matching is a free-for-all).
  // targetCardId is the id of the face-up card the client last saw — lets
  // the server give a friendlier "someone already matched that" message if
  // this tap lost a race to another player's.
  socket.on(
    "tap-card",
    safeHandler(socket, ({ code, cardId, targetCardId }, ack) => {
      const room = rooms.tapCard(sec.cleanCode(code), socket.id, sec.cleanCardId(cardId), sec.cleanOptionalCardId(targetCardId));
      ack({ ok: true });
      rooms.broadcastState(room, io);
      notifyAfterAction(room);
    }, "tap-card")
  );

  // Player tapped the deck, asserting they have no matching card.
  socket.on(
    "tap-deck",
    safeHandler(socket, ({ code }, ack) => {
      const room = rooms.tapDeck(sec.cleanCode(code), socket.id);
      ack({ ok: true });
      rooms.broadcastState(room, io);
      notifyAfterAction(room);
    }, "tap-deck")
  );

  // After a knock leaves 2+ cards in the knocker's hand, they choose one of
  // their own remaining cards to place face-up as the next target — only
  // the player named in round.pendingPlacement may send this.
  socket.on(
    "place-target",
    safeHandler(socket, ({ code, cardId }, ack) => {
      const room = rooms.placeTarget(sec.cleanCode(code), socket.id, sec.cleanCardId(cardId));
      ack({ ok: true });
      rooms.broadcastState(room, io);
      notifyAfterAction(room);
    }, "place-target")
  );

  // Any seated player may force-resolve whoever's currently blocking
  // progress — see skipStuckPlayer's own doc comment for why this isn't
  // host-only and never actually removes a seat.
  socket.on(
    "skip-stuck-player",
    safeHandler(socket, ({ code, targetIndex }, ack) => {
      const { room, booted } = rooms.skipStuckPlayer(sec.cleanCode(code), socket.id, sec.cleanSeatIndex(targetIndex));
      for (const b of booted) {
        io.to(b.socketId).emit("booted", { reason: "Your balance can't cover this room's ante anymore." });
      }
      ack({ ok: true });
      rooms.broadcastState(room, io);
      notifyAfterAction(room);
    }, "skip-stuck-player")
  );

  // A player's own Penny Pinch username or email, shown to
  // whoever owes them on the settle-up checklist. "" clears it.
  socket.on(
    "set-payment-handle",
    safeHandler(socket, ({ code, handle }, ack) => {
      const cleaned = cleanHandle(handle);
      const room = rooms.setPaymentHandle(sec.cleanCode(code), socket.id, cleaned);
      ack({ ok: true });
      rooms.broadcastState(room, io);
      if (cleaned) {
        const me = room.players.find((p) => p.id === socket.id);
        for (const notice of rooms.pendingNoticesForPayee(room, me.name)) sendSettlementNotice(room, notice);
      }
    }, "set-payment-handle")
  );

  // Ticks one entry on the settle-up checklist — "paid" by the player who
  // owes it, "received" by the player being paid. Self-reported, and it
  // never blocks anteing up: see markSettlement in rooms.js.
  socket.on(
    "mark-settlement",
    safeHandler(socket, ({ code, index, kind }, ack) => {
      const room = rooms.markSettlement(
        sec.cleanCode(code),
        socket.id,
        sec.cleanSettlementIndex(index),
        sec.cleanSettlementKind(kind)
      );
      ack({ ok: true });
      rooms.broadcastState(room, io);
    }, "mark-settlement")
  );

  // Registers/clears this player's web-push subscription for "it's your
  // turn" notifications — opt-in, toggled client-side (see GameScreen's
  // sound-toggle-style control). The subscription is validated and rebuilt
  // (see cleanPushSubscription) so it can only ever point at a real
  // browser push service.
  socket.on(
    "register-push-subscription",
    safeHandler(socket, ({ code, subscription }, ack) => {
      if (!PUSH_ENABLED) throw new Error("Push notifications aren't configured on this server");
      let clean;
      try {
        clean = sec.cleanPushSubscription(subscription);
      } catch (err) {
        sec.logSecurity("push-subscription-rejected", { ip: socket.data.ip });
        throw err;
      }
      // Not broadcast — pushSubscription is never part of toPlayerState's
      // player payload (deliberately an explicit allowlist, not a spread),
      // so nothing client-visible actually changes here.
      rooms.registerPushSubscription(sec.cleanCode(code), socket.id, clean);
      ack({ ok: true });
    }, "register-push-subscription")
  );

  socket.on(
    "unregister-push-subscription",
    safeHandler(socket, ({ code }, ack) => {
      rooms.unregisterPushSubscription(sec.cleanCode(code), socket.id);
      ack({ ok: true });
    }, "unregister-push-subscription")
  );

  socket.on("disconnect", () => {
    eventLimiter.hits.delete(socket.id);
    const { room, booted } = rooms.markDisconnected(socket.id, socket.data.roomCode);
    for (const b of booted) {
      io.to(b.socketId).emit("booted", { reason: "Your balance can't cover this room's ante anymore." });
    }
    if (room) rooms.broadcastState(room, io);
  });
});

server.listen(PORT, () => {
  console.log(`Pick the Pack server listening on port ${PORT}`);
  console.log(`Allowed origins: ${ALLOWED_ORIGINS.join(", ")} | push notifications: ${PUSH_ENABLED ? "on" : "OFF"}`);
});

// Log anything that would otherwise crash the process silently.
process.on("unhandledRejection", (err) => console.error("[error] unhandled rejection:", err));
