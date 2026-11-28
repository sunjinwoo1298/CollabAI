import "dotenv/config";
import dotenv from "dotenv";
dotenv.config({ path: ".env.local" });

import { runWebSocketBenchmark } from "./ws-benchmark";
import { runCrdtBenchmark } from "./crdt-benchmark";
import { runWebBenchmark } from "./web-benchmark";
import { runTriggerBenchmark } from "./trigger-benchmark";
import { prisma } from "../../lib/prisma";

async function main() {
  console.log("========================================================================");
  console.log("🚀 COLLABORATOR AI - FULL END-TO-END PERFORMANCE BENCHMARK SUITE");
  console.log("   Measuring Real-Time WebSocket, CRDT Scaling, Web API, & AI Workflows");
  console.log("========================================================================\n");

  const startTime = performance.now();

  // 1. WebSocket Benchmark
  console.log(">>> [PHASE 1/4] Running WebSocket Collaboration & Concurrency Benchmark...");
  const wsResults = await runWebSocketBenchmark();

  // 2. CRDT Scaling Benchmark
  console.log("\n>>> [PHASE 2/4] Running Yjs CRDT Scaling & Mutation Benchmark...");
  const crdtResults = await runCrdtBenchmark();

  // 3. Web Server & Database Benchmark
  console.log("\n>>> [PHASE 3/4] Running Next.js Web Server & Database Benchmark...");
  const webResults = await runWebBenchmark();

  // 4. Trigger.dev & AI Agent Benchmark
  console.log("\n>>> [PHASE 4/4] Running Trigger.dev Background Agent & AI Workflow Benchmark...");
  const triggerResults = await runTriggerBenchmark();

  const totalSuiteDuration = ((performance.now() - startTime) / 1000).toFixed(1);

  console.log("\n========================================================================");
  console.log(`🎉 ALL BENCHMARKS COMPLETED IN ${totalSuiteDuration}s!`);
  console.log("========================================================================");
}

main()
  .then(() => {
    setTimeout(() => process.exit(0), 400);
  })
  .catch((err) => {
    console.error("FATAL ERROR in benchmark runner:", err);
    setTimeout(() => process.exit(1), 400);
  })
  .finally(async () => {
    await (prisma as any)["$disconnect"]?.();
  });
