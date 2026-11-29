"use strict";
/**
 * Bot worker. Forked by run.js with a slice of rooms to play. Every bot is an
 * independent socket.io-client connection that reacts only to its own
 * room-state updates, like a real phone would: creates/joins a room, plays
 * full rounds (knock, flip, place, recast, deal next hand) with human-ish
 * 200–1500 ms think time, sometimes drops its connection and rejoins with its
 * seat token, and leaves when the test ends.
 *
 * Each room gets its own fake client IP (X-Forwarded-For) so the server's
 * per-IP limits treat rooms like separate households. That header is only
 * honoured on a local run; on Render, Cloudflare's CF-Connecting-IP wins.
 */
const Client = require("socket.io-client");
const { monitorEventLoopDelay } = require("perf_hooks");
const { findMandatoryKnock } = require("../src/gameEngine");

const cfg = JSON.parse(process.env.BOT_CFG);
const URL = cfg.url;
const THINK_MIN = cfg.thinkMin ?? 200;
const THINK_MAX = cfg.thinkMax ?? 1500;
const ACK_TIMEOUT = 10_000;

const lag = monitorEventLoopDelay({ resolution: 10 });
lag.enable();

// ------------------------------------------------------------------ stats
const RESERVOIR = 40_000;
const stats = {
  connectOk: 0,
  connectFail: 0,
  connectErrors: {},
  latency: {}, // event -> sampled ms[]
  latencyCount: {},
  acksOk: 0,
  rejectedExpected: 0, // lost a race / cooldown — normal in a real game
  rejectedUnexpected: {}, // message -> count
  ackTimeouts: {},
  unexpectedDisconnects: 0,
  rejoinOk: 0,
  rejoinFail: {},
  booted: 0,
  roundsCompleted: 0,
  violations: {}, // correctness problems, message -> count
  roomsStarted: 0,
  roomsFinishedClean: 0,
  roomsStalled: 0,
  roomsFull: 0,
  createFail: {},
  joinFail: {},
  stateMsgs: 0,
  stateBytes: 0,
  stateSampled: 0,
};
const bump = (obj, k, n = 1) => (obj[k] = (obj[k] || 0) + n);
function recordLatency(event, ms) {
  const arr = (stats.latency[event] ||= []);
  const n = bump(stats.latencyCount, event);
  if (arr.length < RESERVOIR) arr.push(ms);
  else {
    const j = Math.floor(Math.random() * n);
    if (j < RESERVOIR) arr[j] = ms;
  }
}
function violation(msg) {
  bump(stats.violations, msg);
}

const EXPECTED = [
  /Give everyone a moment/,
  /Someone already matched/,
  /not your turn/i,
  /Waiting for a new target/,
  /No active round/,
  /Nothing to (deal|ante|recast|square)/,
  /must knock/,
  /isn't holding anything up/,
  /more time/,
  /Can't leave mid-round/,
  /round is already over/i,
  /doesn't match the target/,
];
const isExpected = (m) => EXPECTED.some((re) => re.test(m));

const rand = (a, b) => a + Math.random() * (b - a);
const think = () => rand(THINK_MIN, THINK_MAX);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function connect(ip) {
  return new Promise((resolve) => {
    const socket = Client(URL, {
      transports: ["websocket"],
      forceNew: true,
      reconnection: false,
      timeout: 20_000,
      extraHeaders: { "x-forwarded-for": ip },
    });
    const done = (ok, err) => {
      socket.off("connect");
      socket.off("connect_error");
      if (ok) stats.connectOk++;
      else {
        stats.connectFail++;
        bump(stats.connectErrors, String(err && err.message ? err.message : err).slice(0, 80));
        socket.close();
      }
      resolve(ok ? socket : null);
    };
    socket.once("connect", () => done(true));
    socket.once("connect_error", (e) => done(false, e));
  });
}

