"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { RoomManager, FLIP_COOLDOWN_MS, KNOCK_COOLDOWN_MS, HISTORY_LIMIT, STARTING_BALANCE, STUCK_GRACE_MS, AUTO_SKIP_DISCONNECTED_MS } = require("./rooms");
const engine = require("./gameEngine");

/** Runs fn with resolveOpeningTarget forced to report a two-way instant-win split (seats 0 and 1). */
function withForcedSplit(fn) {
  const original = engine.resolveOpeningTarget;
  engine.resolveOpeningTarget = ({ hands, deck, dealerIndex }) => ({
    phase: "instant-win", hands, deck, winnerIndices: [0, 1], category: "sequential", dealerIndex,
  });
  try { return fn(); } finally { engine.resolveOpeningTarget = original; }
}
const { findMandatoryKnock } = engine;
const c = engine.makeCard;

function seatRoom(names) {
  const rooms = new RoomManager();
  const room = rooms.createRoom({ hostSocketId: "s0", hostName: names[0], packAmount: 5, paymentHandle: `${names[0]}-pp` });
  for (let i = 1; i < names.length; i++) {
    rooms.joinRoom({ code: room.code, socketId: `s${i}`, playerName: names[i], paymentHandle: `${names[i]}-pp` });
  }
  return { rooms, room };
}

test("leaveRoom: removes the player from the lobby", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  const after = rooms.leaveRoom(room.code, "s1");
  assert.deepEqual(after.players.map((p) => p.name), ["Ann", "Cy"]);
});

test("leaveRoom: the very last player leaving deletes the room", () => {
  const { rooms, room } = seatRoom(["Ann"]);
  const after = rooms.leaveRoom(room.code, "s0");
  assert.equal(after, null);
  assert.throws(() => rooms.startRound(room.code), /Room not found/);
});

test("leaveRoom: rejected mid-round — indices are load-bearing for an active hand", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  // Keep re-dealing until we land on a matching-phase round rather than an instant win.
  let r;
  do {
    r = rooms.startRound(room.code);
  } while (r.status !== "round-active");
  assert.throws(() => rooms.leaveRoom(room.code, "s1"), /Can't leave mid-round/);
});

test("leaveRoom: dealerIndex shifts down when someone before the dealer leaves", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  room.dealerIndex = 2; // Cy deals
  const after = rooms.leaveRoom(room.code, "s0"); // Ann (index 0) leaves
  assert.deepEqual(after.players.map((p) => p.name), ["Bo", "Cy"]);
  assert.equal(after.dealerIndex, 1); // still points at Cy
});

test("leaveRoom: dealerIndex clamps to 0 when the last-seated dealer leaves", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  room.dealerIndex = 2; // Cy deals
  const after = rooms.leaveRoom(room.code, "s2"); // Cy leaves
  assert.deepEqual(after.players.map((p) => p.name), ["Ann", "Bo"]);
  assert.equal(after.dealerIndex, 0);
});

test("leaveRoom: leaving between hands (round-over) resets the room to a fresh lobby", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  let r;
  do {
    r = rooms.startRound(room.code);
  } while (r.status !== "round-over");
  const after = rooms.leaveRoom(room.code, "s1");
  assert.equal(after.status, "lobby");
  assert.equal(after.round, null);
});

test("leaveRoom: unknown room throws", () => {
  const rooms = new RoomManager();
  assert.throws(() => rooms.leaveRoom("NOPE1", "s0"), /Room not found/);
});

test("leaveRoom: a socket not seated in the room throws", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo"]);
  assert.throws(() => rooms.leaveRoom(room.code, "stranger"), /not seated/);
});

test("leaveRoom: when a non-host leaves and only the host remains, the host's table stays open in the lobby", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo"]); // Ann (s0) is the host
  const after = rooms.leaveRoom(room.code, "s1"); // Bo leaves
  assert.deepEqual(after.players.map((p) => p.name), ["Ann"]);
  assert.equal(after.status, "lobby");
  assert.equal(after.round, null);
});

test("leaveRoom: when the host leaves and only a non-host remains, the table stays open for them too", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo"]); // Ann (s0) is the host
  const after = rooms.leaveRoom(room.code, "s0"); // Ann (host) leaves
  assert.notEqual(after, null, "the room stays open — the host has no special claim to keep it alive that Bo lacks");
  assert.deepEqual(after.players.map((p) => p.name), ["Bo"]);
  assert.equal(after.status, "lobby");
  assert.equal(after.round, null);
  // Still just one player — a round genuinely can't start yet, but the
  // table itself is alive and waiting, not deleted out from under Bo.
  assert.throws(() => rooms.startRound(room.code), /Need at least 2 players/);
});

test("leaveRoom: a disconnected (not left) player still counts as present — table doesn't close on the other player", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]); // Ann is host
  rooms.markDisconnected("s0"); // Ann's connection dropped, but she's still seated (disconnect, not leave)
  const after = rooms.leaveRoom(room.code, "s1"); // Bo leaves
  // Two players still remain (Ann disconnected + Cy connected) — not
  // actually down to one, so the solo-player lobby-reset never fires.
  assert.deepEqual(after.players.map((p) => p.name), ["Ann", "Cy"]);
});

test("_netFor: a fresh player's net is STARTING_BALANCE, not 0", () => {
  const { rooms, room } = seatRoom(["Ann"]);
  assert.equal(rooms._netFor(room.players[0]), STARTING_BALANCE);
});

test("bootIneligiblePlayers: leaves everyone alone when every net covers the ante", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]); // packAmount 5, all fresh at STARTING_BALANCE
  const booted = rooms.bootIneligiblePlayers(room.code);
  assert.deepEqual(booted, []);
  assert.equal(room.players.length, 3);
});

test("bootIneligiblePlayers: removes a connected player whose net can't cover the ante", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]); // packAmount 5
  // Drive Bo's net down to 4 (< the $5 ante) without touching anyone else.
  room.players[1].totalContributed = STARTING_BALANCE - 4;
  const booted = rooms.bootIneligiblePlayers(room.code);
  assert.deepEqual(booted, [{ socketId: "s1", name: "Bo" }]);
  assert.deepEqual(room.players.map((p) => p.name), ["Ann", "Cy"]);
});

test("bootIneligiblePlayers: a disconnected player is left alone, not booted", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  room.players[1].totalContributed = STARTING_BALANCE - 4; // Bo can't afford it...
  rooms.markDisconnected("s1"); // ...but is already gone from play, not actively at risk
  const booted = rooms.bootIneligiblePlayers(room.code);
  assert.deepEqual(booted, []);
  assert.equal(room.players.length, 3);
});

test("bootIneligiblePlayers: dealerIndex is reindexed the same way leaveRoom does", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  room.dealerIndex = 2; // Cy deals
  room.players[0].totalContributed = STARTING_BALANCE - 4; // Ann (index 0) can't afford it
  rooms.bootIneligiblePlayers(room.code);
  assert.deepEqual(room.players.map((p) => p.name), ["Bo", "Cy"]);
  assert.equal(room.dealerIndex, 1); // still points at Cy
});

test("bootIneligiblePlayers: booting down to one player resets the table to a fresh lobby", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo"]);
  room.players[1].totalContributed = STARTING_BALANCE - 4; // Bo can't afford it
  const booted = rooms.bootIneligiblePlayers(room.code);
  assert.deepEqual(booted, [{ socketId: "s1", name: "Bo" }]);
  assert.deepEqual(room.players.map((p) => p.name), ["Ann"]);
  assert.equal(room.status, "lobby");
});

test("bootIneligiblePlayers: booting the last remaining player deletes the room", () => {
  const { rooms, room } = seatRoom(["Ann"]);
  room.players[0].totalContributed = STARTING_BALANCE - 4;
  const booted = rooms.bootIneligiblePlayers(room.code);
  assert.deepEqual(booted, [{ socketId: "s0", name: "Ann" }]);
  assert.throws(() => rooms.startRound(room.code), /Room not found/);
});

test("bootIneligiblePlayers: unknown room returns an empty list rather than throwing", () => {
  const rooms = new RoomManager();
  assert.deepEqual(rooms.bootIneligiblePlayers("NOPE1"), []);
});

test("registerPushSubscription: stores the subscription on the player", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo"]);
  const sub = { endpoint: "https://example.com/push/abc", keys: { p256dh: "x", auth: "y" } };
  rooms.registerPushSubscription(room.code, "s0", sub);
  assert.deepEqual(room.players[0].pushSubscription, sub);
});

test("registerPushSubscription: rejected for an unknown room", () => {
  const rooms = new RoomManager();
  assert.throws(() => rooms.registerPushSubscription("NOPE1", "s0", {}), /Room not found/);
});

