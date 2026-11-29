"use strict";
/**
 * Load test for Pick the Pack.
 *
 *   node loadtest/run.js --players 1000 --duration 120 --ramp 30
 *
 * Boots the REAL server (src/index.js) locally with a metrics hook, forks bot
 * workers that play full games in many rooms at once, then prints a report and
 * writes it to loadtest/results/<label>.json.
 *
 * Options (all optional):
 *   --players N        total simulated players          (default 100)
 *   --min / --max      players per room, random between (default 2 / 6)
 *   --duration S       seconds of play after ramp-up    (default 90)
 *   --ramp S           seconds to bring all rooms in    (default 20)
 *   --chaos P          % of players who drop + rejoin   (default 5)
 *   --quit P           % of players who close the app mid-game for good (default 0)
 *   --workers N        bot processes                    (default 1)
 *   --maxRooms N       raise the server's 500-room cap for this run
 *   --url URL          test an already-running server instead (no local boot,
 *                      no server metrics). Do NOT aim this at the live site
 *                      without meaning to.
 *   --label NAME       results file name
 */
const { fork } = require("child_process");
const fs = require("fs");
const path = require("path");
const Client = require("socket.io-client");

const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? def : args[i + 1];
};
const PLAYERS = Number(opt("players", 100));
const MIN = Number(opt("min", 2));
const MAX = Number(opt("max", 6));
const DURATION = Number(opt("duration", 90)) * 1000;
const RAMP = Number(opt("ramp", 20)) * 1000;
const CHAOS = Number(opt("chaos", 5));
const WORKERS = Number(opt("workers", 1));
const QUIT = Number(opt("quit", 0));
const MAX_ROOMS = opt("maxRooms", "");
const EXTERNAL = opt("url", "");
const LABEL = opt("label", `p${PLAYERS}`);
const PORT = 4700 + Math.floor(Math.random() * 200);
const URL = EXTERNAL || `http://localhost:${PORT}`;
const resultsDir = path.join(__dirname, "results");
fs.mkdirSync(resultsDir, { recursive: true });
const metricsFile = path.join(resultsDir, `${LABEL}.metrics.jsonl`);

function pct(arr, p) {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  return +s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))].toFixed(1);
}
function merge(into, from) {
  for (const [k, v] of Object.entries(from)) {
    if (typeof v === "number") into[k] = (into[k] || 0) + v;
    else if (Array.isArray(v)) into[k] = (into[k] || []).concat(v);
    else if (v && typeof v === "object") merge((into[k] ||= {}), v);
  }
  return into;
}

async function waitForServer() {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const ok = await new Promise((resolve) => {
      const s = Client(URL, { transports: ["websocket"], reconnection: false, forceNew: true });
      s.once("connect", () => (s.disconnect(), resolve(true)));
      s.once("connect_error", () => (s.close(), resolve(false)));
    });
    if (ok) return;
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error("server did not start");
}