function emitAck(socket, event, payload) {
  const t0 = performance.now();
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      bump(stats.ackTimeouts, event);
      resolve({ ok: false, error: "__timeout__" });
    }, ACK_TIMEOUT);
    socket.emit(event, payload, (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      recordLatency(event, performance.now() - t0);
      if (res && res.ok === false) {
        if (isExpected(res.error)) stats.rejectedExpected++;
        else bump(stats.rejectedUnexpected, `${event}: ${res.error}`.slice(0, 100));
      } else stats.acksOk++;
      resolve(res || { ok: true });
    });
  });
}

function winnersOf(s) {
  if (s.round && Array.isArray(s.round.winnerIndices) && s.round.winnerIndices.length) return s.round.winnerIndices;
  return [s.dealerIndex];
}

// ------------------------------------------------------------------ rooms
class Room {
  constructor(idx, size, pack, endAt) {
    this.idx = idx;
    this.size = size;
    this.pack = pack;
    this.endAt = endAt;
    this.prefix = `R${idx}-`;
    this.ip = `10.${(idx >> 16) & 255}.${(idx >> 8) & 255}.${idx & 255}`;
    this.code = null;
    this.bots = [];
    this.started = false;
    this.lastProgress = Date.now();
    this.lastSig = "";
    this.membershipChanged = false;
    this.lastRoundSig = null;
    this.done = false;
    this.stalledReported = false;
  }

  noteProgress(s) {
    const r = s.round;
    const sig = `${s.status}|${r ? `${r.phase}|${r.faceUpCard && r.faceUpCard.id}|${r.turnIndex}|${r.pendingPlacement}|${r.deckCount}|${r.hands.map((h) => h.length).join(",")}` : ""}|${s.players.length}`;
    if (sig !== this.lastSig) {
      this.lastSig = sig;
      this.lastProgress = Date.now();
      this.stalledReported = false;
    }
  }
}

class Bot {
  constructor(room, seat) {
    this.room = room;
    this.seat = seat;
    this.name = `${room.prefix}P${seat}`;
    this.handle = `pp${room.idx}x${seat}`;
    this.socket = null;
    this.state = null;
    this.timer = null;
    this.seatToken = null;
    this.gone = false; // left / booted / finished
    this.offline = false; // deliberately dropped, about to rejoin
    this.readySent = false;
  }

  attach(socket) {
    this.socket = socket;
    socket.on("room-state", (s) => this.onState(s));
    socket.on("booted", () => {
      stats.booted++;
      this.room.membershipChanged = true;
      this.finish();
    });
    socket.on("disconnect", (reason) => {
      if (!this.gone && !this.offline && reason !== "io client disconnect") stats.unexpectedDisconnects++;
    });
  }

  onState(s) {
    stats.stateMsgs++;
    if (stats.stateMsgs % 25 === 0) {
      stats.stateBytes += Buffer.byteLength(JSON.stringify(s));
      stats.stateSampled++;
    }
    const prev = this.state;
    this.state = s;
    this.check(s, prev);
    this.room.noteProgress(s);
    this.schedule();
  }

