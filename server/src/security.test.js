"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const sec = require("./security");
const { RoomManager } = require("./rooms");

test("cleanName: trims, collapses spaces, strips invisible characters", () => {
  assert.equal(sec.cleanName("  Ann   Lee "), "Ann Lee");
  assert.equal(sec.cleanName("A​nn‮"), "Ann");
});

test("cleanName: rejects empty, non-string and over-long names", () => {
  assert.throws(() => sec.cleanName(""), /Enter your name/);
  assert.throws(() => sec.cleanName("​​"), /Enter your name/);
  assert.throws(() => sec.cleanName({}), /Enter your name/);
  assert.throws(() => sec.cleanName("x".repeat(21)), /at most 20/);
  assert.equal(sec.cleanName("x".repeat(20)).length, 20);
});

test("cleanCode: accepts real codes case-insensitively, rejects anything else as 'Room not found'", () => {
  assert.equal(sec.cleanCode("abc23"), "ABC23");
  for (const bad of ["", "ABCD", "ABCDEF", "ABC0O", "AB C2", null, 12345, "x".repeat(5000)]) {
    assert.throws(() => sec.cleanCode(bad), /Room not found/);
  }
});

test("cleanCardId: only real card ids pass", () => {
  assert.equal(sec.cleanCardId("10-hearts"), "10-hearts");
  assert.equal(sec.cleanCardId("A-spades"), "A-spades");
  for (const bad of ["11-hearts", "A-stars", "__proto__", "", 5, null]) {
    assert.throws(() => sec.cleanCardId(bad), /valid card/);
  }
  assert.equal(sec.cleanOptionalCardId(undefined), undefined);
});

test("cleanSeatIndex: integers 0-5 only", () => {
  assert.equal(sec.cleanSeatIndex(0), 0);
  for (const bad of [-1, 6, 1.5, "1", null]) assert.throws(() => sec.cleanSeatIndex(bad));
});