async function main() {
  // Plan the rooms.
  const rooms = [];
  let left = PLAYERS;
  let idx = 1;
  while (left >= 2) {
    let size = Math.min(left, MIN + Math.floor(Math.random() * (MAX - MIN + 1)));
    if (left - size === 1) size += size < MAX ? 1 : -1; // never strand a lone player
    rooms.push({ idx: idx++, size, pack: Math.random() < 0.5 ? 5 : 10 });
    left -= size;
  }
  const planned = rooms.reduce((a, r) => a + r.size, 0);

  let server = null;
  const serverLog = [];
  if (!EXTERNAL) {
    try { fs.unlinkSync(metricsFile); } catch {}
    server = fork(path.join(__dirname, "..", "src", "index.js"), [], {
      execArgv: ["-r", path.join(__dirname, "metrics-hook.js")],
      env: { ...process.env, PORT: String(PORT), METRICS_FILE: metricsFile, LOADTEST_MAX_ROOMS: MAX_ROOMS, ...(MAX_ROOMS ? { MAX_ROOMS } : {}) },
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    const keep = (d) => {
      for (const line of String(d).split("\n")) if (line.trim() && serverLog.length < 5000) serverLog.push(line);
    };
    server.stdout.on("data", keep);
    server.stderr.on("data", keep);
  }
  await waitForServer();
  console.log(`\n▶ ${LABEL}: ${planned} players in ${rooms.length} rooms (${MIN}-${MAX}/room), ramp ${RAMP / 1000}s, play ${DURATION / 1000}s, chaos ${CHAOS}%, target ${URL}${MAX_ROOMS ? `, room cap raised to ${MAX_ROOMS}` : ""}`);

  const t0 = Date.now();
  const slices = Array.from({ length: WORKERS }, () => []);
  rooms.forEach((r, i) => slices[i % WORKERS].push(r));
  const results = await Promise.all(
    slices.map(
      (slice) =>
        new Promise((resolve) => {
          const w = fork(path.join(__dirname, "bots.js"), [], {
            env: { ...process.env, BOT_CFG: JSON.stringify({ url: URL, rooms: slice, rampMs: RAMP, durationMs: DURATION, chaosPct: CHAOS, quitPct: QUIT, graceMs: 180_000 }) },
            execArgv: ["--max-old-space-size=4096"],
          });
          let got = null;
          w.on("message", (m) => m.type === "done" && (got = m.stats));
          w.on("exit", () => resolve(got || { violations: { "bot worker crashed": 1 } }));
        })
    )
  );
  const wall = (Date.now() - t0) / 1000;
  if (server) {
    await new Promise((r) => setTimeout(r, 2500)); // one more metrics sample after everyone leaves
    server.kill();
  }

  const st = results.reduce((a, r) => merge(a, r), {});
  const metrics = EXTERNAL || !fs.existsSync(metricsFile) ? [] : fs.readFileSync(metricsFile, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse);
  const peak = (k) => (metrics.length ? Math.max(...metrics.map((m) => m[k])) : null);
  const avg = (k) => (metrics.length ? +(metrics.reduce((a, m) => a + m[k], 0) / metrics.length).toFixed(1) : null);
  const busy = metrics.filter((m) => m.connected > planned * 0.8);
  const busyAvg = (k) => (busy.length ? +(busy.reduce((a, m) => a + m[k], 0) / busy.length).toFixed(1) : null);

  const roundSecs = (st.latency || {}).__roundSeconds || [];
  if (st.latency) delete st.latency.__roundSeconds;
  const allLat = Object.values(st.latency || {}).flat();
  const perEvent = {};
  for (const [ev, arr] of Object.entries(st.latency || {})) {
    perEvent[ev] = { count: st.latencyCount[ev], p50: pct(arr, 50), p95: pct(arr, 95), p99: pct(arr, 99), max: pct(arr, 100) };
  }
  const errorsInLog = serverLog.filter((l) => l.includes("[error]"));
  const securityInLog = {};
  for (const l of serverLog) {
    const m = l.match(/\[security\] \{"event":"([^"]+)"/);
    if (m) securityInLog[m[1]] = (securityInLog[m[1]] || 0) + 1;
  }

  const report = {
    label: LABEL,
    config: { players: planned, rooms: rooms.length, perRoom: `${MIN}-${MAX}`, rampS: RAMP / 1000, durationS: DURATION / 1000, chaosPct: CHAOS, quitPct: QUIT, workers: WORKERS, maxRooms: MAX_ROOMS || "500 (default)", target: URL },
    wallSeconds: +wall.toFixed(0),
    connections: { ok: st.connectOk, failed: st.connectFail, errors: st.connectErrors },
    rooms: { stuckForGood: st.unfinishedCount || 0, started: st.roomsStarted, refusedServerFull: st.roomsFull, finishedClean: st.roomsFinishedClean, stalled45s: st.roomsStalled, createFailures: st.createFail, joinFailures: st.joinFail },
    gameplay: { roundsCompleted: st.roundsCompleted, roundLengthS: { p50: pct(roundSecs, 50), p90: pct(roundSecs, 90), max: pct(roundSecs, 100) }, actionsAccepted: st.acksOk, rejectedNormal: st.rejectedExpected, rejectedUnexpected: st.rejectedUnexpected, ackTimeouts: st.ackTimeouts, unexpectedDisconnects: st.unexpectedDisconnects, rejoinOk: st.rejoinOk, rejoinFail: st.rejoinFail, bootedForBalance: st.booted, quitForGood: st.quitters },
    latencyMs: { overall: { p50: pct(allLat, 50), p95: pct(allLat, 95), p99: pct(allLat, 99), max: pct(allLat, 100) }, perEvent },
    correctness: { violations: st.violations },
    payload: { avgRoomStateBytes: st.stateSampled ? Math.round(st.stateBytes / st.stateSampled) : null, roomStateMsgs: st.stateMsgs },
    server: metrics.length
      ? {
          peakCpuPct: peak("cpuPct"), avgCpuPctAtLoad: busyAvg("cpuPct"),
          peakRssMB: peak("rssMB"), peakHeapMB: peak("heapMB"), endHeapMB: metrics.at(-1).heapMB, endRooms: metrics.at(-1).rooms,
          loopP99msAtLoad: busyAvg("loopP99ms"), loopMaxMs: peak("loopMaxMs"),
          peakConnected: peak("connected"), peakRooms: peak("rooms"), peakStateMsgsPerSec: peak("stateMsgsPerSec"),
          errorLines: errorsInLog.length, sampleErrors: errorsInLog.slice(0, 5), securityEvents: securityInLog,
        }
      : "not measured (external target)",
    unfinishedRooms: st.unfinished || [],
    stalledSamples: st.stalledSamples || [],
    clientHealth: { botLoopP99ms: +(st.clientLoopP99ms / WORKERS || 0).toFixed(1), botLoopMaxMs: +(st.clientLoopMaxMs || 0).toFixed(1) },
  };
  fs.writeFileSync(path.join(resultsDir, `${LABEL}.json`), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