  /** Correctness checks on every update this bot receives. */
  check(s, prev) {
    const room = this.room;
    // (room.code is still null for the creator's very first update — the
    // ack and the first broadcast arrive in the same tick.)
    if (room.code && s.code !== room.code) violation("room-state for a different room code");
    for (const p of s.players) if (!p.name.startsWith(room.prefix)) violation("foreign player visible (cross-room leak)");
    if (s.you < 0 || !s.players[s.you] || s.players[s.you].name !== this.name) violation("state's 'you' doesn't point at this player");
    if (prev && prev.players.length !== s.players.length) room.membershipChanged = true;

    const r = s.round;
    if (r) {
      const mine = r.hands[s.you] || [];
      if (mine.some((c) => c === null)) violation("own hand masked");
      // Other hands must be hidden mid-matching.
      if (s.status === "round-active" && r.phase === "matching") {
        r.hands.forEach((h, i) => {
          if (i !== s.you && h.some((c) => c !== null)) violation("opponent cards visible mid-round");
        });
      }
      // No card may appear twice anywhere visible.
      const seen = new Set();
      const all = [...r.hands.flat().filter(Boolean)];
      if (r.faceUpCard) all.push(r.faceUpCard);
      for (const c of all) {
        if (seen.has(c.id)) violation("duplicate card on the table");
        seen.add(c.id);
      }
    }

    // Money: everything paid in = everything won + what's in the pot.
    // Only valid while the original roster is intact (a leaver takes their
    // totals with them).
    if (!room.membershipChanged) {
      const paid = s.players.reduce((a, p) => a + p.totalContributed, 0);
      const won = s.players.reduce((a, p) => a + p.totalWon, 0);
      if (Math.abs(paid - won - s.potAmount) > 0.05) violation("money doesn't add up (paid != won + pot)");
      for (const p of s.players) if (50 + p.totalWon - p.totalContributed < -0.001) violation("player balance went negative");
    }

    if (this.seat === 0 && prev) {
      const wasIdle = prev.status === "lobby" || prev.status === "round-over";
      if (wasIdle && (s.status === "round-active" || s.status === "awaiting-recast" || s.status === "round-over")) this.roundStart = Date.now();
      if (s.status === "round-over" && prev.status !== "round-over") {
        stats.roundsCompleted++;
        if (this.roundStart) recordLatency("__roundSeconds", (Date.now() - this.roundStart) / 1000);
      }
    }
  }

  /** Send an action; if the server says no (lost a race, cooldown), look again shortly — like a person tapping again. */
  async act(event, payload) {
    const res = await emitAck(this.socket, event, payload);
    if (res.ok === false && !this.gone && !this.offline && !this.timer) {
      this.timer = setTimeout(() => {
        this.timer = null;
        this.schedule();
      }, rand(300, 900));
    }
    return res;
  }

  clear() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  later(ms, fn) {
    this.clear();
    this.timer = setTimeout(() => {
      this.timer = null;
      if (!this.gone && !this.offline) fn();
    }, Math.max(0, ms));
  }

  schedule() {
    const s = this.state;
    if (!s || this.gone || this.offline) return;
    const me = s.you;
    const now = Date.now();
    const ending = now >= this.room.endAt;
    const r = s.round;

    if (s.status === "lobby") {
      if (ending || (this.room.started && s.players.length < 2)) return this.later(think(), () => this.leave());
      if (this.seat === 0 && !this.room.started && s.players.length >= this.room.size) {
        this.room.started = true;
        return this.later(think(), () => this.act("start-round", { code: this.room.code }));
      }
      return this.clear();
    }

    if (s.status === "awaiting-recast") {
      if (r && r.recastReady && !r.recastReady[me]) return this.later(think(), () => this.act("recast-bet", { code: this.room.code }));
      return this.clear();
    }

    if (s.status === "round-over") {
      if (ending) return this.later(think(), () => this.leave());
      const winners = winnersOf(s);
      if (winners[0] === me) return this.later(rand(1000, 3000), () => this.act("deal-next-hand", { code: this.room.code }));
      if (r && r.nextRoundReady && !r.nextRoundReady[me]) return this.later(think(), () => this.act("ready-for-next-round", { code: this.room.code }));
      return this.clear();
    }

    if (s.status === "round-active" && r && r.phase === "matching") {
      const hand = r.hands[me] || [];
      if (r.pendingPlacement === me && hand.length) {
        return this.later(think(), () => this.act("place-target", { code: this.room.code, cardId: hand[0].id }));
      }
      if (r.pendingPlacement !== null || !r.faceUpCard) return this.clear();
      const match = findMandatoryKnock(hand, r.faceUpCard.rank);
      if (match) {
        const gate = r.flipPriorityIdx === me ? now : r.knockAvailableAt;
        return this.later(gate - now + think(), () =>
          this.act("tap-card", { code: this.room.code, cardId: match.id, targetCardId: r.faceUpCard.id })
        );
      }
      if (r.turnIndex === me) {
        return this.later(r.flipAvailableAt - now + think(), () => this.act("tap-deck", { code: this.room.code }));
      }
    }
    this.clear();
  }

