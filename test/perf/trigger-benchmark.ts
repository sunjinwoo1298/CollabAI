import "dotenv/config";
import dotenv from "dotenv";
dotenv.config({ path: ".env.local" });

import { tasks, runs, auth } from "@trigger.dev/sdk";
import { prisma } from "../../lib/prisma";
import {
  calculateStats,
  formatStatsRow,
  getStatsTableHeader,
  MetricStats,
} from "./stats-helper";
import { planArchitectureChanges } from "../../lib/ai/gemini-planner";

export async function runTriggerBenchmark() {
  console.log("\n=======================================================");
  console.log("  Trigger.dev Background Agent & AI Workflow Benchmark ");
  console.log("=======================================================\n");

  const results: Record<string, MetricStats> = {};

  // Step 1: Scoped Public Token Generation Latency (10 iterations)
  console.log("[1] Benchmarking Trigger.dev Scoped Public Token Generation (10 samples)...");
  const tokenTimes: number[] = [];
  const testRunId = `run_bench_token_${Date.now()}`;

  for (let i = 0; i < 10; i++) {
    const start = performance.now();
    await auth.createPublicToken({
      scopes: {
        read: {
          runs: [testRunId],
        },
      },
    });
    tokenTimes.push(performance.now() - start);
  }
  results["Trigger.dev Public Token Minting"] = calculateStats(tokenTimes);

  // Step 2: Task Dispatch Latency (tasks.trigger)
  console.log("[2] Benchmarking Task Trigger Dispatch Latency (tasks.trigger)...");
  const testProjectId = `perf_trigger_proj_${Date.now()}`;
  const testUserId = `perf_trigger_user_${Date.now()}`;

  // Create temporary project in DB
  await prisma.project.create({
    data: {
      id: testProjectId,
      name: "Trigger Benchmark Project",
      ownerId: testUserId,
    },
  });

  const triggerTimes: number[] = [];
  const runIds: string[] = [];

  for (let i = 0; i < 3; i++) {
    const start = performance.now();
    const handle = await tasks.trigger("design-agent", {
      prompt: "Add a Redis cache and PostgreSQL database",
      roomId: testProjectId,
      projectId: testProjectId,
      userId: testUserId,
    });
    triggerTimes.push(performance.now() - start);
    runIds.push(handle.id);
  }
  results["tasks.trigger('design-agent')"] = calculateStats(triggerTimes);

  // Step 3: Run Polling Retrieval Latency (runs.retrieve)
  console.log("[3] Benchmarking Run Status Retrieval (runs.retrieve) (10 samples)...");
  const retrieveTimes: number[] = [];
  const activeRunId = runIds[0];

  for (let i = 0; i < 10; i++) {
    const start = performance.now();
    await runs.retrieve(activeRunId);
    retrieveTimes.push(performance.now() - start);
  }
  results["runs.retrieve(runId)"] = calculateStats(retrieveTimes);

  // Step 4: AI Planner Performance (Groq / Gemini) - Multi-sample distribution
  console.log("[4] Benchmarking AI Architecture Planner (3 distinct realistic topology prompts)...");
  const plannerTimes: number[] = [];

  const prompts = [
    {
      name: "Redis Cache Tier",
      context: {
        prompt: "Add a Redis caching layer between the API gateway and user service",
        existingNodes: [
          { id: "node-gw", type: "gateway" as const, label: "API Gateway", x: 100, y: 150, width: 220, height: 100 },
          { id: "node-svc", type: "service" as const, label: "User Service", x: 420, y: 150, width: 220, height: 100 },
        ],
        existingEdges: [{ id: "edge-1", source: "node-gw", target: "node-svc" }],
      },
    },
    {
      name: "Event-Driven SQS & Database",
      context: {
        prompt: "Add a message queue for async event ingestion and a Postgres database for persistence",
        existingNodes: [
          { id: "node-ingest", type: "service" as const, label: "Ingestion Worker", x: 100, y: 150, width: 220, height: 100 },
        ],
        existingEdges: [],
      },
    },
    {
      name: "AI & Vector Store Topology",
      context: {
        prompt: "Connect an AI embedding service and a vector storage engine behind the backend",
        existingNodes: [
          { id: "node-core", type: "service" as const, label: "Core API", x: 100, y: 150, width: 220, height: 100 },
        ],
        existingEdges: [],
      },
    },
  ];

  for (let pIdx = 0; pIdx < prompts.length; pIdx++) {
    const item = prompts[pIdx];
    try {
      console.log(`   [Sample ${pIdx + 1}/3] Planning: "${item.name}"...`);
      const planStart = performance.now();
      const plan = await planArchitectureChanges(item.context);
      const planDuration = performance.now() - planStart;
      plannerTimes.push(planDuration);
      console.log(`      ✅ Completed in ${planDuration.toFixed(1)}ms (${plan.operations.length} ops, summary: "${plan.summary.slice(0, 60)}...")`);
    } catch (err: any) {
      console.warn(`      ⚠️ Planner sample ${pIdx + 1} skipped or throttled: ${err.message}`);
    }
  }

  if (plannerTimes.length > 0) {
    results["AI Planner (Groq/Gemini Multi-Sample)"] = calculateStats(plannerTimes);
  }

  // Cleanup test DB records
  console.log("   Cleaning up test records...");
  await prisma.taskRun.deleteMany({ where: { projectId: testProjectId } });
  await prisma.project.delete({ where: { id: testProjectId } });

  // Print Summary Table
  console.log("\n" + getStatsTableHeader());
  for (const [name, stats] of Object.entries(results)) {
    console.log(formatStatsRow(name, stats));
  }
  console.log("---------------------------------------------------------------------------------------------------");

  return { results };
}

if (require.main === module) {
  runTriggerBenchmark()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error("Trigger benchmark error:", err);
      process.exit(1);
    })
    .finally(async () => {
      await (prisma as any)["$disconnect"]?.();
    });
}
