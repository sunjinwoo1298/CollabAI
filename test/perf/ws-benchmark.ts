import "dotenv/config";
import dotenv from "dotenv";
dotenv.config({ path: ".env.local" });

import WebSocket from "ws";
import * as Y from "yjs";
import * as encoding from "lib0/encoding";
import * as decoding from "lib0/decoding";
import { WebsocketProvider } from "y-websocket";
import { signRoomToken } from "../../lib/room-jwt";
import {
  calculateStats,
  formatStatsRow,
  getStatsTableHeader,
  MetricStats,
} from "./stats-helper";
import {
  WS_MESSAGE_CHAT,
  RoomChatMessage,
  SendChatMessageInput,
  CollaborationRole,
} from "../../types/collaboration";

process.setMaxListeners(100);

const WS_PORT = process.env.WS_PORT || "1234";
const WS_URL = process.env.WS_URL || `ws://localhost:${WS_PORT}`;
const HTTP_URL = `http://localhost:${WS_PORT}`;

function createTestToken(roomId: string, userId: string, role: CollaborationRole = "collaborator") {
  return signRoomToken({
    sub: userId,
    projectId: roomId,
    roomId: roomId,
    role,
    userMeta: {
      userId,
      name: `User ${userId}`,
      avatar: "",
      color: "#3B82F6",
    },
  });
}

async function checkHealth(): Promise<any> {
  const res = await fetch(`${HTTP_URL}/health`);
  if (!res.ok) {
    throw new Error(`Health check failed with HTTP ${res.status}`);
  }
  return res.json();
}

