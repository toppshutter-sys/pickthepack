"use strict";
/**
 * Preloaded into the real server with `node -r ./loadtest/metrics-hook.js src/index.js`.
 * Adds no code to the server itself: it watches the process from the side and
 * appends one JSON line every 2s to $METRICS_FILE with CPU, memory, event-loop
 * delay, socket count and room count.
 *
 * Optional: LOADTEST_MAX_ROOMS raises the server's 500-room cap for a run, so
 * raw capacity can be measured past it.
 */
const fs = require("fs");
const path = require("path");
const { monitorEventLoopDelay } = require("perf_hooks");

const src = path.join(__dirname, "..", "src");
const sec = require(path.join(src, "security"));
if (process.env.LOADTEST_MAX_ROOMS) sec.LIMITS.maxRooms = Number(process.env.LOADTEST_MAX_ROOMS);

// Capture the RoomManager instance the first time a room is created.
const { RoomManager } = require(path.join(src, "rooms"));
let manager = null;
const origCreate = RoomManager.prototype.createRoom;
RoomManager.prototype.createRoom = function (...args) {
  manager = this;
  return origCreate.apply(this, args);
};

// Count bytes of every room-state payload sent (sampled: JSON size of every 20th).
let stateEmits = 0;
let sampledBytes = 0;
let sampled = 0;
const origBroadcast = RoomManager.prototype.broadcastState;
RoomManager.prototype.broadcastState = function (room, io) {
  stateEmits += room.players.length;
  if (stateEmits % 20 < room.players.length && room.players[0]) {
    sampledBytes += Buffer.byteLength(JSON.stringify(this.toPlayerState(room, room.players[0].id)));
    sampled += 1;
  }
  return origBroadcast.call(this, room, io);
};

const out = process.env.METRICS_FILE || "metrics.jsonl";
const h = monitorEventLoopDelay({ resolution: 10 });
h.enable();
let lastCpu = process.cpuUsage();
let lastT = process.hrtime.bigint();
let lastEmits = 0;

setInterval(() => {
  const now = process.hrtime.bigint();
  const cpu = process.cpuUsage();
  const wallUs = Number(now - lastT) / 1000;
  const cpuPct = ((cpu.user - lastCpu.user + cpu.system - lastCpu.system) / wallUs) * 100;
  lastCpu = cpu;
  lastT = now;
  const mem = process.memoryUsage();
  let players = 0;
  let connected = 0;
  if (manager) {
    for (const r of manager.rooms.values()) {
      players += r.players.length;
      for (const p of r.players) if (p.connected) connected++;
    }
  }
  const line = {
    t: Date.now(),
    cpuPct: +cpuPct.toFixed(1),
    rssMB: +(mem.rss / 1048576).toFixed(1),
    heapMB: +(mem.heapUsed / 1048576).toFixed(1),
    loopP50ms: +(h.percentile(50) / 1e6).toFixed(1),
    loopP99ms: +(h.percentile(99) / 1e6).toFixed(1),
    loopMaxMs: +(h.max / 1e6).toFixed(1),
    rooms: manager ? manager.rooms.size : 0,
    seated: players,
    connected,
    stateMsgsPerSec: +((stateEmits - lastEmits) / 2).toFixed(0),
    avgStateBytes: sampled ? Math.round(sampledBytes / sampled) : 0,
  };
  lastEmits = stateEmits;
  h.reset();
  fs.appendFileSync(out, JSON.stringify(line) + "\n");
}, 2000).unref();
