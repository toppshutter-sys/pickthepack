# Load test

Boots the real server locally and plays full games with bot players in many rooms at once.

```bash
cd server
npm install
npm run loadtest -- --players 1000 --duration 120 --ramp 30
```

Each bot is its own Socket.io connection that only reacts to its own `room-state`, like a phone would. Bots create and join rooms, knock, flip, place targets, recast, ready up, and deal the next hand, with 200–1500 ms of think time between moves. Some drop their connection and rejoin with their seat token, and the rest leave when the test ends.

| Option | Default | What it does |
|---|---|---|
| `--players N` | 100 | Total simulated players |
| `--min` / `--max` | 2 / 6 | Players per room (picked at random in that range) |
| `--duration S` | 90 | Seconds of play after ramp-up |
| `--ramp S` | 20 | Seconds over which rooms are brought in |
| `--chaos P` | 5 | % of players who drop their connection and rejoin 2–8 s later |
| `--quit P` | 0 | % of players who close the app mid-game and never come back |
| `--maxRooms N` | 500 (server default) | Raises the server's room cap for this run only |
| `--workers N` | 1 | Number of bot processes (add more on a machine with spare cores) |
| `--url URL` | local | Test a running server instead. **Don't aim this at the live site with more than ~100 players.** Render bills bandwidth and the free instance has 0.1 CPU. |
| `--label NAME` | `p<players>` | Name of the results file |

The report prints to the console and is saved to `loadtest/results/<label>.json`, with server samples every 2 s in `<label>.metrics.jsonl`.

**What it checks:** connection failures, ack latency per event (p50/p95/p99), unexpected server errors, timeouts, rejoin success, tables that freeze (no move for 45 s) or never finish, and correctness on every update. That means no cross-room leaks, no visible opponent cards mid-round, no duplicate cards, money that adds up (paid = won + pot), and no negative balances.

**How the server is measured:** `metrics-hook.js` is preloaded with `node -r` and doesn't change server code. It samples CPU, memory, event-loop delay, rooms, connections, and room-state messages per second. Event-loop numbers include a ~10 ms floor from the monitor's resolution.

**Per-IP limits:** each room gets its own fake `X-Forwarded-For` address so the server's per-IP limits treat rooms like separate households. That header is only trusted on a local run. On Render, Cloudflare's `CF-Connecting-IP` takes priority.
