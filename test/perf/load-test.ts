/**
 * End-to-end load test for the WebSocket server: real connections, real room
 * tokens, and edits measured from one client until each peer receives them.
 *
 * Start the server first (npm run ws:dev), then: npm run bench:load
 * Clients and timer run in one process, so latency includes client-side work.
 */
import "dotenv/config";
import dotenv from "dotenv";
dotenv.config({ path: ".env.local" });

import { execSync } from "child_process";
import { monitorEventLoopDelay } from "perf_hooks";
import WebSocket from "ws";
import * as Y from "yjs";
import { WebsocketProvider } from "y-websocket";
import { signRoomToken } from "../../lib/room-jwt";
import { calculateStats } from "./stats-helper";

const WS_URL = process.env.WS_URL || "ws://localhost:1234";
const HTTP_URL = WS_URL.replace(/^ws/, "http");
const SCALES = (process.env.LOAD_CLIENTS || "10,50,100,200,500").split(",").map(Number);
const ROOM_SIZE = 10;
const EDITS_PER_SECOND = 2; // per client
const DURATION_SECONDS = Number(process.env.LOAD_SECONDS || 20);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function token(room: string, user: string, expiresInSeconds?: number) {
  return signRoomToken(
    { sub: user, projectId: room, roomId: room, role: "collaborator", userMeta: { userId: user, name: user, avatar: "", color: "#3B82F6" } },
    expiresInSeconds
  );
}