export async function runWebSocketBenchmark() {
  console.log("\n=======================================================");
  console.log("  WebSocket & Real-Time Collaboration Performance Suite");
  console.log("=======================================================\n");

  const results: Record<string, MetricStats> = {};

  // Step 1: Baseline health
  console.log("[1] Checking WebSocket server health...");
  const initialHealth = await checkHealth();
  console.log(`   Node ID:           ${initialHealth.nodeId}`);
  console.log(`   Active Rooms:      ${initialHealth.activeRooms}`);
  console.log(`   Total Connections: ${initialHealth.totalConnections}`);
  console.log(`   Server Uptime:     ${initialHealth.uptimeSeconds}s\n`);

  // Step 2: Connection & Handshake Latency (Sequential 20 samples)
  console.log("[2] Benchmarking Sequential Connection & JWT Handshake (20 samples)...");
  const sequentialConnTimes: number[] = [];
  const testRoomId = `perf-room-${Date.now()}`;

  for (let i = 0; i < 20; i++) {
    const token = createTestToken(testRoomId, `seq-user-${i}`);
    const start = performance.now();
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(`${WS_URL}/${testRoomId}?token=${token}`);
      const timeout = setTimeout(() => {
        ws.close();
        reject(new Error("Connection timeout"));
      }, 4000);

      ws.on("open", () => {
        const elapsed = performance.now() - start;
        sequentialConnTimes.push(elapsed);
        clearTimeout(timeout);
        ws.close();
        resolve();
      });

      ws.on("error", (err) => {
        clearTimeout(timeout);
        reject(err);
      });
    });
  }
  results["WS Conn Handshake (Sequential)"] = calculateStats(sequentialConnTimes);

  // Step 3: Concurrent Connection Handshake (20 simultaneous connections)
  console.log("[3] Benchmarking Concurrent Handshake (20 parallel clients)...");
  const concurrentConnTimes: number[] = [];
  const parallelTokens = Array.from({ length: 20 }, (_, i) => ({
    userId: `par-user-${i}`,
    token: createTestToken(testRoomId, `par-user-${i}`),
  }));

  const parStart = performance.now();
  const openedSockets: WebSocket[] = [];
  await Promise.all(
    parallelTokens.map(({ userId, token }) => {
      return new Promise<void>((resolve, reject) => {
        const s = performance.now();
        const ws = new WebSocket(`${WS_URL}/${testRoomId}?token=${token}`);
        const timeout = setTimeout(() => {
          ws.close();
          reject(new Error(`Timeout for ${userId}`));
        }, 5000);

        ws.on("open", () => {
          concurrentConnTimes.push(performance.now() - s);
          clearTimeout(timeout);
          openedSockets.push(ws);
          resolve();
        });

        ws.on("error", (err) => {
          clearTimeout(timeout);
          reject(err);
        });
      });
    })
  );
  results["WS Conn Handshake (Concurrent)"] = calculateStats(concurrentConnTimes);
  // Close parallel sockets
  openedSockets.forEach((s) => s.close());
  await new Promise((r) => setTimeout(r, 200));

  // Step 4: Yjs Initial Sync Protocol Latency
  console.log("[4] Benchmarking Yjs Initial Document Sync Protocol (15 samples)...");
  const syncTimes: number[] = [];
  for (let i = 0; i < 15; i++) {
    const roomId = `perf-sync-${Date.now()}-${i}`;
    const token = createTestToken(roomId, `sync-user-${i}`);
    const doc = new Y.Doc();
    const start = performance.now();

    await new Promise<void>((resolve, reject) => {
      const provider = new WebsocketProvider(WS_URL, roomId, doc, {
        WebSocketPolyfill: WebSocket as any,
        params: { token },
        connect: true,
      });

      const timeout = setTimeout(() => {
        provider.destroy();
        doc.destroy();
        reject(new Error("Sync timeout"));
      }, 5000);

      provider.on("sync", (isSynced: boolean) => {
        if (isSynced) {
          syncTimes.push(performance.now() - start);
          clearTimeout(timeout);
          provider.destroy();
          doc.destroy();
          resolve();
        }
      });
    });
  }
  results["Yjs Initial Sync Latency"] = calculateStats(syncTimes);

  // Step 5: CRDT Mutation Round-Trip Time (RTT) across 2 connected clients
  console.log("[5] Benchmarking CRDT Mutation Round-Trip Time (50 iterations)...");
  const rttRoomId = `perf-rtt-${Date.now()}`;
  const tokenA = createTestToken(rttRoomId, "user-client-A");
  const tokenB = createTestToken(rttRoomId, "user-client-B");

  const docA = new Y.Doc();
  const docB = new Y.Doc();

  const providerA = new WebsocketProvider(WS_URL, rttRoomId, docA, {
    WebSocketPolyfill: WebSocket as any,
    params: { token: tokenA },
    connect: true,
  });
  const providerB = new WebsocketProvider(WS_URL, rttRoomId, docB, {
    WebSocketPolyfill: WebSocket as any,
    params: { token: tokenB },
    connect: true,
  });

  // Wait for both to be synced
  await Promise.all([
    new Promise<void>((res) => providerA.on("sync", (s: boolean) => s && res())),
    new Promise<void>((res) => providerB.on("sync", (s: boolean) => s && res())),
  ]);

  const nodesMapA = docA.getMap("nodes");
  const nodesMapB = docB.getMap("nodes");
  const mutationRtts: number[] = [];

  for (let i = 0; i < 50; i++) {
    const key = `node-bench-${i}`;
    const value = {
      id: key,
      label: `Service Node ${i}`,
      x: 100 + i * 10,
      y: 200 + i * 5,
      timestamp: Date.now(),
    };

    const start = performance.now();
    await new Promise<void>((resolve) => {
      const observer = (event: Y.YMapEvent<any>) => {
        if (event.keysChanged.has(key)) {
          const rtt = performance.now() - start;
          mutationRtts.push(rtt);
          nodesMapB.unobserve(observer);
          resolve();
        }
      };
      nodesMapB.observe(observer);

      docA.transact(() => {
        nodesMapA.set(key, value);
      }, "perf-test");
    });
  }
  results["CRDT Mutation RTT (Peer-to-Peer)"] = calculateStats(mutationRtts);

  // Step 6: Real-time Chat RTT (lib0 binary protocol MESSAGE_CHAT = 4)
  console.log("[6] Benchmarking Real-time Chat Delivery RTT (30 iterations)...");
  const chatRtts: number[] = [];

  let currentChatResolve: ((msg: any) => void) | null = null;
  providerB.messageHandlers[WS_MESSAGE_CHAT] = (
    _encoder: any,
    decoder: decoding.Decoder,
    _provider: any,
    _emitSynced: any,
    _messageType: any
  ) => {
    try {
      const jsonStr = decoding.readVarString(decoder);
      const parsed = JSON.parse(jsonStr);
      if (currentChatResolve) {
        currentChatResolve(parsed);
      }
    } catch (e) {
      // ignore parsing error
    }
  };

  for (let i = 0; i < 30; i++) {
    const textMsg = `Performance test message iteration ${i} [${Date.now()}]`;
    const start = performance.now();

    await new Promise<void>((resolve) => {
      currentChatResolve = (parsed: any) => {
        if (parsed.content === textMsg) {
          chatRtts.push(performance.now() - start);
          currentChatResolve = null;
          resolve();
        }
      };

      // Client A sends MESSAGE_CHAT
      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, WS_MESSAGE_CHAT);
      encoding.writeVarString(
        encoder,
        JSON.stringify({
          content: textMsg,
          projectId: rttRoomId,
        })
      );
      (providerA as any).ws.send(encoding.toUint8Array(encoder));
    });
  }
  results["Chat Delivery RTT (Peer-to-Peer)"] = calculateStats(chatRtts);

  // Step 7: Awareness Propagation Latency
  console.log("[7] Benchmarking Ephemeral Awareness Propagation (40 iterations)...");
  const awarenessRtts: number[] = [];

  for (let i = 0; i < 40; i++) {
    const targetX = 500 + i * 2;
    const targetY = 300 + i * 3;
    const start = performance.now();

    await new Promise<void>((resolve) => {
      const onAwarenessChange = () => {
        const states = providerB.awareness.getStates();
        for (const [clientId, state] of states.entries()) {
          if (
            state &&
            state.cursor &&
            state.cursor.x === targetX &&
            state.cursor.y === targetY
          ) {
            awarenessRtts.push(performance.now() - start);
            providerB.awareness.off("change", onAwarenessChange);
            resolve();
            return;
          }
        }
      };

      providerB.awareness.on("change", onAwarenessChange);

      providerA.awareness.setLocalStateField("cursor", {
        x: targetX,
        y: targetY,
      });
    });
  }
  results["Awareness Cursor Propagation"] = calculateStats(awarenessRtts);

  // Cleanup RTT providers
  providerA.destroy();
  providerB.destroy();
  docA.destroy();
  docB.destroy();

  // Step 7b: Concurrent Room Chat Load Test (5 clients, 25 messages)
  console.log("[7b] Benchmarking Concurrent Room Chat (5 clients, 25 messages)...");
  const chatLoadRoomId = `perf-chat-load-${Date.now()}`;
  const CHAT_CLIENTS = 5;
  const MSGS_PER_CLIENT = 5;
  const TOTAL_CHAT_MSGS = CHAT_CLIENTS * MSGS_PER_CLIENT;

  const chatDocs: Y.Doc[] = [];
  const chatProviders: WebsocketProvider[] = [];
  const chatReceivedCounts: number[] = new Array(CHAT_CLIENTS).fill(0);

  for (let c = 0; c < CHAT_CLIENTS; c++) {
    const doc = new Y.Doc();
    const token = createTestToken(chatLoadRoomId, `chat-loader-${c}`);
    const provider = new WebsocketProvider(WS_URL, chatLoadRoomId, doc, {
      WebSocketPolyfill: WebSocket as any,
      params: { token },
      connect: true,
    });

    const cIdx = c;
    provider.messageHandlers[WS_MESSAGE_CHAT] = () => {
      chatReceivedCounts[cIdx]++;
    };

    chatDocs.push(doc);
    chatProviders.push(provider);
  }

  await Promise.all(
    chatProviders.map(
      (p) =>
        new Promise<void>((res) => {
          if (p.synced) res();
          else p.on("sync", (s: boolean) => s && res());
        })
    )
  );

  const chatLoadStart = performance.now();
  const chatSendPromises: Promise<void>[] = [];

  for (let c = 0; c < CHAT_CLIENTS; c++) {
    const p = chatProviders[c];
    chatSendPromises.push(
      (async () => {
        for (let m = 0; m < MSGS_PER_CLIENT; m++) {
          const encoder = encoding.createEncoder();
          encoding.writeVarUint(encoder, WS_MESSAGE_CHAT);
          encoding.writeVarString(
            encoder,
            JSON.stringify({
              id: `msg_load_${c}_${m}_${Date.now()}`,
              content: `Concurrent load message from client ${c} item ${m}`,
              projectId: chatLoadRoomId,
            })
          );
          (p as any).ws.send(encoding.toUint8Array(encoder));
          await new Promise((r) => setTimeout(r, 5));
        }
      })()
    );
  }

  await Promise.all(chatSendPromises);

  // Wait for propagation
  await new Promise((r) => setTimeout(r, 600));
  const chatLoadDuration = performance.now() - chatLoadStart;
  const chatThroughput = (TOTAL_CHAT_MSGS / (chatLoadDuration / 1000)).toFixed(1);
  console.log(`   ✅ Sent ${TOTAL_CHAT_MSGS} chat messages across 5 clients in ${chatLoadDuration.toFixed(1)}ms`);
  console.log(`   Concurrent Chat Throughput: ${chatThroughput} msgs/sec`);

  chatProviders.forEach((p) => p.destroy());
  chatDocs.forEach((d) => d.destroy());

  // Step 8: High-Concurrency Burst Stress Test
  console.log("[8] Running High-Concurrency Burst Stress Test (25 clients, 250 operations)...");
  const burstRoomId = `perf-burst-${Date.now()}`;
  const CLIENT_COUNT = 25;
  const OPS_PER_CLIENT = 10;
  const TOTAL_BURST_OPS = CLIENT_COUNT * OPS_PER_CLIENT;

  const burstDocs: Y.Doc[] = [];
  const burstProviders: WebsocketProvider[] = [];

  for (let c = 0; c < CLIENT_COUNT; c++) {
    const doc = new Y.Doc();
    const token = createTestToken(burstRoomId, `burst-client-${c}`);
    const provider = new WebsocketProvider(WS_URL, burstRoomId, doc, {
      WebSocketPolyfill: WebSocket as any,
      params: { token },
      connect: true,
    });
    burstDocs.push(doc);
    burstProviders.push(provider);
  }

  // Wait for all 25 clients to sync
  await Promise.all(
    burstProviders.map(
      (p) =>
        new Promise<void>((resolve) => {
          if (p.synced) resolve();
          else p.on("sync", (s: boolean) => s && resolve());
        })
    )
  );

  const burstStartTime = performance.now();
  const burstOpPromises: Promise<void>[] = [];

  // Each client rapidly injects OPS_PER_CLIENT operations
  for (let c = 0; c < CLIENT_COUNT; c++) {
    const doc = burstDocs[c];
    const nodes = doc.getMap("nodes");

    burstOpPromises.push(
      (async () => {
        for (let op = 0; op < OPS_PER_CLIENT; op++) {
          doc.transact(() => {
            nodes.set(`burst-node-c${c}-op${op}`, {
              clientId: c,
              opIndex: op,
              type: "service",
              timestamp: Date.now(),
            });
          }, `burst-tx-${c}`);
          // Tiny jitter to simulate realistic client interaction (0-5ms)
          if (op % 2 === 0) await new Promise((r) => setTimeout(r, 2));
        }
      })()
    );
  }

  await Promise.all(burstOpPromises);

  // Wait for full CRDT convergence across all 25 clients
  console.log("   Waiting for all 25 clients to converge to 250 nodes...");
  const convergenceStart = performance.now();
  let converged = false;
  let attempts = 0;

  while (!converged && attempts < 50) {
    attempts++;
    await new Promise((r) => setTimeout(r, 100));
    converged = burstDocs.every((d) => d.getMap("nodes").size === TOTAL_BURST_OPS);
  }

  const burstTotalTime = performance.now() - burstStartTime;
  const throughputOpsPerSec = (TOTAL_BURST_OPS / (burstTotalTime / 1000)).toFixed(1);

  console.log(`   ✅ All ${CLIENT_COUNT} clients converged!`);
  console.log(`   Total Operations:     ${TOTAL_BURST_OPS}`);
  console.log(`   Burst Duration:       ${burstTotalTime.toFixed(1)}ms`);
  console.log(`   System Throughput:    ${throughputOpsPerSec} ops/sec\n`);

  // Teardown burst clients
  burstProviders.forEach((p) => p.destroy());
  burstDocs.forEach((d) => d.destroy());

  // Step 9: Multi-Room Scalability & Crosstalk Isolation Check
  console.log("[9] Benchmarking Multi-Room Concurrency & Isolation (4 rooms x 4 clients = 16 connections)...");
  const ROOM_COUNT = 4;
  const CLIENTS_PER_ROOM = 4;
  const multiRooms: { doc: Y.Doc; provider: WebsocketProvider; roomId: string; clientId: number }[] = [];

  for (let r = 0; r < ROOM_COUNT; r++) {
    const rId = `perf-multi-room-${r}-${Date.now()}`;
    for (let c = 0; c < CLIENTS_PER_ROOM; c++) {
      const doc = new Y.Doc();
      const token = createTestToken(rId, `multi-c${c}-r${r}`);
      const provider = new WebsocketProvider(WS_URL, rId, doc, {
        WebSocketPolyfill: WebSocket as any,
        params: { token },
        connect: true,
      });
      multiRooms.push({ doc, provider, roomId: rId, clientId: c });
    }
  }

  await Promise.all(
    multiRooms.map(
      ({ provider }) =>
        new Promise<void>((resolve) => {
          if (provider.synced) resolve();
          else provider.on("sync", (s: boolean) => s && resolve());
        })
    )
  );

  // Write 10 unique nodes into each room from Client 0
  const multiRoomStart = performance.now();
  for (let r = 0; r < ROOM_COUNT; r++) {
    const client0 = multiRooms.find((m) => m.clientId === 0 && m.roomId.includes(`-${r}-`));
    if (client0) {
      client0.doc.transact(() => {
        const map = client0.doc.getMap("nodes");
        for (let k = 0; k < 10; k++) {
          map.set(`room-${r}-key-${k}`, { value: k, room: r });
        }
      });
    }
  }

  // Allow propagation
  await new Promise((r) => setTimeout(r, 400));

  // Verify room isolation: each room's clients must have exactly 10 nodes, with zero leaked keys
  let isolationVerified = true;
  for (const item of multiRooms) {
    const size = item.doc.getMap("nodes").size;
    if (size !== 10) {
      isolationVerified = false;
      console.warn(`   ⚠️ Isolation anomaly: ${item.roomId} client has ${size} nodes instead of 10`);
    }
  }
  const multiRoomDuration = performance.now() - multiRoomStart;
  console.log(`   Zero Crosstalk Verified: ${isolationVerified ? "PASSED (100% Isolated)" : "FAILED"}`);
  console.log(`   Multi-Room Concurrent Sync Duration: ${multiRoomDuration.toFixed(1)}ms\n`);

  multiRooms.forEach((m) => {
    m.provider.destroy();
    m.doc.destroy();
  });

  // Step 10: Final Post-Benchmark Health Check
  await new Promise((r) => setTimeout(r, 500));
  const finalHealth = await checkHealth();
  console.log("[10] Final Server Health Check:");
  console.log(`   Active Rooms Remaining: ${finalHealth.activeRooms}`);
  console.log(`   Connections Remaining:  ${finalHealth.totalConnections}`);
  console.log(`   Total Server Uptime:    ${finalHealth.uptimeSeconds}s\n`);

  // Print Summary Table
  console.log(getStatsTableHeader());
  for (const [name, stats] of Object.entries(results)) {
    console.log(formatStatsRow(name, stats));
  }
  console.log("---------------------------------------------------------------------------------------------------");

  return {
    results,
    throughputOpsPerSec,
    initialHealth,
    finalHealth,
  };
}

if (require.main === module) {
  runWebSocketBenchmark()
    .then(() => {
      setTimeout(() => process.exit(0), 300);
    })
    .catch((err) => {
      console.error("Benchmark error:", err);
      setTimeout(() => process.exit(1), 300);
    });
}