const goodSub = (endpoint) => ({ endpoint, keys: { p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM", auth: "tBHItJI5svbpez7KI4CCXg" } });

test("cleanPushSubscription: accepts the real browser push services", () => {
  for (const e of [
    "https://fcm.googleapis.com/fcm/send/abc123",
    "https://updates.push.services.mozilla.com/wpush/v2/abc",
    "https://web.push.apple.com/QOabc",
    "https://wns2-par02p.notify.windows.com/w/?token=abc",
  ]) {
    const out = sec.cleanPushSubscription({ ...goodSub(e), extra: "dropped" });
    assert.equal(out.endpoint, e);
    assert.deepEqual(Object.keys(out), ["endpoint", "keys"]);
  }
});

test("cleanPushSubscription: refuses endpoints that would make the server call arbitrary addresses", () => {
  for (const e of [
    "http://fcm.googleapis.com/fcm/send/abc", // not https
    "https://169.254.169.254/latest/meta-data", // cloud metadata
    "https://localhost:4000/health",
    "https://fcm.googleapis.com.evil.example/x", // suffix trick
    "https://evilfcm.googleapis.com.example/x",
    "https://fcm.googleapis.com:8443/x", // custom port
    "https://user:pw@fcm.googleapis.com/x",
    "not a url",
  ]) {
    assert.throws(() => sec.cleanPushSubscription(goodSub(e)), /isn't valid/, e);
  }
  assert.throws(() => sec.cleanPushSubscription({ endpoint: "https://fcm.googleapis.com/x" }), /isn't valid/);
  assert.throws(() => sec.cleanPushSubscription(null), /isn't valid/);
});

test("WindowLimiter: allows up to the limit per window, then resets", () => {
  const l = new sec.WindowLimiter({ limit: 3, windowMs: 1000 });
  assert.deepEqual([1, 2, 3, 4].map(() => l.hit("k", 0)), [true, true, true, false]);
  assert.equal(l.hit("other", 0), true, "keys are independent");
  assert.equal(l.hit("k", 1000), true, "new window");
  l.sweep(5000);
  assert.equal(l.hits.size, 0);
});

test("clientIp: prefers Cloudflare's header, then X-Forwarded-For, then the socket address", () => {
  const s = (headers, address = "10.0.0.1") => ({ handshake: { headers, address } });
  assert.equal(sec.clientIp(s({ "cf-connecting-ip": "1.2.3.4", "x-forwarded-for": "9.9.9.9" })), "1.2.3.4");
  assert.equal(sec.clientIp(s({ "x-forwarded-for": "5.6.7.8, 10.1.1.1" })), "5.6.7.8");
  assert.equal(sec.clientIp(s({})), "10.0.0.1");
});

test("sweepAbandoned: deletes only rooms where everyone has been gone long enough", () => {
  const rooms = new RoomManager();
  const a = rooms.createRoom({ hostSocketId: "a0", hostName: "Ann", packAmount: 5 });
  const b = rooms.createRoom({ hostSocketId: "b0", hostName: "Bo", packAmount: 5 });
  rooms.joinRoom({ code: b.code, socketId: "b1", playerName: "Cy" });
  rooms.markDisconnected("a0");
  rooms.markDisconnected("b0"); // b1 still connected
  const later = Date.now() + 31 * 60_000;
  assert.equal(rooms.sweepAbandoned(30 * 60_000, later), 1);
  assert.equal(rooms.rooms.has(a.code), false);
  assert.equal(rooms.rooms.has(b.code), true);
});

test("sweepAbandoned: a player who reconnected keeps the room alive", () => {
  const rooms = new RoomManager();
  const a = rooms.createRoom({ hostSocketId: "a0", hostName: "Ann", packAmount: 5 });
  rooms.markDisconnected("a0");
  rooms.rejoinRoom({ code: a.code, socketId: "a0b", playerName: "Ann", seatToken: a.players[0].seatToken });
  assert.equal(rooms.sweepAbandoned(0, Date.now() + 1), 0);
});

test("secure randomness: shuffles are valid permutations and room codes stay in the code alphabet", () => {
  const engine = require("./gameEngine");
  const { hands, deck } = engine.dealHands(6);
  const all = [...hands.flat(), ...deck].map((c) => c.id);
  assert.equal(all.length, 52);
  assert.equal(new Set(all).size, 52);
  const rooms = new RoomManager();
  for (let i = 0; i < 200; i++) {
    const r = rooms.createRoom({ hostSocketId: `h${i}`, hostName: "H", packAmount: 5 });
    assert.doesNotThrow(() => sec.cleanCode(r.code));
  }
});

test("cleanPaymentHandle: accepts Penny Pinch usernames and emails, rejects junk", () => {
  assert.equal(sec.cleanPaymentHandle("  rosario.s "), "rosario.s");
  assert.equal(sec.cleanPaymentHandle("bo_lc-2"), "bo_lc-2");
  assert.equal(sec.cleanPaymentHandle("ann+pp@example.lc"), "ann+pp@example.lc");
  assert.equal(sec.cleanPaymentHandle(`${"a".repeat(80)}@example.com`), `${"a".repeat(80)}@example.com`);
  assert.equal(sec.cleanPaymentHandle(""), "");
  assert.equal(sec.cleanPaymentHandle(undefined), "");
  assert.throws(() => sec.cleanPaymentHandle("ann smith"), /can't contain spaces/);
  assert.throws(() => sec.cleanPaymentHandle("+1 (758) 555-0101"), /can't contain spaces/);
  assert.throws(() => sec.cleanPaymentHandle("<script>"), /Use only/);
  assert.throws(() => sec.cleanPaymentHandle("ann@"), /email doesn't look right/);
  assert.throws(() => sec.cleanPaymentHandle("ann@example"), /email doesn't look right/);
  assert.throws(() => sec.cleanPaymentHandle("x".repeat(101)), /under 100/);
  assert.throws(() => sec.cleanPaymentHandle(42), /username or email/);
});

test("LIMITS: can be overridden with environment variables", () => {
  const { execFileSync } = require("node:child_process");
  const out = execFileSync(process.execPath, ["-e", "const s=require('./src/security');console.log(JSON.stringify([s.LIMITS.maxRooms,s.LIMITS.connectionsPerIp,s.LIMITS.joinsPerIp.limit,s.LIMITS.createsPerIp.limit]))"], {
    cwd: require("node:path").join(__dirname, ".."),
    env: { ...process.env, MAX_ROOMS: "2000", CONNECTIONS_PER_IP: "7", JOINS_PER_IP: "8", CREATES_PER_IP: "9" },
  });
  assert.deepEqual(JSON.parse(out), [2000, 7, 8, 9]);
  const defaults = require("./security").LIMITS;
  assert.equal(defaults.maxRooms, 500);
});

test("LIMITS: ignores junk environment values", () => {
  const { execFileSync } = require("node:child_process");
  const out = execFileSync(process.execPath, ["-e", "console.log(require('./src/security').LIMITS.maxRooms)"], {
    cwd: require("node:path").join(__dirname, ".."),
    env: { ...process.env, MAX_ROOMS: "lots" },
  });
  assert.equal(String(out).trim(), "500");
});