  async leave() {
    if (this.gone) return;
    const res = await emitAck(this.socket, "leave-room", { code: this.room.code });
    if (res.ok === false && /mid-round/.test(res.error)) return; // will retry on next state
    this.finish();
  }

  finish() {
    this.gone = true;
    this.clear();
    if (this.socket) this.socket.disconnect();
  }

  /** Drop the connection mid-game, come back 2–8 s later on a new socket, reclaim the seat. */
  async chaosReconnect() {
    if (this.gone || !this.seatToken) return;
    this.offline = true;
    this.clear();
    this.socket.disconnect();
    await sleep(rand(2000, 8000));
    if (this.gone) return;
    const socket = await connect(this.room.ip);
    if (!socket) {
      bump(stats.rejoinFail, "connect failed");
      this.gone = true;
      return;
    }
    this.attach(socket);
    const res = await emitAck(socket, "rejoin-room", { code: this.room.code, playerName: this.name, seatToken: this.seatToken });
    this.offline = false;
    if (res.ok === false) {
      bump(stats.rejoinFail, res.error);
      this.finish();
    } else {
      stats.rejoinOk++;
    }
  }
}

async function runRoom(room, chaosPct, quitPct) {
  const bots = Array.from({ length: room.size }, (_, i) => new Bot(room, i));
  room.bots = bots;
  const sockets = await Promise.all(bots.map(() => connect(room.ip)));
  if (sockets.some((s) => !s)) {
    sockets.forEach((s) => s && s.disconnect());
    room.done = true;
    return;
  }
  bots.forEach((b, i) => b.attach(sockets[i]));

  const created = await emitAck(bots[0].socket, "create-room", { playerName: bots[0].name, packAmount: room.pack, paymentHandle: bots[0].handle });
  if (created.ok === false) {
    if (/full/.test(created.error)) stats.roomsFull++;
    bump(stats.createFail, created.error);
    bots.forEach((b) => b.finish());
    room.done = true;
    return;
  }
  room.code = created.code;
  bots[0].seatToken = created.seatToken;
  stats.roomsStarted++;
  for (let i = 1; i < bots.length; i++) {
    await sleep(rand(100, 600)); // friends trickle in
    const j = await emitAck(bots[i].socket, "join-room", { code: room.code, playerName: bots[i].name, paymentHandle: bots[i].handle });
    if (j.ok === false) {
      bump(stats.joinFail, j.error);
      bots[i].finish();
      room.size -= 1;
    } else bots[i].seatToken = j.seatToken;
  }
  // If joins failed, let the creator re-evaluate with the reduced size.
  bots[0].schedule();

  // Some players close the app mid-game and never come back.
  for (const b of bots) {
    if (Math.random() * 100 < quitPct) {
      setTimeout(() => {
        if (!b.gone && b.state && b.state.status !== "lobby") {
          stats.quitters = (stats.quitters || 0) + 1;
          b.finish();
        }
      }, rand(8000, Math.max(9000, room.endAt - Date.now() - 10_000)));
      continue;
    }
  }
  // Schedule the occasional dropped connection for a random time mid-test.
  for (const b of bots) {
    if (Math.random() * 100 < chaosPct) {
      setTimeout(() => b.chaosReconnect(), rand(5000, Math.max(6000, room.endAt - Date.now() - 10_000)));
    }
  }
}