test("registerPushSubscription: rejected for a socket not seated in the room", () => {
  const { rooms, room } = seatRoom(["Ann"]);
  assert.throws(() => rooms.registerPushSubscription(room.code, "stranger", {}), /not seated/);
});

test("unregisterPushSubscription: clears a previously-registered subscription", () => {
  const { rooms, room } = seatRoom(["Ann"]);
  rooms.registerPushSubscription(room.code, "s0", { endpoint: "https://example.com/push/abc" });
  rooms.unregisterPushSubscription(room.code, "s0");
  assert.equal(room.players[0].pushSubscription, null);
});

test("toPlayerState: never exposes a player's pushSubscription to anyone, including themselves", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo"]);
  rooms.registerPushSubscription(room.code, "s0", { endpoint: "https://example.com/push/abc" });
  const state = rooms.toPlayerState(room, "s0");
  for (const p of state.players) {
    assert.equal(p.pushSubscription, undefined, "pushSubscription must never leave the server");
  }
});

test("checkTurnNotification: null when there's no active round (lobby)", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo"]);
  assert.equal(rooms.checkTurnNotification(room), null);
});

test("checkTurnNotification: returns the flip-turn player once, then null on a repeat check with no change", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  const r = forceRoundActive(rooms, room);
  const idx = rooms.checkTurnNotification(room);
  assert.equal(idx, r.round.turnIndex);
  assert.equal(rooms.checkTurnNotification(room), null, "unchanged turn shouldn't notify again");
});

test("checkTurnNotification: fires again once the turn actually moves to someone else", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  const r = forceRoundActive(rooms, room);
  rooms.checkTurnNotification(room); // consume the initial notification
  room.lastFlipAt = Date.now() - (FLIP_COOLDOWN_MS + 100);
  const after = rooms.tapDeck(room.code, `s${r.round.turnIndex}`);
  if (after.status !== "round-active") return; // the flip itself resolved the round — nothing further to check
  assert.equal(rooms.checkTurnNotification(room), after.round.turnIndex);
});

test("checkTurnNotification: the stored key is cleared once checked again after the round ends", () => {
  // checkTurnNotification only ever updates its stored key when it's
  // actually called (production calls it after every relevant action —
  // see notifyTurnIfChanged in index.js — so this never gets stale
  // there), so this checks it explicitly rather than expecting the key to
  // spontaneously update just because the round resolved.
  const { rooms, room } = seatRoom(["Ann", "Bo"]);
  forceRoundActive(rooms, room);
  rooms.checkTurnNotification(room);
  assert.notEqual(room.lastTurnKey, null);
  forceRoundOver(rooms, room);
  assert.equal(rooms.checkTurnNotification(room), null, "no active round left to notify about");
  assert.equal(room.lastTurnKey, null, "leaving round-active clears the tracked key once re-checked");
});

test("startRound: from the lobby (no winner yet), any seated player may start it", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  // Any of the three socket ids should be accepted for the very first round.
  const after = rooms.startRound(room.code, "s2");
  assert.notEqual(after.status, "lobby");
});

test("startRound: after a round ends, only the winner (now dealerIndex) may deal the next one", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  let r;
  do {
    r = rooms.startRound(room.code, "s0");
  } while (r.status !== "round-over");

  const winnerSocketId = `s${r.dealerIndex}`;
  const loserSocketId = r.dealerIndex === 0 ? "s1" : "s0";

  assert.throws(
    () => rooms.startRound(room.code, loserSocketId),
    /who won the last round, can deal the next one/
  );
  // The winner themself is unaffected by that rejection and can still deal.
  assert.doesNotThrow(() => rooms.startRound(room.code, winnerSocketId));
});

test("startRound: omitting socketId (internal/test callers) skips the winner check", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  let r;
  do {
    r = rooms.startRound(room.code);
  } while (r.status !== "round-over");
  // No socketId passed — should not throw even though a winner is set.
  assert.doesNotThrow(() => rooms.startRound(room.code));
});

/** Re-deals until the round lands on a dealer's-card win (awaiting-recast). */
function forceAwaitingRecast(rooms, room) {
  let r;
  do {
    r = rooms.startRound(room.code);
  } while (r.status !== "awaiting-recast");
  return r;
}

test("recastBet: a dealer's-card win pauses the round without ending it or re-dealing", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  const r = forceAwaitingRecast(rooms, room);
  assert.equal(r.round.phase, "dealer-card-win");
  assert.ok(r.round.faceUpCard.rank === "J" || r.round.faceUpCard.rank === "6");
  assert.equal(r.potAmount, 0); // paid out to the dealer already
  assert.ok(r.round.wonAmount > 0);
  assert.equal(r.dealerIndex, room.dealerIndex); // dealer unchanged — they keep dealing
});

test("recastBet: the round only proceeds once every connected player has recast", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  const before = forceAwaitingRecast(rooms, room);
  const originalHands = before.round.hands;

  let after = rooms.recastBet(room.code, "s0");
  assert.equal(after.status, "awaiting-recast", "still waiting on Bo and Cy");
  after = rooms.recastBet(room.code, "s1");
  assert.equal(after.status, "awaiting-recast", "still waiting on Cy");
  after = rooms.recastBet(room.code, "s2");
  // Everyone's recast now — should have moved on (to another
  // awaiting-recast if it repeated, or to round-active/round-over).
  assert.notEqual(after.status, "lobby");
  if (after.status === "awaiting-recast") {
    assert.deepEqual(after.round.hands, originalHands, "no re-deal on a repeat");
  } else {
    assert.deepEqual(after.round.hands, originalHands, "same hands carried into the real round");
  }
});

test("recastBet: ante is collected again from everyone on the recast", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  forceAwaitingRecast(rooms, room);
  const contributedBefore = room.players.map((p) => p.totalContributed);

  rooms.recastBet(room.code, "s0");
  rooms.recastBet(room.code, "s1");
  const after = rooms.recastBet(room.code, "s2");

  after.players.forEach((p, i) => {
    assert.equal(p.totalContributed, contributedBefore[i] + room.packAmount);
  });
});

test("recastBet: rejected when nothing is awaiting recast", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo"]);
  assert.throws(() => rooms.recastBet(room.code, "s0"), /Nothing to recast right now/);
});

test("recastBet: rejected for a socket not seated in the room", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  forceAwaitingRecast(rooms, room);
  assert.throws(() => rooms.recastBet(room.code, "stranger"), /not seated/);
});

test("recastBet: a disconnected player is skipped, not waited on", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  forceAwaitingRecast(rooms, room);
  rooms.markDisconnected("s2"); // Cy vanishes instead of recasting
  rooms.recastBet(room.code, "s0");
  const after = rooms.recastBet(room.code, "s1");
  // Only Ann and Bo needed to recast — Cy being disconnected shouldn't
  // block progress. It may legitimately land right back on another
  // dealer-card-win (a fresh cycle) — the thing to prove is that it's a
  // NEW cycle (recastReady reset), not the same one still stuck on Cy.
  if (after.status === "awaiting-recast") {
    assert.equal(after.recastReady.size, 0, "fresh cycle, not still stuck waiting on this one");
  }
});

test("recastBet: the last holdout disconnecting resolves the wait automatically", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  forceAwaitingRecast(rooms, room);
  rooms.recastBet(room.code, "s0");
  rooms.recastBet(room.code, "s1");
  // Cy is the only holdout — disconnecting them (instead of recasting)
  // should resolve the round rather than leaving it stuck forever (it
  // may legitimately land on a fresh dealer-card-win cycle instead).
  const { room: after } = rooms.markDisconnected("s2");
  if (after.status === "awaiting-recast") {
    assert.equal(after.recastReady.size, 0, "fresh cycle, not still stuck waiting on this one");
  }
});

/** Re-deals until a round resolves outright (instant win or dealer's-card win having already recast through) into round-over. */
function forceRoundOver(rooms, room) {
  let r;
  do {
    // This loop discards a "round-active" attempt wholesale and just
    // redeals — no matching-phase play is simulated — but startRound
    // still antes on every single attempt, not just the one that finally
    // sticks. Reset financials before each try, or a run of bad luck can
    // inflate totalContributed far past what a genuine round ever would,
    // tripping the ante-eligibility check (see bootIneligiblePlayers) on
    // a player who never actually got charged more than once for real.
    room.potAmount = 0;
    for (const p of room.players) {
      p.totalContributed = 0;
      p.totalWon = 0;
    }
    r = rooms.startRound(room.code);
  } while (r.status !== "round-over");
  return r;
}