function connect(room: string, user: string, broadcastChannel = false) {
  const doc = new Y.Doc();
  const started = performance.now();
  const provider = new WebsocketProvider(WS_URL, room, doc, {
    WebSocketPolyfill: WebSocket as any,
    params: { token: token(room, user) },
    // Without this, clients in one process sync directly and bypass the server
    disableBc: !broadcastChannel,
  });
  const synced = new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Sync timeout: ${user}`)), 20000);
    provider.once("sync", () => {
      clearTimeout(timer);
      resolve(performance.now() - started);
    });
  });
  return { doc, provider, synced };
}

type Client = ReturnType<typeof connect>;
const close = (clients: Client[]) => clients.forEach((c) => (c.provider.destroy(), c.doc.destroy()));

function isRejected(url: string) {
  return new Promise<boolean>((resolve) => {
    const ws = new WebSocket(url);
    ws.on("open", () => (ws.close(), resolve(false)));
    ws.on("error", () => resolve(true));
  });
}

async function securityChecks() {
  console.log("\nSecurity and correctness checks");
  const checks: [string, boolean][] = [
    ["rejects missing token", await isRejected(`${WS_URL}/room-a`)],
    ["rejects forged token", await isRejected(`${WS_URL}/room-a?token=${token("room-a", "u").slice(0, -4)}AAAA`)],
    ["rejects token for another room", await isRejected(`${WS_URL}/room-b?token=${token("room-a", "u")}`)],
    ["rejects expired token", await isRejected(`${WS_URL}/room-a?token=${token("room-a", "u", -10)}`)],
  ];

  const first = connect("late-join", "first");
  await first.synced;
  for (let i = 0; i < 100; i++) first.doc.getMap("nodes").set(`n${i}`, { i });
  await sleep(500);
  const late = connect("late-join", "late");
  const other = connect("other-room", "other");
  await Promise.all([late.synced, other.synced]);
  await sleep(500);
  checks.push(["late joiner receives existing canvas", late.doc.getMap("nodes").size === 100]);
  checks.push(["rooms are isolated", other.doc.getMap("nodes").size === 0]);

  // Concurrent edits to the same node must end in the same value everywhere
  first.doc.getMap("nodes").set("shared", "from-first");
  late.doc.getMap("nodes").set("shared", "from-late");
  await sleep(500);
  checks.push(["conflicting edits converge", first.doc.getMap("nodes").get("shared") === late.doc.getMap("nodes").get("shared")]);
  close([first, late, other]);

  for (const [name, ok] of checks) console.log(`  ${ok ? "PASS" : "FAIL"} ${name}`);
  return checks.every(([, ok]) => ok);
}

function serverMemoryMb(): number | null {
  const pid = process.env.WS_SERVER_PID;
  if (!pid || process.platform !== "win32") return null;
  const line = execSync(`tasklist /fi "PID eq ${pid}" /fo csv /nh`).toString();
  const kb = line.split('","')[4]?.replace(/\D/g, "");
  return kb ? Math.round(Number(kb) / 1024) : null;
}

async function loadScenario(total: number) {
  const run = `${Date.now()}-${total}`;
  const clients: Client[] = [];
  // Connect in batches, as users would not all arrive in the same millisecond
  for (let i = 0; i < total; i += 50) {
    const batch = Array.from({ length: Math.min(50, total - i) }, (_, j) =>
      connect(`load-${run}-${Math.floor((i + j) / ROOM_SIZE)}`, `user-${i + j}`)
    );
    clients.push(...batch);
    await Promise.all(batch.map((c) => c.synced));
  }
  const joinTimes = await Promise.all(clients.map((c) => c.synced));

  const latencies: number[] = [];
  clients.forEach((c) => {
    const map = c.doc.getMap<{ sentAt: number }>("nodes");
    map.observe((event, transaction) => {
      if (transaction.local) return;
      event.keysChanged.forEach((key) => latencies.push(performance.now() - map.get(key)!.sentAt));
    });
  });

  const loopDelay = monitorEventLoopDelay({ resolution: 10 });
  loopDelay.enable();
  let sent = 0;
  const interval = 1000 / EDITS_PER_SECOND;
  const end = performance.now() + DURATION_SECONDS * 1000;
  await Promise.all(
    clients.map(async (c, i) => {
      await sleep((i / total) * interval); // spread clients over the interval
      for (let next = performance.now(); next < end; next += interval) {
        await sleep(Math.max(0, next - performance.now()));
        c.doc.getMap("nodes").set(`node-${i}`, { x: sent, y: i, sentAt: performance.now() });
        sent++;
      }
    })
  );
  const memory = serverMemoryMb();
  await sleep(3000); // let in-flight messages arrive
  loopDelay.disable();

  const peers = clients.map((_, i) => {
    const roomStart = Math.floor(i / ROOM_SIZE) * ROOM_SIZE;
    return Math.min(ROOM_SIZE, total - roomStart) - 1;
  });
  // Every client sends the same number of edits
  const expected = peers.reduce((sum, p) => sum + p * (sent / total), 0);

  let converged = true;
  for (let i = 0; i < total; i += ROOM_SIZE) {
    const states = clients.slice(i, i + ROOM_SIZE).map((c) => JSON.stringify(Object.entries(c.doc.getMap("nodes").toJSON()).sort()));
    converged &&= states.every((s) => s === states[0]);
  }
  close(clients);
  await sleep(1000);

  const l = calculateStats(latencies);
  return {
    clients: total,
    rooms: Math.ceil(total / ROOM_SIZE),
    joinP95ms: calculateStats(joinTimes).p95,
    editsPerSec: Math.round(sent / DURATION_SECONDS),
    deliveriesPerSec: Math.round(latencies.length / DURATION_SECONDS),
    deliveredPct: Number(((latencies.length / expected) * 100).toFixed(2)),
    p50ms: l.p50,
    p95ms: l.p95,
    p99ms: l.p99,
    converged,
    serverMB: memory,
    testerLagP99ms: Number((loopDelay.percentile(99) / 1e6).toFixed(1)),
  };
}

async function main() {
  await fetch(`${HTTP_URL}/health`); // fail early if the server is not running
  const secure = await securityChecks();

  console.log(`\nLoad test: rooms of ${ROOM_SIZE}, ${EDITS_PER_SECOND} edits/s per client, ${DURATION_SECONDS}s per step`);
  const rows = [];
  for (const total of SCALES) {
    rows.push(await loadScenario(total));
    console.log(JSON.stringify(rows[rows.length - 1]));
  }
  console.table(rows);
  process.exit(secure && rows.every((r) => r.converged) ? 0 : 1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
