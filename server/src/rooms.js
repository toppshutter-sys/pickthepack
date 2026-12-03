"use strict";

/**
 * In-memory room/game-session manager (v4 — instant-win check + matching-phase fallback).
 *
 * Wraps gameEngine.js (which knows nothing about sockets, players, or the
 * pot) with room lifecycle, ante collection, turn validation, and payout.
 *
 * Money note: `potAmount` / `totalContributed` / `totalWon` are just
 * numbers the app displays — no real payment ever moves. Players settle
 * up outside the app.
 */

const crypto = require("crypto");
const engine = require("./gameEngine");

/**
 * A per-seat secret, handed only to the player who took the seat (in the
 * create-room / join-room ack) and never broadcast — toPlayerState builds
 * its player payload from an explicit allowlist that excludes it. Required
 * to reclaim a seat after a reconnect, so knowing someone's name and the
 * room code (both visible to everyone at the table) isn't enough to take
 * over their seat and see their cards.
 */
function makeSeatToken() {
  return crypto.randomBytes(18).toString("base64url");
}

function tokensMatch(expected, given) {
  if (typeof expected !== "string" || typeof given !== "string") return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(given);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Minimum time between deck flips, enforced globally per room (not just per
// player) — so cards can't be rapid-fired through, and everyone gets a
// moment to actually see one before the next is allowed.
const FLIP_COOLDOWN_MS = 1000;

// Minimum time after a target card first appears (from a flip, a knock's
// deck-refill, or a placed target) before ANY knock on it is accepted —
// enforced globally per room, not per player, so the fastest tapper can't
// claim a card before everyone else has even had a chance to see it. Once
// this passes, matching goes back to being a genuine free-for-all — first
// valid tap wins, same as before.
const KNOCK_COOLDOWN_MS = 3000;

// How many past rounds room.history keeps (oldest dropped first) — a long
// game night shouldn't grow this unbounded. Session-lifetime only, same as
// the per-player net totals it sits alongside: it lives on the room object
// and disappears whenever the room itself does (see leaveRoom).
const HISTORY_LIMIT = 30;

// Every player's net starts here (not 0) — a running bankroll, not just a
// win/loss tally, so it has somewhere to actually go down FROM. See
// _netFor and bootIneligiblePlayers below for how this keeps it from ever
// going negative.
const STARTING_BALANCE = 50;

// How long the room has to go completely quiet — nobody flipping, knocking,
// placing, recasting, or anteing up — before any OTHER player is allowed to
// skip whoever's currently blocking progress (see skipStuckPlayer). Long
// enough that someone genuinely thinking isn't instantly skippable, short
// enough that a genuinely AFK player doesn't stall the room indefinitely.
const STUCK_GRACE_MS = 30000;

// How long a DISCONNECTED player's turn (a flip or a target placement) is
// held before the server makes their forced move for them — see
// autoSkipDisconnected. Shorter than STUCK_GRACE_MS because a player who's
// dropped off entirely can't be "just thinking", but long enough to ride
// out a quick reconnect (the app rejoins its seat automatically).
const AUTO_SKIP_DISCONNECTED_MS = 10000;

function makeRoomCode() {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O/1/I ambiguity
  let code = "";
  for (let i = 0; i < 5; i++) {
    code += alphabet[crypto.randomInt(alphabet.length)];
  }
  return code;
}

const CATEGORY_LABEL = {
  royal: "Royal Sequence (K-Q-J)",
  ace23: "Ace-2-3 Sequence",
  sequential: "a Sequence",
  flush: "Same-Suit (Flush)",
};

class RoomManager {
  constructor() {
    /** @type {Map<string, Room>} */
    this.rooms = new Map();
  }

  createRoom({ hostSocketId, hostName, packAmount, paymentHandle }) {
    let code;
    do {
      code = makeRoomCode();
    } while (this.rooms.has(code));

    const room = {
      code,
      packAmount, // 5 or 10
      players: [
        { id: hostSocketId, name: hostName, seatToken: makeSeatToken(), connected: true, totalContributed: 0, totalWon: 0, potShare: 0, paymentHandle },
      ],
      potAmount: 0,
      dealerIndex: 0,
      status: "lobby", // lobby | round-active | round-over
      round: null, // engine state (phase: 'instant-win' | 'matching')
      log: [],
      history: [], // { winners: string[], potAmount, packAmount, method, at } — one entry per resolved round, newest pushed last; see HISTORY_LIMIT
      lastKnock: null, // { playerIdx, card } — the most recent knock this round, for the client's knock indicator
      // Who owes whom from the hand currently being settled — see
      // _recordSettlement. A display-only checklist: nothing here ever
      // gates the game (anteing up still works whether or not anyone has
      // paid), and no money moves through the app.
      settlement: [],
      lastFlipAt: 0, // timestamp of the most recent successful deck flip — see FLIP_COOLDOWN_MS
      lastTargetAt: 0, // timestamp the current target card first appeared — see KNOCK_COOLDOWN_MS
      // Set only when the CURRENT target card came from a manual flip (tap
      // the deck) — the flipper's own player index, null otherwise (the
      // opening deal, a knock's own refill, or a placed target all leave
      // this null). Lets that one player knock it immediately, ahead of
      // the usual KNOCK_COOLDOWN_MS everyone else still has to wait out —
      // see tapCard. Cleared the moment the target changes again, so it
      // never lingers onto a card the flipper didn't actually reveal.
      flipPriorityIdx: null,
      // The last "whose turn" key a push notification was sent for (see
      // checkTurnNotification) — null whenever there's no active round.
      // Prevents re-notifying the same player for the same turn across
      // the several broadcasts one action can trigger, without needing to
      // thread an explicit "did the turn just change" flag through every
      // caller.
      lastTurnKey: null,
      // How many room.settlement entries have already been push-notified
      // to the players who owe them — see takeNewSettlementNotices.
      settlementNotified: 0,
      // When the room last saw any real forward progress (a flip, a knock,
      // a placement, a recast, an ante-up, or a fresh deal) — see
      // skipStuckPlayer and STUCK_GRACE_MS.
      waitingSince: Date.now(),
    };
    this.rooms.set(code, room);
    return room;
  }

  // Joining is allowed from the lobby AND between hands (round-over) — a
  // new player added there just slots into the array everyone else's
  // indices already point into (dealerIndex, etc. are all unaffected,
  // and the next deal simply sizes hands to the new player count). Mid-hand
  // (round-active / awaiting-recast) is blocked for the same load-bearing-
  // indices reason leaveRoom blocks leaving then — every hand, the pot,
  // and turn order are indexed by seat position, and a new player has no
  // hand yet to slot into an already-dealt round.
  joinRoom({ code, socketId, playerName, paymentHandle }) {
    const room = this.rooms.get(code);
    if (!room) throw new Error("Room not found");
    if (room.status === "round-active" || room.status === "awaiting-recast") {
      throw new Error("Round already in progress — wait for it to finish");
    }
    if (room.players.length >= 6) throw new Error("Room is full (max 6 players)");
    if (room.players.some((p) => p.id === socketId)) throw new Error("Already in this room");
    if (room.players.some((p) => p.name.toLowerCase() === playerName.toLowerCase())) {
      throw new Error(`"${playerName}" is already in this room — enter a different name`);
    }
    room.players.push({ id: socketId, name: playerName, seatToken: makeSeatToken(), connected: true, totalContributed: 0, totalWon: 0, potShare: 0, paymentHandle });
    return room;
  }

  /**
   * Removes a player from a room. Not allowed mid-round — cards, pot math,
   * and turn order are all indexed by player position, so someone vanishing
   * mid-hand would desync everyone else's view. Between hands (round-over)
   * the previous hand's cards are just a recap with nothing left to protect,
   * so a leave there resets the room to a fresh lobby rather than leaving
   * stale, now-mis-indexed hands on screen.
   *
   * Returns the updated room, or null if the last player leaving deleted
   * it. The table stays open in the lobby for as long as ANYONE remains
   * seated — even down to a single player, and regardless of whether that
   * player is the host. The host is just whoever happened to create the
   * table; they have no special claim to keep it open that any other
   * remaining player doesn't equally have.
   */
  leaveRoom(code, socketId) {
    const room = this.rooms.get(code);
    if (!room) throw new Error("Room not found");
    if (room.status === "round-active" || room.status === "awaiting-recast") {
      throw new Error("Can't leave mid-round — finish this hand first");
    }
    const idx = room.players.findIndex((p) => p.id === socketId);
    if (idx === -1) throw new Error("You're not seated in this room");

    const leavingName = room.players[idx].name;
    room.players.splice(idx, 1);

    if (room.players.length === 0) {
      this.rooms.delete(code);
      return null;
    }

    if (idx < room.dealerIndex) room.dealerIndex -= 1;
    else if (room.dealerIndex >= room.players.length) room.dealerIndex = 0;

    if (room.status === "round-over") {
      room.status = "lobby";
      room.round = null;
    }

    this.addLog(room, `${leavingName} left the room.`);

    // A round can't continue with fewer than 2 players — drop back to the
    // lobby to wait for more, same as before anyone else had joined.
    if (room.players.length === 1) {
      room.status = "lobby";
      room.round = null;
      this.addLog(room, `${room.players[0].name} is the only one left — waiting for more players.`);
    }

    return room;
  }

  /** A player's running bankroll — starts at STARTING_BALANCE, not 0. */
  _netFor(player) {
    return STARTING_BALANCE + player.totalWon - player.totalContributed;
  }

  /**
   * Removes any connected player whose net can no longer cover this
   * table's ante — called right before a NEW round deals (never mid
   * dealer's-card recast cycle, where hands are already dealt and indices
   * are load-bearing against them, same reason leaveRoom blocks a
   * voluntary leave there too). This is what keeps a net from ever going
   * negative: nobody is ever charged an ante they can't afford in the
   * first place, and it's also how "reaches 0 and loses" eventually leads
   * to removal — the very next time a round tries to start, 0 is always
   * less than any positive pack amount.
   *
   * Mutates the room directly (splicing players out exactly like
   * leaveRoom does) and returns the array of { socketId, name } removed
   * this pass (empty if nobody needed to go) — the caller notifies each
   * one directly, since a booted player is gone from room.players by the
   * time anything else broadcasts to the room.
   */
  bootIneligiblePlayers(code) {
    const room = this.rooms.get(code);
    if (!room) return [];
    const booted = [];
    for (const p of [...room.players]) {
      if (!p.connected || this._netFor(p) >= room.packAmount) continue;
      const idx = room.players.findIndex((x) => x.id === p.id);
      if (idx === -1) continue;
      room.players.splice(idx, 1);
      if (idx < room.dealerIndex) room.dealerIndex -= 1;
      else if (room.dealerIndex >= room.players.length) room.dealerIndex = 0;
      this.addLog(room, `${p.name} couldn't cover the $${room.packAmount} ante and was removed from the room.`);
      booted.push({ socketId: p.id, name: p.name });
    }
    if (booted.length === 0) return booted;
    if (room.players.length === 0) {
      this.rooms.delete(code);
    } else if (room.players.length === 1) {
      room.status = "lobby";
      room.round = null;
      this.addLog(room, `${room.players[0].name} is the only one left — waiting for more players.`);
    }
    return booted;
  }

  /**
   * Stores (or replaces) one player's push subscription — the browser-
   * issued object web-push needs to reach their device, obtained via
   * PushManager.subscribe() client-side. Kept on the player object itself
   * so it naturally disappears whenever they do (leaveRoom, booted, the
   * room resetting) without any separate cleanup path.
   */
  registerPushSubscription(code, socketId, subscription) {
    const room = this.rooms.get(code);
    if (!room) throw new Error("Room not found");
    const player = room.players.find((p) => p.id === socketId);
    if (!player) throw new Error("You're not seated in this room");
    player.pushSubscription = subscription;
    return room;
  }

  /** The opt-out half of registerPushSubscription — called when a player turns the toggle back off. */
  unregisterPushSubscription(code, socketId) {
    const room = this.rooms.get(code);
    if (!room) throw new Error("Room not found");
    const player = room.players.find((p) => p.id === socketId);
    if (!player) throw new Error("You're not seated in this room");
    player.pushSubscription = null;
    return room;
  }

  /**
   * Whose turn it currently is to act, as a short string key — the flip-
   * turn holder, or whoever's on the hook to place a new target after a
   * knock left them with 2+ cards. Null whenever there's no live round to
   * have a "turn" in at all (mirrors the client's own TurnBanner key in
   * GameScreen.js).
   */
  _turnKeyFor(room) {
    if (!room.round || room.status !== "round-active") return null;
    const { pendingPlacement, turnIndex } = room.round;
    if (pendingPlacement !== null && pendingPlacement !== undefined) return `place-${pendingPlacement}`;
    return `flip-${turnIndex}`;
  }

  /**
   * Called after any action that could change whose turn it is (a knock, a
   * flip, a placement, or a fresh deal). Compares the current turn key
   * against the last one this room was checked against — if it's
   * genuinely different, updates the stored key and returns the index of
   * the player who should be push-notified; otherwise returns null. Safe
   * to call after every single action, including ones that didn't change
   * the turn at all, without ever double-notifying the same player for
   * the same turn.
   */
  checkTurnNotification(room) {
    const key = this._turnKeyFor(room);
    if (key === room.lastTurnKey) return null;
    room.lastTurnKey = key;
    if (!key) return null;
    const idx = key.startsWith("place-") ? Number(key.slice(6)) : Number(key.slice(5));
    return Number.isInteger(idx) ? idx : null;
  }

  /**
   * Reclaims an existing seat after the socket reconnects with a new id.
   * Socket.IO doesn't preserve the old socket id across a disconnect/
   * reconnect cycle (a brief wifi drop, a tab/app getting backgrounded and
   * resumed, etc.) — without this, the reconnected client is a "zombie":
   * still technically connected to the server, but never re-associated
   * with the room, so it silently stops receiving that room's broadcasts
   * and appears frozen (greyed out, stuck) on whatever screen it was last
   * showing, even as everyone else's game moves on normally. Matched by
   * name (case-insensitive) since there's no persistent session/account
   * system — safe because joinRoom enforces unique names per room for the
   * room's entire lifetime, connected or not.
   */
  rejoinRoom({ code, socketId, playerName, seatToken }) {
    const room = this.rooms.get(code);
    if (!room) throw new Error("Room not found");
    const player = room.players.find((p) => p.name.toLowerCase() === String(playerName || "").toLowerCase());
    // Same message whether the name or the token was wrong, so a failed
    // attempt doesn't confirm which names are seated here.
    if (!player || !tokensMatch(player.seatToken, seatToken)) throw new Error("No matching seat found in this room");
    player.id = socketId;
    player.connected = true;
    player.disconnectedAt = null;
    return room;
  }

  /** The secret seat token for the player on this socket — returned only to that player. */
  seatTokenFor(room, socketId) {
    const player = room.players.find((p) => p.id === socketId);
    return player ? player.seatToken : null;
  }

  /**
   * Deletes rooms where every player has been disconnected for at least
   * `maxAgeMs` — nobody can come back to them in any meaningful way, and
   * without this they'd sit in memory until the server restarts. Returns
   * how many were removed.
   */
  sweepAbandoned(maxAgeMs, now = Date.now()) {
    let removed = 0;
    for (const [code, room] of this.rooms) {
      const allGone = room.players.every((p) => !p.connected && p.disconnectedAt && now - p.disconnectedAt >= maxAgeMs);
      if (allGone) {
        this.rooms.delete(code);
        removed += 1;
      }
    }
    return removed;
  }

  findRoomBySocket(socketId, hintCode) {
    // index.js remembers which room each socket sat down in, so the usual
    // case is one lookup instead of a scan over every room on the server
    // (which adds up when thousands of sockets drop at once after a blip).
    if (hintCode) {
      const hinted = this.rooms.get(hintCode);
      if (hinted && hinted.players.some((p) => p.id === socketId)) return hinted;
    }
    for (const room of this.rooms.values()) {
      if (room.players.some((p) => p.id === socketId)) return room;
    }
    return null;
  }

  markDisconnected(socketId, hintCode) {
    const room = this.findRoomBySocket(socketId, hintCode);
    if (!room) return { room: null, booted: [] };
    const player = room.players.find((p) => p.id === socketId);
    if (player) {
      player.connected = false;
      player.disconnectedAt = Date.now();
    }
    // Recasting still auto-resolves once everyone still connected has
    // done it — that's a mid-hand, everyone-opts-in step, unrelated to who
    // deals the NEXT hand (see dealNextHand: only the winner decides that,
    // and disconnecting doesn't hand that decision to anyone else).
    this._maybeResolveRecast(room);
    return { room, booted: [] };
  }

  addLog(room, message) {
    room.log.push({ message, at: Date.now() });
    if (room.log.length > 100) room.log.shift();
  }

  /**
   * Records one resolved round in the table's running history — called
   * from both places a round can actually end with a winner (the
   * instant-win path in _resolveTarget, and the matched-out path in
   * _applyTurnResult). `winners` is always an array (length 1 except for
   * a split-pot instant-win tie) so both callers share one shape.
   */
  _addHistoryEntry(room, { winners, potAmount, method }) {
    room.history.push({ winners, potAmount, packAmount: room.packAmount, method, at: Date.now() });
    if (room.history.length > HISTORY_LIMIT) room.history.shift();
  }

  /**
   * Deals a fresh hand (once per round-cycle) and resolves the opening
   * state: a dealer's-card win pauses for a recast (see recastBet below)
   * rather than ending the round; otherwise an instant win pays out
   * immediately, or the Matching Phase begins with those same hands.
   */
  startRound(code, socketId) {
    const room = this.rooms.get(code);
    if (!room) throw new Error("Room not found");
    if (room.players.length < 2) throw new Error("Need at least 2 players");
    // Once a round has been played, dealerIndex IS the winner of it (see
    // below) — only they may deal the next one. The very first round, from
    // the lobby, has no winner yet, so anyone may start it.
    if (room.status === "round-over" && socketId !== undefined) {
      const winner = room.players[room.dealerIndex];
      if (winner.id !== socketId) {
        throw new Error(`Only ${winner.name}, who won the last round, can deal the next one`);
      }
    }

    room.lastKnock = null;
    room.flipPriorityIdx = null;
    this._resetSettlement(room);
    const { hands, deck } = engine.dealHands(room.players.length);
    this._collectAnte(room);
    this._resolveTarget(room, hands, deck);
    return room;
  }

  /**
   * A player signals they're in for the next round, once the current one
   * is over — purely informational. It never deals: only the winner of
   * the last hand decides when that happens (see dealNextHand), once the
   * table's squared up or whenever they're ready. Staying off this list
   * doesn't stop the winner from dealing anyway — everyone still seated
   * antes in regardless (see _dealNextHand) — so the real way to sit a
   * round out is to leave before the winner deals.
   */
  readyForNextRound(code, socketId) {
    const room = this.rooms.get(code);
    if (!room) throw new Error("Room not found");
    if (room.status !== "round-over") throw new Error("Nothing to ante up for right now");
    const player = room.players.find((p) => p.id === socketId);
    if (!player) throw new Error("You're not seated in this room");
    if (!player.connected) throw new Error("You're disconnected");

    room.nextRoundReady.add(socketId);
    room.waitingSince = Date.now();
    return { room, booted: [] };
  }

  /**
   * The seat index(es) who won the hand that just ended: an instant win's
   * (possibly tied, split-pot) winnerIndices if there is one, otherwise
   * the single dealerIndex a matched-out win leaves pointing at the
   * winner (see _applyTurnResult/_resolveTarget). The only player(s)
   * allowed to deal the next hand — see dealNextHand.
   */
  _lastWinnerIndices(room) {
    if (room.round && Array.isArray(room.round.winnerIndices) && room.round.winnerIndices.length > 0) {
      return room.round.winnerIndices;
    }
    return [room.dealerIndex];
  }

  /**
   * The winner of the last hand deals the next one, whenever they're
   * ready — not once everyone's confirmed readyForNextRound, which is
   * purely informational now. Anyone else gets a clear, named rejection
   * rather than a generic "not your turn." A disconnected winner can
   * still be dealt for on their behalf — see skipStuckPlayer.
   */
  dealNextHand(code, socketId) {
    const room = this.rooms.get(code);
    if (!room) throw new Error("Room not found");
    if (room.status !== "round-over") throw new Error("Nothing to deal right now");
    const playerIdx = room.players.findIndex((p) => p.id === socketId);
    if (playerIdx === -1) throw new Error("You're not seated in this room");
    const winnerIndices = this._lastWinnerIndices(room);
    if (!winnerIndices.includes(playerIdx)) {
      const names = winnerIndices.map((i) => room.players[i].name).join(" and ");
      throw new Error(`Only ${names}, who won the last hand, can deal the next one`);
    }
    return { room, booted: this._dealNextHand(room) };
  }

  /**
   * Deals a fresh hand right now — called once the winner decides to (see
   * dealNextHand) or on their behalf once they've gone quiet too long
   * (see skipStuckPlayer). Never waits on anyone else: boots anyone who
   * can no longer afford the ante (see bootIneligiblePlayers — same
   * eligibility check startRound's caller runs) and deals regardless of
   * who's tapped "I'm in" or squared up. Returns the array of booted
   * players (see bootIneligiblePlayers) so the caller can notify them
   * directly.
   */
  _dealNextHand(room) {
    if (room.status !== "round-over") return [];
    const booted = this.bootIneligiblePlayers(room.code);
    // bootIneligiblePlayers may have deleted the room entirely, or dropped
    // it below 2 players (reset to lobby) — either way, there's nothing
    // left here to deal.
    if (!this.rooms.has(room.code) || room.status !== "round-over") return booted;

    room.nextRoundReady = new Set();
    room.lastKnock = null;
    room.flipPriorityIdx = null;
    this._resetSettlement(room);
    const { hands, deck } = engine.dealHands(room.players.length);
    this._collectAnte(room);
    this._resolveTarget(room, hands, deck);
    return booted;
  }

  /**
   * A player confirms they want to continue after a dealer's-card win —
   * once every still-connected player has done this, the ante is
   * collected again and the SAME hands (no re-deal) are checked against
   * the next card, which may itself be another J/6 (repeats) or the real
   * start of the round. Leaving instead of recasting goes through the
   * normal disconnect path (see forfeit-and-leave client-side), not this.
   */
  recastBet(code, socketId) {
    const room = this.rooms.get(code);
    if (!room) throw new Error("Room not found");
    if (room.status !== "awaiting-recast") throw new Error("Nothing to recast right now");
    const player = room.players.find((p) => p.id === socketId);
    if (!player) throw new Error("You're not seated in this room");
    if (!player.connected) throw new Error("You're disconnected");

    room.recastReady.add(socketId);
    room.waitingSince = Date.now();
    this._maybeResolveRecast(room);
    return room;
  }

  /** If everyone still connected has recast, collects ante and checks the next card. */
  _maybeResolveRecast(room) {
    if (room.status !== "awaiting-recast") return;
    const stillWaiting = room.players.some((p) => p.connected && !room.recastReady.has(p.id));
    if (stillWaiting) return;
    const { hands, deck } = room.round;
    this._collectAnte(room);
    this._resolveTarget(room, hands, deck);
  }

  /** Clears the settle-up checklist and per-pot shares — called right before every fresh deal. */
  _resetSettlement(room) {
    room.settlement = [];
    room.settlementNotified = 0;
    for (const p of room.players) p.potShare = 0;
  }

  /**
   * Groups settle-up entries by the player who owes them, with the payee's
   * current Penny Pinch handle attached: [{ playerIdx, debts: [{ to,
   * amount, handle }] }]. One notice per debtor, so a loser on a split pot
   * gets a single notification listing both winners.
   */
  _noticesFor(room, entries) {
    const byDebtor = new Map();
    for (const e of entries) {
      const playerIdx = room.players.findIndex((p) => p.name === e.from);
      if (playerIdx === -1) continue;
      const payee = room.players.find((p) => p.name === e.to);
      if (!byDebtor.has(playerIdx)) byDebtor.set(playerIdx, []);
      byDebtor.get(playerIdx).push({ to: e.to, amount: e.amount, handle: (payee && payee.paymentHandle) || "" });
    }
    return [...byDebtor].map(([playerIdx, debts]) => ({ playerIdx, debts }));
  }

  /**
   * Settle-up entries added since the last call, grouped per losing
   * player — the caller push-notifies each one with who to pay and the
   * winner's Penny Pinch handle. Like checkTurnNotification, it tracks its
   * own "already notified" mark, so it's safe to call after any action
   * and never notifies the same entry twice.
   */
  takeNewSettlementNotices(room) {
    const fresh = room.settlement.slice(room.settlementNotified || 0);
    room.settlementNotified = room.settlement.length;
    return this._noticesFor(room, fresh);
  }

  /**
   * When a winner adds or changes their Penny Pinch handle after the
   * round already ended, re-notify everyone who still owes them so the
   * first notification's "hasn't added their Penny Pinch yet" gets
   * followed up with where to actually pay.
   */
  pendingNoticesForPayee(room, payeeName) {
    if (room.status !== "round-over" && room.status !== "awaiting-recast") return [];
    return this._noticesFor(room, room.settlement.filter((e) => e.to === payeeName && !e.received));
  }

  /**
   * Adds one entry per "who owes whom" for the pot that was just won:
   * everyone who put money into it but didn't win it owes their share to
   * the winner (split evenly across winners on a tied instant win).
   * Appended rather than replaced, so a dealer's-card win earlier in the
   * same hand is still on the list when the hand finally ends; cleared
   * only when a fresh hand deals (see _resetSettlement).
   *
   * Entries reference players by name (unique within a room), not seat
   * index, so a player joining between hands can't shift who an entry
   * points at. Purely a shared checklist — see markSettlement.
   */
  _recordSettlement(room, winnerIndices) {
    const winners = winnerIndices.map((i) => room.players[i]).filter(Boolean);
    if (winners.length === 0) return;
    const winnerSet = new Set(winners);
    for (const p of room.players) {
      if (winnerSet.has(p) || !(p.potShare > 0)) continue;
      const amount = Math.round((p.potShare / winners.length) * 100) / 100;
      for (const w of winners) {
        room.settlement.push({ from: p.name, to: w.name, amount, paid: false, received: false });
      }
    }
    for (const p of room.players) p.potShare = 0;
  }

  /**
   * Sets (or clears, with "") the Penny Pinch handle shown to whoever owes
   * this player — their Penny Pinch username or email, typed by the player themselves.
   * The app never contacts Penny Pinch or checks the handle; it's shown so
   * others know where to send money in the Penny Pinch app.
   */
  setPaymentHandle(code, socketId, handle) {
    const room = this.rooms.get(code);
    if (!room) throw new Error("Room not found");
    const player = room.players.find((p) => p.id === socketId);
    if (!player) throw new Error("You're not seated in this room");
    player.paymentHandle = handle;
    return room;
  }

  /**
   * Ticks one settle-up entry: the player who owes can mark it "paid" (I
   * sent it), and the player who's owed can mark it "received" (got it),
   * each toggling their own side only. Self-reported and never checked —
   * the app can't see Penny Pinch — and deliberately never gates anything:
   * anteing up for the next hand works the same whether or not this list
   * is complete. Players decide among themselves when to move on.
   */
  markSettlement(code, socketId, index, kind) {
    const room = this.rooms.get(code);
    if (!room) throw new Error("Room not found");
    if (room.status !== "round-over" && room.status !== "awaiting-recast") {
      throw new Error("Nothing to square up right now");
    }
    const player = room.players.find((p) => p.id === socketId);
    if (!player) throw new Error("You're not seated in this room");
    const entry = room.settlement[index];
    if (!entry) throw new Error("That payment isn't on the list anymore");
    if (kind === "paid") {
      if (entry.from !== player.name) throw new Error("Only the player who owes this can mark it paid");
      if (entry.received) throw new Error(`${entry.to} already confirmed they got it`);
      entry.paid = !entry.paid;
    } else if (kind === "received") {
      if (entry.to !== player.name) throw new Error("Only the player being paid can confirm it");
      entry.received = !entry.received;
      if (entry.received) entry.paid = true;
    } else {
      throw new Error("Unknown settle-up action");
    }
    return room;
  }

  /** Ante collection, skipping anyone currently disconnected. */
  _collectAnte(room) {
    const activePlayers = room.players.filter((p) => p.connected);
    for (const p of activePlayers) {
      p.totalContributed += room.packAmount;
      p.potShare = (p.potShare || 0) + room.packAmount;
    }
    room.potAmount += room.packAmount * activePlayers.length;
  }

  /** Checks `hands`/`deck` against the engine and applies whatever phase comes back. */
  _resolveTarget(room, hands, deck) {
    room.waitingSince = Date.now();
    const result = engine.resolveOpeningTarget({ hands, deck, dealerIndex: room.dealerIndex });
    room.round = result;

    if (result.phase === "dealer-card-win") {
      room.status = "awaiting-recast";
      room.recastReady = new Set();
      const dealerName = room.players[room.dealerIndex].name;
      const wonAmount = room.potAmount;
      room.players[room.dealerIndex].totalWon += wonAmount;
      room.round.wonAmount = wonAmount; // stashed for client display before the pot resets below
      this._recordSettlement(room, [room.dealerIndex]);
      this.addLog(
        room,
        `${dealerName} deals a ${result.faceUpCard.rank} of ${result.faceUpCard.suit} — dealer wins the $${wonAmount} pot! Recast your bet to continue.`
      );
      room.potAmount = 0;
      return;
    }

    if (result.phase === "instant-win") {
      room.status = "round-over";
      room.nextRoundReady = new Set();
      const potAmount = room.potAmount;
      const winners = result.winnerIndices;
      const share = potAmount / winners.length;
      for (const idx of winners) room.players[idx].totalWon += share;

      const categoryLabel = CATEGORY_LABEL[result.category] || result.category;
      const winnerNames = winners.map((i) => room.players[i].name);
      if (winners.length > 1) {
        this.addLog(room, `Split pot! ${winnerNames.join(" and ")} tied on the deal with ${categoryLabel} and share $${potAmount} ($${share.toFixed(2)} each).`);
      } else {
        this.addLog(room, `${winnerNames[0]} wins the $${potAmount} pot instantly with ${categoryLabel}!`);
      }
      this._addHistoryEntry(room, { winners: winnerNames, potAmount, method: categoryLabel });
      this._recordSettlement(room, winners);
      room.dealerIndex = winners[0]; // winner deals next
      room.potAmount = 0;
      return;
    }

    // matching
    room.status = "round-active";
    // Starts both cooldowns from the moment the Matching Phase begins, not
    // just from the first flip/knock — so nobody can act on the opening
    // target instantly, before everyone's even seen their own hand.
    room.lastFlipAt = Date.now();
    room.lastTargetAt = Date.now();
    this.addLog(
      room,
      `Deal complete — no instant win. Target card: ${result.faceUpCard.rank} of ${result.faceUpCard.suit}. Matching Phase begins.`
    );
  }

/**
   * Looks up the room + acting player for a tap, WITHOUT checking whose
   * flip-turn it is — matching is a free-for-all, any seated player may
   * attempt a knock at any moment. (flipFromDeck enforces the turn-order
   * check itself, since only flipping is turn-gated.)
   */
  _validateActivePlayer(code, socketId) {
    const room = this.rooms.get(code);
    if (!room) throw new Error("Room not found");
    if (!room.round || room.round.phase !== "matching" || room.status !== "round-active") {
      throw new Error("No active round to act on");
    }
    const playerIdx = room.players.findIndex((p) => p.id === socketId);
    if (playerIdx === -1) {
      throw new Error("You're not seated in this room");
    }
    return { room, playerIdx, player: room.players[playerIdx] };
  }

  _applyTurnResult(room, actingPlayer, after) {
    room.waitingSince = Date.now();
    room.round = after;
    if (after.action && after.action.type.startsWith("knock")) {
      room.lastKnock = { playerIdx: after.action.playerIdx, card: after.action.card };
    }
    // Cleared by default on every action — re-set below only for a plain
    // flip, the one case flip priority actually applies to (see tapCard).
    room.flipPriorityIdx = null;
    if (after.winnerIndex !== null && after.winnerIndex !== undefined) {
      room.status = "round-over";
      room.nextRoundReady = new Set();
      const potAmount = room.potAmount;
      room.players[after.winnerIndex].totalWon += potAmount;
      const winnerName = room.players[after.winnerIndex].name;
      this.addLog(room, `${winnerName} knocked in their last card and wins the $${potAmount} pot!`);
      this._addHistoryEntry(room, { winners: [winnerName], potAmount, method: "Matched their whole hand" });
      this._recordSettlement(room, [after.winnerIndex]);
      room.dealerIndex = after.winnerIndex;
      room.potAmount = 0;
    } else if (after.action && after.action.type === "knock-awaiting-placement") {
      // No new target card yet — faceUpCard is null until placeTarget is
      // called, so there's nothing here for the knock cooldown to time.
      this.addLog(
        room,
        `${actingPlayer.name} tapped a matching ${after.action.card.rank} to knock it in and is choosing a new target card from their hand.`
      );
    } else if (after.action && after.action.type === "knock-deck-refill") {
      // This DOES draw a real card from the deck (see _resolveKnock's
      // 1-card-left branch) — reset the flip cooldown too, not just the
      // knock cooldown, or tapDeck's own cooldown check stays anchored to
      // whenever the last MANUAL flip happened and can pass instantly even
      // though a card was just drawn moments ago.
      room.lastTargetAt = Date.now();
      room.lastFlipAt = Date.now();
      this.addLog(
        room,
        `${actingPlayer.name} tapped a matching ${after.action.card.rank} to knock it in — with one card left, the deck flipped a new target: ${after.faceUpCard.rank} of ${after.faceUpCard.suit}.`
      );
    } else if (after.action && after.action.type === "place-target") {
      room.lastTargetAt = Date.now();
      this.addLog(
        room,
        `${actingPlayer.name} placed ${after.faceUpCard.rank} of ${after.faceUpCard.suit} face-up as the new target card.`
      );
    } else {
      room.lastTargetAt = Date.now();
      // The flipper gets first right to knock the card they just revealed
      // — see tapCard's cooldown check — before it opens up to everyone
      // else once KNOCK_COOLDOWN_MS passes, same as always.
      room.flipPriorityIdx = after.action.playerIdx;
      this.addLog(room, `${actingPlayer.name} had no match, tapped the deck, and flipped ${after.faceUpCard.rank} of ${after.faceUpCard.suit}.`);
    }
    return room;
  }

  /**
   * Player taps a specific card in their own hand, asserting it matches the
   * target — allowed at any moment, for any seated player, regardless of
   * whose flip-turn it is, though only once KNOCK_COOLDOWN_MS has passed
   * since the current target first appeared (enforced globally per room,
   * not per player) — so the fastest tapper can't claim a card before
   * everyone else has had a chance to actually see it. The one exception:
   * whoever just flipped this specific card (room.flipPriorityIdx) may
   * knock it immediately, without waiting out that cooldown themselves —
   * they get first right to decide whether they want it before anyone
   * else even gets a look in. `expectedTargetId` (the target card's id the
   * client last saw) is optional but lets the engine give a friendlier
   * "someone already matched that" message if this tap lost a race.
   */
  tapCard(code, socketId, cardId, expectedTargetId) {
    const { room, playerIdx, player } = this._validateActivePlayer(code, socketId);
    // Checked before the cooldown, same reasoning as tapDeck's turn-order
    // check: there's genuinely nothing to knock yet while a placement is
    // pending, so that should never be misreported as "too soon."
    this._checkNoPendingPlacement(room);
    if (playerIdx !== room.flipPriorityIdx) {
      this._checkCooldown(room.lastTargetAt, KNOCK_COOLDOWN_MS, "Give everyone a moment to see the card — try again in a second.");
    }
    const after = engine.attemptKnock(room.round, playerIdx, cardId, expectedTargetId);
    return this._applyTurnResult(room, player, after);
  }

  /**
   * Shared guard: a placement pending on someone else means there's
   * genuinely nothing to act on yet (no faceUpCard exists until placeTarget
   * resolves it) — checked before either cooldown in both tapCard and
   * tapDeck so this state is never misreported as "too soon," which would
   * wrongly imply waiting it out is enough.
   */
  _checkNoPendingPlacement(room) {
    if (room.round.pendingPlacement !== null && room.round.pendingPlacement !== undefined) {
      throw new Error("Waiting for a new target card to be placed — try again in a moment");
    }
  }

  /** Shared cooldown-check pattern for tapCard/tapDeck — keeping the check
   * itself in one place makes it harder for the two timers' reset
   * contracts to drift out of sync as more actions are added. */
  _checkCooldown(lastAt, cooldownMs, message) {
    const elapsed = Date.now() - lastAt;
    if (elapsed < cooldownMs) {
      throw new Error(message);
    }
  }

  /**
   * Player taps the deck — only the player whose flip-turn it currently is
   * may do this, and only once FLIP_COOLDOWN_MS has passed since the last
   * successful flip (enforced globally per room, not per player) — so
   * cards can't be rapid-fired through without anyone else getting a
   * chance to actually see one and think. Turn ownership and the pending-
   * placement state are both checked before the cooldown so either one
   * always gets its own accurate message rather than being misreported as
   * "too soon" (which would wrongly imply waiting it out is enough).
   */
  tapDeck(code, socketId) {
    const { room, playerIdx, player } = this._validateActivePlayer(code, socketId);
    if (playerIdx !== room.round.turnIndex) {
      throw new Error("It's not your turn to flip yet — you can still tap a matching card at any time, though");
    }
    this._checkNoPendingPlacement(room);
    this._checkCooldown(room.lastFlipAt, FLIP_COOLDOWN_MS, "Give everyone a moment to look — try again in a second.");
    const after = engine.flipFromDeck(room.round, playerIdx);
    room.lastFlipAt = Date.now();
    return this._applyTurnResult(room, player, after);
  }

  /**
   * After a knock leaves 2+ cards in the knocker's hand, no replacement is
   * drawn from the deck — the knocker instead chooses one of their own
   * remaining cards to place face-up as the next target for everyone else
   * to try to match. Only the player named in round.pendingPlacement may
   * call this, and only with a card still in their own hand.
   */
  placeTarget(code, socketId, cardId) {
    const { room, playerIdx, player } = this._validateActivePlayer(code, socketId);
    const after = engine.placeTarget(room.round, playerIdx, cardId);
    return this._applyTurnResult(room, player, after);
  }

  /**
   * Makes the move a stuck player at seat `targetIdx` is holding the
   * round-active table up on — placing their target, knocking in a card
   * they're forced to knock, or flipping the deck — through their own seat,
   * exactly as they'd do it themselves. `byWhom` is the name of the player
   * who tapped Skip, or null when the server does it for a disconnected
   * player (see autoSkipDisconnected) — only the log line differs.
   * Returns the room, or null if that seat isn't actually blocking anything.
   */
  _actForStuckTurn(room, targetIdx, byWhom) {
    const target = room.players[targetIdx];
    if (!target || !room.round) return null;
    const why = byWhom ? `${target.name} was taking too long, so ${byWhom}` : `${target.name} is disconnected, so the game`;
    const placementPending = room.round.pendingPlacement !== null && room.round.pendingPlacement !== undefined;
    if (placementPending && room.round.pendingPlacement === targetIdx) {
      const hand = room.round.hands[targetIdx] || [];
      if (hand.length === 0) return null;
      this.addLog(room, `${why} placed a target card for them.`);
      return this.placeTarget(room.code, target.id, hand[0].id);
    }
    if (!placementPending && room.round.turnIndex === targetIdx) {
      // A stuck player holding a card that matches the target can't be
      // flipped for — flipFromDeck refuses ("you must knock") — and if
      // nobody else has a match the table would be frozen for good (and
      // nobody can leave mid-round). Knock their matching card for them
      // instead, the same move they'd be forced to make themselves.
      const match = room.round.faceUpCard
        ? engine.findMandatoryKnock(room.round.hands[targetIdx] || [], room.round.faceUpCard.rank)
        : null;
      if (match) {
        this.addLog(room, `${why} knocked in their matching ${match.rank} for them.`);
        const after = engine.attemptKnock(room.round, targetIdx, match.id);
        return this._applyTurnResult(room, target, after);
      }
      this.addLog(room, `${why} flipped the deck for them.`);
      // The player has already been quiet longer than FLIP_COOLDOWN_MS —
      // tapDeck's own cooldown check would otherwise still block this if
      // nobody's flipped yet this round (lastFlipAt resets every round).
      room.lastFlipAt = 0;
      return this.tapDeck(room.code, target.id);
    }
    return null;
  }

  /**
   * Keeps hands moving when the player holding them up has DISCONNECTED
   * (closed the app, lost signal): after AUTO_SKIP_DISCONNECTED_MS the
   * server makes their forced move for them — no one has to wait out the
   * 30 s grace and tap Skip on every one of their turns. Only touches
   * round-active tables (recasts already auto-resolve without disconnected
   * players; dealing the next hand stays the table's own decision via
   * Skip). Called on a timer from index.js; returns the rooms it changed
   * so the caller can broadcast them.
   */
  autoSkipDisconnected(now = Date.now()) {
    const changed = [];
    for (const room of this.rooms.values()) {
      if (room.status !== "round-active" || !room.round) continue;
      const pending = room.round.pendingPlacement;
      const idx = pending !== null && pending !== undefined ? pending : room.round.turnIndex;
      const blocker = room.players[idx];
      if (!blocker || blocker.connected) continue;
      // Measured from whichever came later — the last move at the table or
      // the moment they dropped — so a brief signal blip that reconnects
      // within the window never costs anyone their turn.
      const quietSince = Math.max(room.waitingSince || 0, blocker.disconnectedAt || 0);
      if (now - quietSince < AUTO_SKIP_DISCONNECTED_MS) continue;
      try {
        if (this._actForStuckTurn(room, idx, null)) changed.push(room);
      } catch (err) {
        // Never let one odd room stop the sweep for every other room.
        room.waitingSince = now;
      }
    }
    return changed;
  }

  /**
   * Any other seated player may force-resolve whoever's currently blocking
   * progress — their flip-turn, their pending target placement, or an
   * unconfirmed recast/next-round ante — once the room's gone quiet for
   * STUCK_GRACE_MS with nobody acting. Deliberately open to anyone, not
   * just whoever created the room: see leaveRoom's comment above — there's
   * no host here with any special standing the rest of the table doesn't
   * equally have.
   *
   * Never actually removes the stuck player's seat — hands, the pot, and
   * turn order are all indexed by seat position (see leaveRoom), so instead
   * this acts ON THEIR BEHALF, through their own socket id, via the exact
   * same methods they'd normally call themselves (an auto-flip, an
   * auto-placed target, an auto-recast, or an auto-ante). Nothing about
   * indexing ever has to change, and they stay seated — just skipped once.
   */
  skipStuckPlayer(code, requesterSocketId, targetIdx) {
    const room = this.rooms.get(code);
    if (!room) throw new Error("Room not found");
    const requester = room.players.find((p) => p.id === requesterSocketId);
    if (!requester) throw new Error("You're not seated in this room");
    // Targeted by seat index, not socket id — like pushSubscription, a
    // player's socket id is never sent to other clients (see toPlayerState),
    // so the index they already render the roster by is the only handle
    // the client actually has for "this other player."
    const target = room.players[targetIdx];
    if (!target) throw new Error("That player isn't seated in this room");
    if (target.id === requesterSocketId) throw new Error("You can't skip yourself — just act, or leave instead");

    const elapsed = Date.now() - room.waitingSince;
    if (elapsed < STUCK_GRACE_MS) {
      throw new Error(`Give them a little more time — try again in ${Math.ceil((STUCK_GRACE_MS - elapsed) / 1000)}s`);
    }

    const notStuck = () => new Error("That player isn't holding anything up right now");

    // Normalized to always { room, booted } — _dealNextHand is the only
    // one of these that can itself boot someone (an ante they can no
    // longer cover), so the other branches just report none.
    if (room.status === "round-active" && room.round) {
      const acted = this._actForStuckTurn(room, targetIdx, requester.name);
      if (!acted) throw notStuck();
      return { room: acted, booted: [] };
    }
    if (room.status === "awaiting-recast") {
      if (!target.connected || room.recastReady.has(target.id)) throw notStuck();
      this.addLog(room, `${target.name} was taking too long, so ${requester.name} recast their bet for them.`);
      return { room: this.recastBet(code, target.id), booted: [] };
    }
    if (room.status === "round-over") {
      // The only party who can hold up round-over now is the winner —
      // everyone else's readyForNextRound is purely informational, and the
      // winner can deal regardless of who's confirmed. A disconnected
      // winner can still be dealt for (no `target.connected` check), same
      // as a disconnected flip-turn player above.
      if (!this._lastWinnerIndices(room).includes(targetIdx)) throw notStuck();
      this.addLog(room, `${target.name} was taking too long to deal, so ${requester.name} dealt the next hand.`);
      return { room, booted: this._dealNextHand(room) };
    }
    throw notStuck();
  }

  /**
   * Builds the state sent to ONE specific socket. During an active
   * Matching Phase, other players' hands are hidden (card count only) —
   * real money is on the table. An instant-win result is resolved the
   * instant it's dealt, so every hand is revealed right away for that
   * outcome; a matching-phase round reveals all hands once it ends.
   */
  toPlayerState(room, viewerSocketId, { slim = false } = {}) {
    const viewerIndex = room.players.findIndex((p) => p.id === viewerSocketId);
    const revealAll = !room.round || room.round.phase === "instant-win" || room.status === "round-over";

    const state = {
      code: room.code,
      packAmount: room.packAmount,
      startingBalance: STARTING_BALANCE,
      players: room.players.map((p) => ({
        name: p.name,
        connected: p.connected,
        totalContributed: p.totalContributed,
        totalWon: p.totalWon,
        paymentHandle: p.paymentHandle || "",
      })),
      potAmount: room.potAmount,
      dealerIndex: room.dealerIndex,
      status: room.status,
      you: viewerIndex,
      round: room.round
        ? {
            phase: room.round.phase,
            hands: room.round.hands.map((hand, i) =>
              revealAll || i === viewerIndex ? hand : hand.map(() => null)
            ),
            category: room.round.category || null,
            winnerIndices: room.round.winnerIndices || null,
            faceUpCard: room.round.faceUpCard || null,
            turnIndex: room.round.turnIndex ?? null,
            winnerIndex: room.round.winnerIndex ?? null,
            pendingPlacement: room.round.pendingPlacement ?? null,
            // Set only when the current target came from a manual flip —
            // that player may knock it immediately, ahead of everyone
            // else's usual KNOCK_COOLDOWN_MS wait (see tapCard). Lets the
            // client enable their tap right away instead of showing a
            // countdown that wouldn't actually be blocking them.
            flipPriorityIdx: room.flipPriorityIdx ?? null,
            deckCount: room.round.deck ? room.round.deck.length : 0,
            tablePileCount: room.round.tablePile ? room.round.tablePile.length : 0,
            // Every card a player has knocked away this round — already
            // public the instant it's knocked (it goes face-up onto the
            // shared table pile in a real game), so it's never masked the
            // way an unplayed hand is. Lets a matched-out win still show
            // which cards actually won it, even though the winner's hand
            // itself ends up empty.
            matchedCards: room.round.matchedCards || null,
            // The final match that won a match-out hand: { card, target }.
            winningMatch: room.round.winningMatch || null,
            lastKnock: room.lastKnock
              ? { playerIdx: room.lastKnock.playerIdx, playerName: room.players[room.lastKnock.playerIdx].name, card: room.lastKnock.card }
              : null,
            wonAmount: room.round.wonAmount ?? null,
            recastReady: room.recastReady ? room.players.map((p) => room.recastReady.has(p.id)) : null,
            // Same shape as recastReady, for the round-over equivalent —
            // see readyForNextRound.
            nextRoundReady: room.nextRoundReady ? room.players.map((p) => room.nextRoundReady.has(p.id)) : null,
            // Client-side timestamps (not durations) so clock-drift- and
            // latency-tolerant countdowns can be shown — the server remains
            // the actual authority via tapDeck/tapCard's own cooldown checks.
            flipAvailableAt: room.lastFlipAt + FLIP_COOLDOWN_MS,
            knockAvailableAt: room.lastTargetAt + KNOCK_COOLDOWN_MS,
            // When another player becomes allowed to skip whoever's
            // currently blocking progress — see skipStuckPlayer.
            skipAvailableAt: room.waitingSince + STUCK_GRACE_MS,
          }
        : null,
      log: room.log.slice(-20),
      // Already capped at HISTORY_LIMIT as entries are added — no need to
      // slice again here. Oldest-first; the client reverses for display.
      history: room.history,
      settlement: room.settlement || [],
    };
    // Bandwidth: the log and round history were ~80% of every update late
    // in a game night, resent on every single tap. The client only shows
    // them between hands (lobby / round-over), and history can only change
    // when a hand ends — so mid-hand broadcasts leave both out and the
    // client keeps what it already has (see mergeRoomState in App.js).
    // Every lobby / round-over / recast update still carries them in full,
    // so a missed message can never leave a client permanently stale.
    if (slim && state.status === "round-active") {
      state.logTail = state.log.slice(-1);
      delete state.log;
      delete state.history;
    }
    return state;
  }

  /** Broadcast helper: emits a personalized 'room-state' to every connected player in the room. */
  broadcastState(room, io) {
    for (const p of room.players) {
      // Nobody to deliver to while they're disconnected — they get a full
      // state again the moment they rejoin.
      if (!p.connected) continue;
      io.to(p.id).emit("room-state", this.toPlayerState(room, p.id, { slim: true }));
    }
  }
}

module.exports = { RoomManager, makeRoomCode, FLIP_COOLDOWN_MS, KNOCK_COOLDOWN_MS, HISTORY_LIMIT, STARTING_BALANCE, STUCK_GRACE_MS, AUTO_SKIP_DISCONNECTED_MS };