/** The socketId of (one of) the winner(s) of the hand that just ended — see _lastWinnerIndices. */
function winnerSocketId(rooms, room) {
  return room.players[rooms._lastWinnerIndices(room)[0]].id;
}

test("readyForNextRound: rejected when the round isn't actually over", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo"]);
  assert.throws(() => rooms.readyForNextRound(room.code, "s0"), /Nothing to ante up for right now/);
});

test("readyForNextRound: rejected for a socket not seated in the room", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  forceRoundOver(rooms, room);
  assert.throws(() => rooms.readyForNextRound(room.code, "stranger"), /not seated/);
});

test("readyForNextRound: purely informational — never deals, even once every connected player has signaled they're in", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  forceRoundOver(rooms, room);
  const contributedBefore = room.players.map((p) => p.totalContributed);

  let { room: after, booted } = rooms.readyForNextRound(room.code, "s0");
  assert.deepEqual(booted, []);
  ({ room: after } = rooms.readyForNextRound(room.code, "s1"));
  ({ room: after } = rooms.readyForNextRound(room.code, "s2"));
  // Everyone's "in" now — still round-over, nobody's ante touched, no
  // fresh hand. Only dealNextHand (the winner's own call) deals.
  assert.equal(after.status, "round-over");
  assert.deepEqual(after.players.map((p) => p.totalContributed), contributedBefore);
  assert.deepEqual(rooms.toPlayerState(after, "s0").round.nextRoundReady, [true, true, true]);
});

test("markDisconnected: never auto-deals, even when the disconnecting player was the only holdout", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  forceRoundOver(rooms, room);
  const contributedBefore = room.players.map((p) => p.totalContributed);
  rooms.readyForNextRound(room.code, "s0");
  rooms.readyForNextRound(room.code, "s1");
  // Cy was the only one who hadn't signaled "in" — disconnecting them
  // used to auto-deal the next hand; it no longer deals anything at all.
  const { room: after, booted } = rooms.markDisconnected("s2");
  assert.deepEqual(booted, []);
  assert.equal(after.status, "round-over");
  assert.deepEqual(after.players.map((p) => p.totalContributed), contributedBefore);
});

test("dealNextHand: the winner of the last hand can deal the next one", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  forceRoundOver(rooms, room);
  const contributedBefore = room.players.map((p) => p.totalContributed);
  const { room: after } = rooms.dealNextHand(room.code, winnerSocketId(rooms, room));
  // A fresh hand dealt — checked via ante collection, not `status`, since
  // the new deal can itself land right back on round-over (a real,
  // ~1-in-5-ish instant-win outcome), which would make that flaky.
  after.players.forEach((p, i) => {
    if (p.connected) assert.equal(p.totalContributed, contributedBefore[i] + room.packAmount);
  });
});

test("dealNextHand: rejected for anyone who isn't the winner of the last hand", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  const r = forceRoundOver(rooms, room);
  const winnerIdx = rooms._lastWinnerIndices(room)[0];
  const loserIdx = room.players.findIndex((p, i) => i !== winnerIdx);
  assert.throws(
    () => rooms.dealNextHand(room.code, room.players[loserIdx].id),
    new RegExp(`Only ${room.players[winnerIdx].name}, who won the last hand, can deal the next one`)
  );
});

test("dealNextHand: any winner on a split pot can deal", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo"]);
  // Real hands can no longer tie outright (same-sequence ties break by
  // suit), so force a split result to exercise the split-pot path.
  const hands = [
    [c("4", "hearts"), c("5", "clubs"), c("6", "spades")],
    [c("4", "spades"), c("5", "hearts"), c("6", "hearts")],
  ];
  const deck = [c("2", "spades")]; // dummy — just needs a non-J/6 top card
  rooms._collectAnte(room);
  withForcedSplit(() => rooms._resolveTarget(room, hands, deck));
  assert.equal(room.status, "round-over");
  assert.deepEqual(rooms._lastWinnerIndices(room), [0, 1]);

  // Either winner's socket can deal — not just the first one.
  assert.doesNotThrow(() => rooms.dealNextHand(room.code, room.players[1].id));
});

test("dealNextHand: deals even when nobody tapped 'I'm in' and nobody squared up", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  forceRoundOver(rooms, room);
  assert.ok(room.settlement.length > 0, "something should be owed from the hand that just ended");
  const contributedBefore = room.players.map((p) => p.totalContributed);
  // Nobody called readyForNextRound, nobody marked a settlement entry paid.
  const { room: after } = rooms.dealNextHand(room.code, winnerSocketId(rooms, room));
  after.players.forEach((p, i) => {
    if (p.connected) assert.equal(p.totalContributed, contributedBefore[i] + room.packAmount);
  });
});

test("dealNextHand: boots a player who can no longer afford the ante", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  forceRoundOver(rooms, room);
  const winnerIdx = rooms._lastWinnerIndices(room)[0];
  // Any seat other than the winner's — forceRoundOver doesn't control who
  // wins, so picking by position (not by name) keeps this correct however
  // the forced round happened to resolve.
  const target = room.players.find((p, i) => i !== winnerIdx);
  target.totalWon = 0;
  target.totalContributed = STARTING_BALANCE - 4; // net = 50 + 0 - 46 = 4, can't cover the $5 ante

  const { room: after, booted } = rooms.dealNextHand(room.code, room.players[winnerIdx].id);
  assert.deepEqual(booted, [{ socketId: target.id, name: target.name }]);
  assert.ok(!after.players.some((p) => p.name === target.name));
});

test("dealNextHand: rejected when the round isn't actually over", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo"]);
  assert.throws(() => rooms.dealNextHand(room.code, "s0"), /Nothing to deal right now/);
});

test("dealNextHand: rejected for a socket not seated in the room", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  forceRoundOver(rooms, room);
  assert.throws(() => rooms.dealNextHand(room.code, "stranger"), /not seated/);
});

test("toPlayerState: exposes nextRoundReady the same shape as recastReady", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  forceRoundOver(rooms, room);
  const state = rooms.toPlayerState(room, "s0");
  // 3 players, only one of whom (Ann) has readied up here — with a 3rd
  // player in the mix, one confirmation can never complete the wait on
  // its own, so this can't land on the same "already dealt/booted before
  // we got to look" ambiguity a 2-player table risks (forceRoundOver's
  // own redeal loop collects ante on every failed attempt, same as a
  // real round would — with enough retries that alone can legitimately
  // exhaust STARTING_BALANCE, which is a real, expected interaction with
  // the eligibility check, not a bug in either).
  assert.deepEqual(state.round.nextRoundReady, [false, false, false]);
  rooms.readyForNextRound(room.code, "s0");
  assert.deepEqual(rooms.toPlayerState(room, "s0").round.nextRoundReady, [true, false, false]);
});

test("leaveRoom: rejected during awaiting-recast — same load-bearing-indices reasoning as round-active", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  forceAwaitingRecast(rooms, room);
  assert.throws(() => rooms.leaveRoom(room.code, "s1"), /Can't leave mid-round/);
});

test("joinRoom: allowed between hands (round-over), not just from the lobby", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo"]);
  let r;
  do {
    r = rooms.startRound(room.code);
  } while (r.status !== "round-over");
  const after = rooms.joinRoom({ code: room.code, socketId: "late", playerName: "Cy", paymentHandle: "pp" });
  assert.deepEqual(after.players.map((p) => p.name), ["Ann", "Bo", "Cy"]);
});

test("joinRoom: rejected mid-round (round-active) — no hand to slot a new player into", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo"]);
  let r;
  do {
    r = rooms.startRound(room.code);
  } while (r.status !== "round-active");
  assert.throws(
    () => rooms.joinRoom({ code: room.code, socketId: "late", playerName: "Cy", paymentHandle: "pp" }),
    /Round already in progress/
  );
});

test("joinRoom: rejected during awaiting-recast", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  forceAwaitingRecast(rooms, room);
  assert.throws(
    () => rooms.joinRoom({ code: room.code, socketId: "late", playerName: "Dee", paymentHandle: "pp" }),
    /Round already in progress/
  );
});

test("joinRoom: capped at 6 players even between hands", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy", "Dee", "Eve", "Fay"]);
  assert.throws(
    () => rooms.joinRoom({ code: room.code, socketId: "s6", playerName: "Gus", paymentHandle: "pp" }),
    /Room is full/
  );
});

test("joinRoom: rejected when the name is already taken at this table", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo"]);
  assert.throws(
    () => rooms.joinRoom({ code: room.code, socketId: "s2", playerName: "Ann", paymentHandle: "pp" }),
    /already in this room/
  );
});