// ----------------------------------------------------------- main
async function main() {
  const { rooms: roomSpecs, rampMs, durationMs, chaosPct, graceMs, quitPct = 0 } = cfg;
  const start = Date.now();
  const endAt = start + rampMs + durationMs;
  const rooms = roomSpecs.map((r) => new Room(r.idx, r.size, r.pack, endAt));

  // Watchdog: if a room hasn't moved for 30 s+ (a bot vanished while holding
  // the turn), the lowest connected seat uses the real "skip" button —
  // and the room is counted as stalled if even that doesn't move it.
  const watchdog = setInterval(() => {
    const now = Date.now();
    for (const room of rooms) {
      if (!room.code || room.bots.every((b) => b.gone)) continue;
      const any = room.bots.find((b) => !b.gone && !b.offline && b.state);
      if (!any) continue;
      const s = any.state;
      if (s.status === "lobby") continue;
      const r = s.round;
      if (r && now > r.skipAvailableAt + 1500) {
        let blocker = null;
        if (s.status === "round-active") blocker = r.pendingPlacement ?? r.turnIndex;
        else if (s.status === "awaiting-recast" && r.recastReady) blocker = r.recastReady.findIndex((x, i) => !x && s.players[i].connected);
        else if (s.status === "round-over") blocker = winnersOf(s)[0];
        const skipper = room.bots.find((b) => !b.gone && !b.offline && b.state && b.state.you !== blocker);
        if (blocker !== null && blocker >= 0 && skipper) emitAck(skipper.socket, "skip-stuck-player", { code: room.code, targetIndex: blocker });
      }
      if (now - room.lastProgress > 45_000 && !room.stalledReported) {
        room.stalledReported = true;
        stats.roomsStalled++;
        if ((stats.stalledSamples ||= []).length < 6) {
          const r = s.round;
          stats.stalledSamples.push({
            room: room.idx, status: s.status, you: s.you, turn: r && r.turnIndex, pending: r && r.pendingPlacement,
            face: r && r.faceUpCard && r.faceUpCard.id, recast: r && r.recastReady, next: r && r.nextRoundReady, winners: winnersOf(s),
            players: s.players.map((p) => `${p.name}:${p.connected ? "on" : "off"}`).join(" "),
            bots: room.bots.map((b) => `${b.gone ? "gone" : b.offline ? "offline" : "live"}${b.timer ? "+timer" : ""}`).join(" "),
            skipIn: r ? Math.round((r.skipAvailableAt - now) / 1000) : null,
            log: s.log.slice(-4).map((l) => l.message),
          });
        }
      }
    }
  }, 5000);

  const per = roomSpecs.length > 1 ? rampMs / roomSpecs.length : 0;
  const launches = rooms.map((room, i) =>
    sleep(i * per).then(() => runRoom(room, chaosPct, quitPct)).catch((e) => violation(`bot crash: ${e.message}`))
  );
  await Promise.all(launches);

  // Wait for the test window plus a grace period for hands in progress to finish.
  while (Date.now() < endAt + graceMs) {
    if (Date.now() > endAt && rooms.every((r) => r.bots.every((b) => b.gone))) break;
    await sleep(500);
    // Poke idle bots at end-of-test so lobby/round-over bots leave.
    if (Date.now() > endAt) for (const r of rooms) for (const b of r.bots) if (!b.gone && !b.timer && !b.offline) b.schedule();
  }
  clearInterval(watchdog);
  for (const r of rooms) {
    if (r.code && r.bots.length && r.bots.every((b) => b.gone)) stats.roomsFinishedClean++;
    else if (r.code && (stats.unfinishedCount = (stats.unfinishedCount || 0) + 1) && (stats.unfinished ||= []).length < 5) {
      stats.unfinished.push({
        room: r.idx,
        quietForS: Math.round((Date.now() - r.lastProgress) / 1000),
        bots: r.bots.map((b) => ({ gone: b.gone, offline: b.offline, status: b.state && b.state.status, you: b.state && b.state.you, turn: b.state && b.state.round && b.state.round.turnIndex, pending: b.state && b.state.round && b.state.round.pendingPlacement, players: b.state && b.state.players.map((p) => `${p.name}:${p.connected ? "on" : "off"}`).join(" ") })),
      });
    }
    for (const b of r.bots) if (!b.gone) b.finish();
  }
  stats.clientLoopP99ms = lag.percentile(99) / 1e6;
  stats.clientLoopMaxMs = lag.max / 1e6;
  stats.quitters = stats.quitters || 0;
  process.send({ type: "done", stats });
  setTimeout(() => process.exit(0), 200);
}

main();