test("joinRoom: name uniqueness is case-insensitive", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo"]);
  assert.throws(
    () => rooms.joinRoom({ code: room.code, socketId: "s2", playerName: "ann", paymentHandle: "pp" }),
    /already in this room/
  );
  assert.throws(
    () => rooms.joinRoom({ code: room.code, socketId: "s2", playerName: "ANN", paymentHandle: "pp" }),
    /already in this room/
  );
});

test("joinRoom: a genuinely different name is unaffected by the uniqueness check", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo"]);
  const after = rooms.joinRoom({ code: room.code, socketId: "s2", playerName: "Cy", paymentHandle: "pp" });
  assert.deepEqual(after.players.map((p) => p.name), ["Ann", "Bo", "Cy"]);
});

test("rejoinRoom: reclaims a disconnected player's seat under a new socket id", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo"]);
  rooms.markDisconnected("s0");
  const after = rooms.rejoinRoom({ code: room.code, socketId: "s0-new", playerName: "Ann", seatToken: room.players[0].seatToken });
  const ann = after.players.find((p) => p.name === "Ann");
  assert.equal(ann.id, "s0-new");
  assert.equal(ann.connected, true);
  assert.equal(after.players.length, 2, "reclaims the existing seat, doesn't add a new one");
});

test("rejoinRoom: matching is case-insensitive", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo"]);
  rooms.markDisconnected("s0");
  const after = rooms.rejoinRoom({ code: room.code, socketId: "s0-new", playerName: "ann", seatToken: room.players[0].seatToken });
  assert.equal(after.players.find((p) => p.name === "Ann").connected, true);
});

test("rejoinRoom: a socket for a still-connected player can also refresh its id (idempotent)", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo"]);
  const after = rooms.rejoinRoom({ code: room.code, socketId: "s0-refreshed", playerName: "Ann", seatToken: room.players[0].seatToken });
  assert.equal(after.players.find((p) => p.name === "Ann").id, "s0-refreshed");
});

test("rejoinRoom: throws when no seat matches that name", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo"]);
  assert.throws(
    () => rooms.rejoinRoom({ code: room.code, socketId: "s9", playerName: "Zed" }),
    /No matching seat/
  );
});

test("rejoinRoom: throws for an unknown room code", () => {
  const rooms = new RoomManager();
  assert.throws(
    () => rooms.rejoinRoom({ code: "NOPE1", socketId: "s0", playerName: "Ann" }),
    /Room not found/
  );
});

test("rejoinRoom: works mid-round too — a reconnect shouldn't be blocked the way a fresh join is", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  let r;
  do {
    r = rooms.startRound(room.code);
  } while (r.status !== "round-active");
  rooms.markDisconnected("s1");
  const after = rooms.rejoinRoom({ code: room.code, socketId: "s1-new", playerName: "Bo", seatToken: room.players[1].seatToken });
  assert.equal(after.players.find((p) => p.name === "Bo").connected, true);
});

/**
 * Re-deals until the round lands in the Matching Phase (round-active) AND
 * the flip-turn player has no mandatory match sitting in their hand — the
 * cooldown tests below need a flip attempt to actually reach tapDeck's
 * cooldown check rather than being turned away first by the engine's own
 * "you must knock instead" rule, which a randomly dealt hand can otherwise
 * trigger and make these tests flaky.
 */
function forceRoundActive(rooms, room) {
  let r;
  do {
    r = rooms.startRound(room.code);
  } while (
    r.status !== "round-active" ||
    findMandatoryKnock(r.round.hands[r.round.turnIndex], r.round.faceUpCard.rank)
  );
  return r;
}

test("tapDeck: rejected when attempted before the flip cooldown has elapsed", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  const r = forceRoundActive(rooms, room);
  // The cooldown baseline is set the instant the round starts, so the
  // player whose turn it is can't flip immediately either.
  const turnSocketId = `s${r.round.turnIndex}`;
  assert.throws(() => rooms.tapDeck(room.code, turnSocketId), /moment to look/);
});

test("tapDeck: succeeds once the cooldown has elapsed", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  const r = forceRoundActive(rooms, room);
  // Backdate lastFlipAt directly instead of sleeping in the test — same
  // effect as real time having passed, without slowing the suite down.
  room.lastFlipAt = Date.now() - (FLIP_COOLDOWN_MS + 100);
  const turnSocketId = `s${r.round.turnIndex}`;
  assert.doesNotThrow(() => rooms.tapDeck(room.code, turnSocketId));
});

test("tapDeck: a second flip right after a successful one is rejected again", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  const r = forceRoundActive(rooms, room);
  room.lastFlipAt = Date.now() - (FLIP_COOLDOWN_MS + 100);
  const after = rooms.tapDeck(room.code, `s${r.round.turnIndex}`);
  // A plain flip never auto-knocks or ends the round (flipping always
  // opens the revealed card to the free-for-all — see gameEngine.js), so
  // the round is always still active here.
  assert.equal(after.status, "round-active");
  // Whoever's turn it is now (advanced by the flip) tries again immediately.
  const nextTurnSocketId = `s${after.round.turnIndex}`;
  assert.throws(() => rooms.tapDeck(room.code, nextTurnSocketId), /moment to look/);
});

test("tapCard: knocking is independent of the flip cooldown (lastFlipAt) — only its own knock cooldown applies", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  const r = forceRoundActive(rooms, room);
  // lastFlipAt is fresh (round just started) — knocking should be entirely
  // unaffected by it. Backdate ONLY lastTargetAt (the knock cooldown's own
  // baseline, tested separately below) so this test isolates "the flip
  // cooldown doesn't gate knocking" from the knock cooldown itself. Pick a
  // card whose rank is guaranteed not to match the target (a random card
  // from the hand could legitimately match and knock successfully, which
  // would make this assertion flaky) so we can confirm we get the engine's
  // own "no match" style error, not either cooldown's error.
  room.lastTargetAt = Date.now() - (KNOCK_COOLDOWN_MS + 100);
  const nonTurnPlayerIdx = (r.round.turnIndex + 1) % 3;
  const targetRank = r.round.faceUpCard.rank;
  const nonMatchingCard = r.round.hands[nonTurnPlayerIdx].find((c) => c.rank !== targetRank);
  assert.ok(nonMatchingCard, "expected at least one non-matching card in the test hand");
  assert.throws(
    () => rooms.tapCard(room.code, `s${nonTurnPlayerIdx}`, nonMatchingCard.id, r.round.faceUpCard.id),
    (err) => !/moment to look/.test(err.message) && !/moment to see/.test(err.message)
  );
});

test("tapDeck: flipping is independent of the knock cooldown (lastTargetAt) — only its own flip cooldown applies", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  const r = forceRoundActive(rooms, room);
  // lastTargetAt is fresh (round just started) — flipping should be
  // entirely unaffected by it, only by lastFlipAt (backdated here).
  room.lastFlipAt = Date.now() - (FLIP_COOLDOWN_MS + 100);
  assert.doesNotThrow(() => rooms.tapDeck(room.code, `s${r.round.turnIndex}`));
});

test("toPlayerState: exposes flipAvailableAt derived from lastFlipAt", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  forceRoundActive(rooms, room);
  const state = rooms.toPlayerState(room, "s0");
  assert.equal(state.round.flipAvailableAt, room.lastFlipAt + FLIP_COOLDOWN_MS);
});

test("toPlayerState: exposes knockAvailableAt derived from lastTargetAt", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  forceRoundActive(rooms, room);
  const state = rooms.toPlayerState(room, "s0");
  assert.equal(state.round.knockAvailableAt, room.lastTargetAt + KNOCK_COOLDOWN_MS);
});

test("startRound: resets the flip cooldown baseline when the Matching Phase begins", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  forceRoundActive(rooms, room);
  room.lastFlipAt = 0; // simulate a stale baseline from a prior round
  const before = Date.now();
  forceRoundActive(rooms, room); // re-deals until Matching Phase begins again
  assert.ok(room.lastFlipAt >= before);
});

test("startRound: resets the knock cooldown baseline when the Matching Phase begins", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  forceRoundActive(rooms, room);
  room.lastTargetAt = 0; // simulate a stale baseline from a prior round
  const before = Date.now();
  forceRoundActive(rooms, room);
  assert.ok(room.lastTargetAt >= before);
});

/**
 * Re-deals until the round lands in the Matching Phase AND at least one
 * player (any seat, regardless of turn) holds a genuine mandatory match
 * against the target — the knock cooldown tests need a real matching card
 * to knock, not just any card, to isolate the cooldown from the engine's
 * own "doesn't match" rejection.
 */
function forceRoundActiveWithMatch(rooms, room) {
  let r;
  let matchInfo;
  do {
    r = rooms.startRound(room.code);
    matchInfo = undefined;
    if (r.status === "round-active") {
      const targetRank = r.round.faceUpCard.rank;
      for (let i = 0; i < r.round.hands.length; i++) {
        const m = findMandatoryKnock(r.round.hands[i], targetRank);
        if (m) {
          matchInfo = { playerIdx: i, card: m };
          break;
        }
      }
    }
  } while (r.status !== "round-active" || !matchInfo);
  return { r, matchInfo };
}

test("tapCard: rejected when attempted before the knock cooldown has elapsed", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  const { matchInfo } = forceRoundActiveWithMatch(rooms, room);
  // lastTargetAt is fresh (round just started) — even a genuinely matching
  // card should be turned away by the cooldown, not accepted.
  assert.throws(
    () => rooms.tapCard(room.code, `s${matchInfo.playerIdx}`, matchInfo.card.id, null),
    /moment to see/
  );
});

test("tapCard: succeeds once the knock cooldown has elapsed", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  const { matchInfo } = forceRoundActiveWithMatch(rooms, room);
  room.lastTargetAt = Date.now() - (KNOCK_COOLDOWN_MS + 100);
  assert.doesNotThrow(() => rooms.tapCard(room.code, `s${matchInfo.playerIdx}`, matchInfo.card.id, null));
});

test("tapCard: a pending placement is reported as such, not misreported as the knock cooldown", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  const { matchInfo } = forceRoundActiveWithMatch(rooms, room);
  room.lastTargetAt = Date.now() - (KNOCK_COOLDOWN_MS + 100);
  const after = rooms.tapCard(room.code, `s${matchInfo.playerIdx}`, matchInfo.card.id, null);
  if (after.round.pendingPlacement === null || after.round.pendingPlacement === undefined) {
    return; // this particular knock didn't leave a placement pending — nothing to check here
  }
  const anotherPlayerIdx = (matchInfo.playerIdx + 1) % 3;
  assert.throws(
    () => rooms.tapCard(room.code, `s${anotherPlayerIdx}`, "does-not-matter", null),
    /Waiting for a new target card to be placed/
  );
});

test("tapDeck: a pending placement is reported as such, not misreported as the flip cooldown", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  const { matchInfo } = forceRoundActiveWithMatch(rooms, room);
  room.lastTargetAt = Date.now() - (KNOCK_COOLDOWN_MS + 100);
  const after = rooms.tapCard(room.code, `s${matchInfo.playerIdx}`, matchInfo.card.id, null);
  if (after.round.pendingPlacement === null || after.round.pendingPlacement === undefined) {
    return; // this particular knock didn't leave a placement pending — nothing to check here
  }
  // lastFlipAt is fresh (round just started) — before this was fixed,
  // tapDeck's cooldown check ran before any pendingPlacement check and
  // would have wrongly reported this as "try again in a second" instead
  // of the accurate "waiting for a new target" message.
  assert.throws(
    () => rooms.tapDeck(room.code, `s${after.round.turnIndex}`),
    /Waiting for a new target card to be placed/
  );
});

test("toPlayerState: flipPriorityIdx is null for the opening dealt target, set to the flipper after a plain flip", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  const r = forceRoundActive(rooms, room);
  let state = rooms.toPlayerState(room, "s0");
  assert.equal(state.round.flipPriorityIdx, null, "nobody flipped the opening target — it was dealt");

  room.lastFlipAt = Date.now() - (FLIP_COOLDOWN_MS + 100);
  const flipperIdx = r.round.turnIndex;
  rooms.tapDeck(room.code, `s${flipperIdx}`);
  state = rooms.toPlayerState(room, "s0");
  assert.equal(state.round.flipPriorityIdx, flipperIdx);
});

test("tapCard: the player who just flipped this target may knock it immediately, bypassing the knock cooldown", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  const r = forceRoundActive(rooms, room);
  room.lastFlipAt = Date.now() - (FLIP_COOLDOWN_MS + 100);
  const flipperIdx = r.round.turnIndex;
  const after = rooms.tapDeck(room.code, `s${flipperIdx}`);
  // lastTargetAt is fresh (the flip just happened) — an ordinary player
  // would be turned away by the cooldown here. Use a non-matching card so
  // a successful pass-through surfaces the engine's own "doesn't match"
  // rejection, not a cooldown error — proving the cooldown check itself
  // was bypassed, not that this particular tap happened to be legal.
  const nonMatchingCard = after.round.hands[flipperIdx].find((c) => c.rank !== after.round.faceUpCard.rank);
  assert.ok(nonMatchingCard, "expected at least one non-matching card in the flipper's hand");
  assert.throws(
    () => rooms.tapCard(room.code, `s${flipperIdx}`, nonMatchingCard.id, null),
    (err) => !/moment to see/.test(err.message) && /doesn't match the target/.test(err.message)
  );
});

test("tapCard: a different player still has to wait out the cooldown on a card someone else just flipped", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  const r = forceRoundActive(rooms, room);
  room.lastFlipAt = Date.now() - (FLIP_COOLDOWN_MS + 100);
  const flipperIdx = r.round.turnIndex;
  const otherIdx = (flipperIdx + 1) % 3;
  rooms.tapDeck(room.code, `s${flipperIdx}`);
  assert.throws(() => rooms.tapCard(room.code, `s${otherIdx}`, "does-not-matter", null), /moment to see/);
});

test("tapCard: a knock's deck-refill also resets the flip cooldown, not just the knock cooldown", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  // Force the knocker's hand down to exactly 2 cards (the matching card
  // plus one other of a different rank, so it doesn't form a settled pair
  // and turn this into an outright win instead) so this specific knock
  // lands on the "1 card left" refill branch, which draws a real card
  // from the deck. Retried: the refill draw is random and can itself
  // happen to match the remaining card's rank, chaining into an outright
  // win instead (a legitimate, separately-tested behavior — see the
  // "priority chains" test in gameEngine.test.js) — re-roll until this
  // particular attempt lands cleanly on the refill this test cares about.
  let after;
  for (let attempt = 0; attempt < 50; attempt++) {
    const { matchInfo } = forceRoundActiveWithMatch(rooms, room);
    room.lastTargetAt = Date.now() - (KNOCK_COOLDOWN_MS + 100);
    const otherCard = room.round.hands[matchInfo.playerIdx].find(
      (c) => c.id !== matchInfo.card.id && c.rank !== matchInfo.card.rank
    );
    room.round.hands[matchInfo.playerIdx] = [matchInfo.card, otherCard];
    // A stale lastFlipAt, as if the last MANUAL flip was long ago — this is
    // exactly what let tapDeck bypass its own cooldown right after a
    // refill, before this was fixed.
    room.lastFlipAt = Date.now() - 60000;
    after = rooms.tapCard(room.code, `s${matchInfo.playerIdx}`, matchInfo.card.id, null);
    if (after.round.action.type === "knock-deck-refill") break;
  }
  assert.equal(after.round.action.type, "knock-deck-refill", "expected this specific knock to trigger the deck refill");
  assert.ok(room.lastFlipAt > Date.now() - 100, "lastFlipAt should have been reset by the refill's real deck draw");
  assert.throws(() => rooms.tapDeck(room.code, `s${after.round.turnIndex}`), /moment to look/);
});

test("createRoom: starts with an empty round history", () => {
  const { room } = seatRoom(["Ann", "Bo"]);
  assert.deepEqual(room.history, []);
});

test("_resolveTarget: a single-winner instant win appends a history entry", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  let r, guard = 0;
  do {
    // An intermediate attempt that lands on round-active (matching phase,
    // not yet resolved) leaves its ante uncollected-for — reset before
    // each redeal so a string of failed attempts doesn't pile ante on top
    // of ante and inflate the pot the eventual winning deal reports.
    room.potAmount = 0;
    r = rooms.startRound(room.code);
    guard++;
  } while (
    !(r.status === "round-over" && r.round.phase === "instant-win" && r.round.winnerIndices.length === 1) &&
    guard < 1000
  );
  assert.ok(guard < 1000, "expected a single-winner instant win within the retry budget");

  const entry = room.history[room.history.length - 1];
  const winnerName = room.players[r.round.winnerIndices[0]].name;
  assert.deepEqual(entry.winners, [winnerName]);
  assert.equal(entry.potAmount, room.packAmount * 3, "3 players anted in before this win");
  assert.equal(entry.packAmount, room.packAmount);
  assert.equal(typeof entry.method, "string");
  assert.notEqual(entry.method, "Matched their whole hand", "should use the instant-win category label, not the matching-phase one");
  assert.ok(entry.at <= Date.now() && entry.at > Date.now() - 5000);
});

test("_resolveTarget: an instant-win split pot lists every winner in one history entry", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo"]);
  // Real hands can no longer tie outright (same-sequence ties break by
  // suit), so force a split result to exercise the split-pot path.
  const hands = [
    [c("4", "hearts"), c("5", "clubs"), c("6", "spades")],
    [c("4", "spades"), c("5", "hearts"), c("6", "hearts")],
  ];
  const deck = [c("2", "spades")]; // dummy — just needs a non-J/6 top card
  rooms._collectAnte(room);
  withForcedSplit(() => rooms._resolveTarget(room, hands, deck));

  assert.equal(room.status, "round-over");
  const entry = room.history[room.history.length - 1];
  assert.deepEqual([...entry.winners].sort(), ["Ann", "Bo"]);
  assert.equal(entry.potAmount, room.packAmount * 2);
});

/** Plays the matching phase out (via the bot-style playMatchingTurn helper) until someone wins by matching their whole hand. */
function forceMatchedOutWin(rooms, room) {
  let steps = 0;
  while ((room.round.winnerIndex === null || room.round.winnerIndex === undefined) && steps < 500) {
    const actingPlayer = room.players[room.round.turnIndex];
    const after = engine.playMatchingTurn(room.round);
    rooms._applyTurnResult(room, actingPlayer, after);
    steps++;
  }
  return steps;
}

test("_applyTurnResult: a matched-out win appends a history entry with 'Matched their whole hand'", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  let r, guard = 0;
  do {
    r = rooms.startRound(room.code);
    guard++;
  } while (r.status !== "round-active" && guard < 500);
  assert.ok(guard < 500, "expected a matching-phase round within the retry budget");

  const steps = forceMatchedOutWin(rooms, room);
  assert.ok(steps < 500, "expected the matching phase to converge to a winner");
  assert.equal(room.status, "round-over");

  const entry = room.history[room.history.length - 1];
  assert.equal(entry.method, "Matched their whole hand");
  assert.deepEqual(entry.winners, [room.players[room.round.winnerIndex].name]);
});

test("history: caps at HISTORY_LIMIT entries, dropping the oldest first", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo"]);
  for (let i = 0; i < HISTORY_LIMIT + 5; i++) {
    rooms._addHistoryEntry(room, { winners: [`Winner${i}`], potAmount: 10, method: "Test" });
  }
  assert.equal(room.history.length, HISTORY_LIMIT);
  assert.equal(room.history[0].winners[0], "Winner5", "the oldest 5 entries should have been dropped");
  assert.equal(room.history[room.history.length - 1].winners[0], `Winner${HISTORY_LIMIT + 4}`);
});

test("toPlayerState: exposes the room's history", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo"]);
  rooms._addHistoryEntry(room, { winners: ["Ann"], potAmount: 10, method: "a Sequence" });
  const state = rooms.toPlayerState(room, "s0");
  assert.equal(state.history.length, 1);
  assert.deepEqual(state.history[0].winners, ["Ann"]);
  assert.equal(state.history[0].method, "a Sequence");
});

test("toPlayerState: exposes startingBalance so the client can compute each player's real net", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo"]);
  const state = rooms.toPlayerState(room, "s0");
  assert.equal(state.startingBalance, STARTING_BALANCE);
});

test("toPlayerState: exposes matchedCards so a matched-out winner's cards are still visible once their hand is empty", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  let r, guard = 0;
  do {
    r = rooms.startRound(room.code);
    guard++;
  } while (r.status !== "round-active" && guard < 500);
  assert.ok(guard < 500, "expected a matching-phase round within the retry budget");

  const steps = forceMatchedOutWin(rooms, room);
  assert.ok(steps < 500, "expected the matching phase to converge to a winner");

  const state = rooms.toPlayerState(room, "s1"); // Bo, a non-winner viewer
  const winnerIdx = room.dealerIndex; // the winner deals next
  assert.equal(state.round.hands[winnerIdx].length, 0, "the winner's hand is empty — everything was matched away");
  assert.ok(
    state.round.matchedCards[winnerIdx].length > 0,
    "but their matched cards are still tracked, visible to every player, not just the winner"
  );
});

test("skipStuckPlayer: rejected before the grace period has elapsed", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  const r = forceRoundActive(rooms, room);
  const turnIdx = r.round.turnIndex;
  const otherIdx = (turnIdx + 1) % 3;
  assert.throws(
    () => rooms.skipStuckPlayer(room.code, `s${otherIdx}`, turnIdx),
    /little more time/
  );
});

test("skipStuckPlayer: force-flips the deck on behalf of a stuck flip-turn player", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  const r = forceRoundActive(rooms, room);
  const turnIdx = r.round.turnIndex;
  const otherIdx = (turnIdx + 1) % 3;
  room.waitingSince = Date.now() - (STUCK_GRACE_MS + 100);
  const { room: after } = rooms.skipStuckPlayer(room.code, `s${otherIdx}`, turnIdx);
  assert.equal(after.status, "round-active", "a plain flip never ends the round outright");
  assert.notEqual(after.round.turnIndex, turnIdx, "the flip-turn moved on, same as a real flip would");
  const messages = after.log.map((entry) => entry.message);
  assert.ok(
    messages.some((m) => m.includes("was taking too long") && m.includes("flipped the deck for them")),
    "expects an explicit skip log entry"
  );
});

test("skipStuckPlayer: a stuck flip-turn player holding a match gets knocked for, not frozen", () => {
  // Found by the load test: flipping for someone who holds a matching card
  // throws "you must knock", so the table could never get past them — and
  // nobody can leave mid-round, so the whole room was stuck for good.
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  let r;
  do {
    r = rooms.startRound(room.code);
  } while (r.status !== "round-active" || !findMandatoryKnock(r.round.hands[r.round.turnIndex], r.round.faceUpCard.rank));
  const turnIdx = r.round.turnIndex;
  const otherIdx = (turnIdx + 1) % 3;
  const handBefore = r.round.hands[turnIdx].length;
  rooms.markDisconnected(`s${turnIdx}`);
  room.waitingSince = Date.now() - (STUCK_GRACE_MS + 100);
  const { room: after } = rooms.skipStuckPlayer(room.code, `s${otherIdx}`, turnIdx);
  assert.ok(after.round.hands[turnIdx].length < handBefore, "their matching card was knocked in on their behalf");
  assert.ok(after.log.some((e) => e.message.includes("was taking too long") && e.message.includes("knocked in")));
});

test("skipStuckPlayer: throws when the targeted player isn't actually blocking anything", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  const r = forceRoundActive(rooms, room);
  const turnIdx = r.round.turnIndex;
  // The third seat, neither the flip-turn player nor the (nonexistent, in
  // this state) placement player — genuinely not holding anything up.
  const bystanderIdx = (turnIdx + 2) % 3;
  const requesterIdx = (turnIdx + 1) % 3;
  room.waitingSince = Date.now() - (STUCK_GRACE_MS + 100);
  assert.throws(
    () => rooms.skipStuckPlayer(room.code, `s${requesterIdx}`, bystanderIdx),
    /isn't holding anything up/
  );
});

test("skipStuckPlayer: force-places a target on behalf of a stuck pending-placement player", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  const { matchInfo } = forceRoundActiveWithMatch(rooms, room);
  room.lastTargetAt = Date.now() - (KNOCK_COOLDOWN_MS + 100);
  const after = rooms.tapCard(room.code, `s${matchInfo.playerIdx}`, matchInfo.card.id, null);
  if (after.round.pendingPlacement === null || after.round.pendingPlacement === undefined) {
    return; // this particular knock didn't leave a placement pending — nothing to check here
  }
  const stuckIdx = after.round.pendingPlacement;
  const requesterIdx = (stuckIdx + 1) % 3;
  room.waitingSince = Date.now() - (STUCK_GRACE_MS + 100);
  const { room: result } = rooms.skipStuckPlayer(room.code, `s${requesterIdx}`, stuckIdx);
  assert.ok(
    result.round.pendingPlacement === null || result.round.pendingPlacement === undefined,
    "the placement resolved — a target card was auto-placed on their behalf"
  );
  const messages = result.log.map((entry) => entry.message);
  assert.ok(messages.some((m) => m.includes("was taking too long") && m.includes("placed a target card for them")));
});

test("skipStuckPlayer: works even when the stuck player is disconnected mid-round", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  const r = forceRoundActive(rooms, room);
  const turnIdx = r.round.turnIndex;
  const otherIdx = (turnIdx + 1) % 3;
  room.players[turnIdx].connected = false;
  room.waitingSince = Date.now() - (STUCK_GRACE_MS + 100);
  assert.doesNotThrow(() => rooms.skipStuckPlayer(room.code, `s${otherIdx}`, turnIdx));
});

test("skipStuckPlayer: force-recasts on behalf of a stuck player during awaiting-recast", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  forceAwaitingRecast(rooms, room);
  room.waitingSince = Date.now() - (STUCK_GRACE_MS + 100);
  const { room: after } = rooms.skipStuckPlayer(room.code, "s0", 1); // Bo is stuck
  assert.equal(after.status, "awaiting-recast", "still waiting on Cy");
  assert.ok(room.recastReady.has("s1"), "Bo's recast was confirmed on their behalf");
});

test("skipStuckPlayer: a disconnected player during awaiting-recast is never reported as the blocker", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  forceAwaitingRecast(rooms, room);
  room.players[1].connected = false; // Bo — already excluded from "still waiting" by design
  room.waitingSince = Date.now() - (STUCK_GRACE_MS + 100);
  assert.throws(() => rooms.skipStuckPlayer(room.code, "s0", 1), /isn't holding anything up/);
});

test("skipStuckPlayer: deals the next hand on the winner's behalf during round-over", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  forceRoundOver(rooms, room);
  const winnerIdx = rooms._lastWinnerIndices(room)[0];
  const requesterIdx = room.players.findIndex((p, i) => i !== winnerIdx);
  const contributedBefore = room.players.map((p) => p.totalContributed);
  room.waitingSince = Date.now() - (STUCK_GRACE_MS + 100);

  const { room: after } = rooms.skipStuckPlayer(room.code, room.players[requesterIdx].id, winnerIdx);
  after.players.forEach((p, i) => {
    if (p.connected) assert.equal(p.totalContributed, contributedBefore[i] + room.packAmount);
  });
  const messages = after.log.map((entry) => entry.message);
  assert.ok(messages.some((m) => m.includes("was taking too long to deal") && m.includes("dealt the next hand")));
});

test("skipStuckPlayer: rejects a round-over target who isn't the winner", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  forceRoundOver(rooms, room);
  const winnerIdx = rooms._lastWinnerIndices(room)[0];
  const nonWinnerIdx = room.players.findIndex((p, i) => i !== winnerIdx);
  const requesterIdx = room.players.findIndex((p, i) => i !== winnerIdx && i !== nonWinnerIdx);
  room.waitingSince = Date.now() - (STUCK_GRACE_MS + 100);
  assert.throws(
    () => rooms.skipStuckPlayer(room.code, room.players[requesterIdx].id, nonWinnerIdx),
    /isn't holding anything up/
  );
});

test("skipStuckPlayer: a disconnected winner can still be dealt for during round-over", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  forceRoundOver(rooms, room);
  const winnerIdx = rooms._lastWinnerIndices(room)[0];
  const requesterIdx = room.players.findIndex((p, i) => i !== winnerIdx);
  room.players[winnerIdx].connected = false;
  room.waitingSince = Date.now() - (STUCK_GRACE_MS + 100);
  assert.doesNotThrow(() => rooms.skipStuckPlayer(room.code, room.players[requesterIdx].id, winnerIdx));
});

test("skipStuckPlayer: rejects skipping yourself", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  forceRoundOver(rooms, room);
  room.waitingSince = Date.now() - (STUCK_GRACE_MS + 100);
  assert.throws(() => rooms.skipStuckPlayer(room.code, "s0", 0), /can't skip yourself/);
});

test("skipStuckPlayer: rejects an unseated requester", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  forceRoundOver(rooms, room);
  room.waitingSince = Date.now() - (STUCK_GRACE_MS + 100);
  assert.throws(() => rooms.skipStuckPlayer(room.code, "ghost", 1), /not seated/);
});

test("skipStuckPlayer: rejects an out-of-range target index", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  forceRoundOver(rooms, room);
  room.waitingSince = Date.now() - (STUCK_GRACE_MS + 100);
  assert.throws(() => rooms.skipStuckPlayer(room.code, "s0", 99), /isn't seated/);
});

test("toPlayerState: exposes skipAvailableAt derived from waitingSince", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  forceRoundActive(rooms, room);
  const state = rooms.toPlayerState(room, "s0");
  assert.equal(state.round.skipAvailableAt, room.waitingSince + STUCK_GRACE_MS);
});

test("rejoinRoom: rejects a correct name with no seat token (seat-takeover protection)", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo"]);
  assert.throws(
    () => rooms.rejoinRoom({ code: room.code, socketId: "attacker", playerName: "Ann" }),
    /No matching seat/
  );
  assert.equal(room.players[0].id, "s0", "seat still belongs to the real player");
});

test("rejoinRoom: rejects a correct name with someone else's token", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo"]);
  assert.throws(
    () => rooms.rejoinRoom({ code: room.code, socketId: "s1-new", playerName: "Ann", seatToken: room.players[1].seatToken }),
    /No matching seat/
  );
});

test("seat tokens are unique per seat and never included in room-state broadcasts", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  const tokens = room.players.map((p) => p.seatToken);
  assert.equal(new Set(tokens).size, 3);
  assert.ok(tokens.every((t) => typeof t === "string" && t.length >= 20));
  const json = JSON.stringify(rooms.toPlayerState(room, "s0"));
  for (const t of tokens) assert.ok(!json.includes(t), "token leaked into room-state");
});

// ------------------------------------------------------------ settle-up

test("settlement: an instant win lists each non-winner owing their ante to the winner(s)", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  const r = forceRoundOver(rooms, room);
  const winners = r.round.winnerIndices.map((i) => r.players[i].name);
  const losers = r.players.map((p) => p.name).filter((n) => !winners.includes(n));
  assert.equal(r.settlement.length, losers.length * winners.length);
  for (const e of r.settlement) {
    assert.ok(losers.includes(e.from));
    assert.ok(winners.includes(e.to));
    assert.equal(e.amount, Math.round((5 / winners.length) * 100) / 100);
    assert.equal(e.paid, false);
    assert.equal(e.received, false);
  }
});

test("settlement: a dealer's-card win is listed, and survives the recast until a fresh hand deals", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  const r = forceAwaitingRecast(rooms, room);
  const dealer = r.players[r.dealerIndex].name;
  assert.equal(r.settlement.length, 2);
  for (const e of r.settlement) {
    assert.equal(e.to, dealer);
    assert.equal(e.amount, 5);
  }
  // Fresh deal from scratch wipes it.
  room.status = "lobby";
  const fresh = rooms.startRound(room.code);
  if (fresh.status === "round-active") assert.equal(fresh.settlement.length, 0);
});

test("settlement: only the payer can mark paid, only the payee can confirm received", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo"]);
  const r = forceRoundOver(rooms, room);
  const entry = r.settlement[0];
  const idOf = (name) => r.players.find((p) => p.name === name).id;

  assert.throws(() => rooms.markSettlement(room.code, idOf(entry.to), 0, "paid"), /Only that player can mark/);
  assert.throws(() => rooms.markSettlement(room.code, idOf(entry.from), 0, "received"), /Only the winner can confirm/);

  rooms.markSettlement(room.code, idOf(entry.from), 0, "paid");
  assert.equal(r.settlement[0].paid, true);
  rooms.markSettlement(room.code, idOf(entry.to), 0, "received");
  assert.equal(r.settlement[0].received, true);
  assert.throws(() => rooms.markSettlement(room.code, idOf(entry.from), 0, "paid"), /already confirmed/);
  assert.throws(() => rooms.markSettlement(room.code, idOf(entry.from), 7, "paid"), /isn't on the checklist/);
});

test("settlement: never blocks anteing up — the next hand deals with nobody squared up", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo"]);
  forceRoundOver(rooms, room);
  rooms.readyForNextRound(room.code, "s0");
  const { room: after } = rooms.readyForNextRound(room.code, "s1");
  assert.notEqual(after.status, "lobby");
  // A new hand dealt — the old checklist is gone (a new one may exist only if this deal itself resolved instantly).
  assert.ok(after.settlement.every((e) => e.paid === false && e.received === false));
});

test("createRoom/joinRoom: the payment handle passed in at seating is stored and shown via toPlayerState", () => {
  const rooms = new RoomManager();
  const room = rooms.createRoom({ hostSocketId: "s0", hostName: "Ann", packAmount: 5, paymentHandle: "ann-pp" });
  rooms.joinRoom({ code: room.code, socketId: "s1", playerName: "Bo", paymentHandle: "bo-pp" });
  const state = rooms.toPlayerState(room, "s0");
  assert.equal(state.players[0].paymentHandle, "ann-pp");
  assert.equal(state.players[1].paymentHandle, "bo-pp");
});

test("setPaymentHandle: shown to the table via toPlayerState", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo"]);
  rooms.setPaymentHandle(room.code, "s0", "ann.lc");
  const state = rooms.toPlayerState(room, "s1");
  assert.equal(state.players[0].paymentHandle, "ann.lc");
  assert.equal(state.players[1].paymentHandle, "Bo-pp", "Bo's own handle (set at seating) is untouched");
  assert.ok(Array.isArray(state.settlement));
});

test("takeNewSettlementNotices: one notice per loser with the winner's handle, never repeated", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  for (const [i, h] of ["ann-pp", "bo-pp", "cy-pp"].entries()) rooms.setPaymentHandle(room.code, `s${i}`, h);
  const r = forceRoundOver(rooms, room);
  const winners = r.round.winnerIndices.map((i) => r.players[i].name);
  const notices = rooms.takeNewSettlementNotices(room);
  assert.equal(notices.length, 3 - winners.length);
  for (const n of notices) {
    assert.ok(!winners.includes(r.players[n.playerIdx].name), "winners aren't notified");
    assert.equal(n.debts.length, winners.length, "split pot → one notice listing every winner");
    for (const d of n.debts) assert.equal(d.handle, r.players.find((p) => p.name === d.to).paymentHandle);
  }
  assert.deepEqual(rooms.takeNewSettlementNotices(room), [], "already notified");
});

test("takeNewSettlementNotices: a dealer's-card win notifies at the pause; the reset clears the mark", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo"]);
  const r = forceAwaitingRecast(rooms, room);
  // Every seated player has a handle now (see seatRoom) — clear the
  // dealer's to specifically exercise the "hasn't added one yet" wording.
  rooms.setPaymentHandle(room.code, room.players[r.dealerIndex].id, "");
  const notices = rooms.takeNewSettlementNotices(room);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].debts[0].handle, "", "winner hasn't added a handle");
  assert.equal(room.settlementNotified, room.settlement.length);
  rooms._resetSettlement(room);
  assert.equal(room.settlementNotified, 0);
});

test("pendingNoticesForPayee: re-notifies only unpaid debtors of that winner, only between hands", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  const r = forceAwaitingRecast(rooms, room);
  const dealer = r.players[r.dealerIndex];
  rooms.setPaymentHandle(room.code, dealer.id, "dealer-pp");
  let pending = rooms.pendingNoticesForPayee(room, dealer.name);
  assert.equal(pending.length, 2);
  assert.ok(pending.every((n) => n.debts[0].handle === "dealer-pp"));

  const first = r.settlement[0];
  rooms.markSettlement(room.code, dealer.id, 0, "received");
  pending = rooms.pendingNoticesForPayee(room, dealer.name);
  assert.equal(pending.length, 1);
  assert.notEqual(r.players[pending[0].playerIdx].name, first.from);

  room.status = "round-active";
  assert.deepEqual(rooms.pendingNoticesForPayee(room, dealer.name), []);
});

// ---------------------------------------------------------------- load-test follow-ups

function fakeIo() {
  const sent = [];
  return {
    sent,
    to(id) {
      return { emit: (event, payload) => sent.push({ id, event, payload }) };
    },
  };
}

test("broadcastState: mid-hand updates leave out log and history (bandwidth), keeping only the newest log line", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  rooms._addHistoryEntry(room, { winners: ["Ann"], potAmount: 15, method: "a Sequence" });
  forceRoundActive(rooms, room);
  const io = fakeIo();
  rooms.broadcastState(room, io);
  assert.equal(io.sent.length, 3);
  for (const { payload } of io.sent) {
    assert.equal(payload.status, "round-active");
    assert.equal(payload.history, undefined);
    assert.equal(payload.log, undefined);
    assert.equal(payload.logTail.length, 1);
    assert.deepEqual(payload.logTail[0], room.log[room.log.length - 1]);
  }
});

test("broadcastState: lobby and round-over updates still carry the full log and history", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo"]);
  rooms._addHistoryEntry(room, { winners: ["Ann"], potAmount: 10, method: "a Sequence" });
  rooms.addLog(room, "hello");
  const io = fakeIo();
  rooms.broadcastState(room, io); // lobby
  room.status = "round-over";
  rooms.broadcastState(room, io);
  for (const { payload } of io.sent) {
    assert.equal(payload.history.length, 1);
    assert.ok(payload.log.length >= 1);
    assert.equal(payload.logTail, undefined);
  }
});

test("broadcastState: skips disconnected players", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  rooms.markDisconnected("s1");
  const io = fakeIo();
  rooms.broadcastState(room, io);
  assert.deepEqual(io.sent.map((m) => m.id).sort(), ["s0", "s2"]);
});

test("toPlayerState: still returns the full state when called directly", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  forceRoundActive(rooms, room);
  const state = rooms.toPlayerState(room, "s0");
  assert.ok(Array.isArray(state.log));
  assert.ok(Array.isArray(state.history));
});

test("autoSkipDisconnected: plays a disconnected flip-turn player's move once the wait is over", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  forceRoundActive(rooms, room);
  const turnIdx = room.round.turnIndex;
  rooms.markDisconnected(`s${turnIdx}`);
  const droppedAt = room.players[turnIdx].disconnectedAt;

  assert.deepEqual(rooms.autoSkipDisconnected(droppedAt + AUTO_SKIP_DISCONNECTED_MS - 1), [], "not before the wait is over");
  assert.equal(room.round.turnIndex, turnIdx);

  const changed = rooms.autoSkipDisconnected(droppedAt + AUTO_SKIP_DISCONNECTED_MS + 1);
  assert.deepEqual(changed, [room]);
  assert.ok(room.log.some((e) => e.message.includes("is disconnected, so the game")));
  assert.ok(room.round.turnIndex !== turnIdx || room.status !== "round-active", "the table moved on");
});

test("autoSkipDisconnected: also covers a disconnected player holding a forced knock", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  let r;
  do {
    r = rooms.startRound(room.code);
  } while (r.status !== "round-active" || !findMandatoryKnock(r.round.hands[r.round.turnIndex], r.round.faceUpCard.rank));
  const turnIdx = room.round.turnIndex;
  const before = room.round.hands[turnIdx].length;
  rooms.markDisconnected(`s${turnIdx}`);
  rooms.autoSkipDisconnected(Date.now() + AUTO_SKIP_DISCONNECTED_MS + 1);
  assert.ok(room.round.hands[turnIdx].length < before || room.status === "round-over");
});

test("autoSkipDisconnected: never acts for a connected player, or after they reconnect", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  forceRoundActive(rooms, room);
  const turnIdx = room.round.turnIndex;
  const later = Date.now() + 10 * AUTO_SKIP_DISCONNECTED_MS;
  assert.deepEqual(rooms.autoSkipDisconnected(later), [], "connected player: left alone, however long they think");

  rooms.markDisconnected(`s${turnIdx}`);
  const token = room.players[turnIdx].seatToken;
  rooms.rejoinRoom({ code: room.code, socketId: "s-new", playerName: room.players[turnIdx].name, seatToken: token });
  assert.deepEqual(rooms.autoSkipDisconnected(later), [], "reconnected in time: their turn is theirs");
});

test("autoSkipDisconnected: plays a disconnected player's pending target placement", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo", "Cy"]);
  forceRoundActive(rooms, room);
  // Put seat 1 on the hook to place a target, then drop them.
  room.round = { ...room.round, pendingPlacement: 1, faceUpCard: null };
  rooms.markDisconnected("s1");
  rooms.autoSkipDisconnected(Date.now() + AUTO_SKIP_DISCONNECTED_MS + 1);
  assert.equal(room.round.pendingPlacement ?? null, null, "the placement was made for them");
  assert.ok(room.round.faceUpCard, "a new target is on the table");
});

test("findRoomBySocket: uses the room hint, and still falls back to a full search", () => {
  const { rooms, room } = seatRoom(["Ann", "Bo"]);
  const other = rooms.createRoom({ hostSocketId: "x0", hostName: "Zed", packAmount: 5, paymentHandle: "z" });
  assert.equal(rooms.findRoomBySocket("s1", room.code), room);
  assert.equal(rooms.findRoomBySocket("x0", room.code), other, "wrong hint falls back");
  assert.equal(rooms.findRoomBySocket("s1"), room);
  assert.equal(rooms.findRoomBySocket("nobody", room.code), null);
});
