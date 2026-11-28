import "dotenv/config";
import dotenv from "dotenv";
dotenv.config({ path: ".env.local" });

import { prisma } from "../../lib/prisma";
import {
  calculateStats,
  formatStatsRow,
  getStatsTableHeader,
  MetricStats,
} from "./stats-helper";

const WEB_URL = process.env.NEXT_PUBLIC_APP_URL || "http://localhost:3000";

async function measureHttpRequest(
  url: string,
  options: RequestInit = {}
): Promise<{ status: number; duration: number; size: number }> {
  const start = performance.now();
  const res = await fetch(url, options);
  const buffer = await res.arrayBuffer();
  const duration = performance.now() - start;
  return {
    status: res.status,
    duration,
    size: buffer.byteLength,
  };
}

export async function runWebBenchmark() {
  console.log("\n=======================================================");
  console.log("  Next.js Web Server & Database Performance Suite      ");
  console.log("=======================================================\n");

  const results: Record<string, MetricStats> = {};

  // Step 1: Benchmark Home / Root SSR page latency (25 iterations)
  console.log("[1] Benchmarking Next.js Root Page (GET /) Latency (25 samples)...");
  const homeTimes: number[] = [];
  let lastHomeSize = 0;

  for (let i = 0; i < 25; i++) {
    const res = await measureHttpRequest(`${WEB_URL}/`);
    homeTimes.push(res.duration);
    lastHomeSize = res.size;
  }
  results["GET / (Root Page SSR)"] = calculateStats(homeTimes);
  console.log(`   Page payload size: ${(lastHomeSize / 1024).toFixed(1)} KB`);

  // Step 2: Benchmark API Route Auth Rejection Latency
  console.log("[2] Benchmarking API Auth Middleware Rejection Latency (25 samples)...");
  const wsAuthTimes: number[] = [];
  for (let i = 0; i < 25; i++) {
    const res = await measureHttpRequest(`${WEB_URL}/api/ws-auth`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ projectId: "perf-test" }),
    });
    wsAuthTimes.push(res.duration);
  }
  results["POST /api/ws-auth (Auth Reject)"] = calculateStats(wsAuthTimes);

  // Step 3: Benchmark Messages API Route Latency (25 samples)
  console.log("[3] Benchmarking Messages API Route Latency (25 samples)...");
  const msgTimes: number[] = [];
  for (let i = 0; i < 25; i++) {
    const res = await measureHttpRequest(`${WEB_URL}/api/projects/perf-test/messages`);
    msgTimes.push(res.duration);
  }
  results["GET /api/projects/:id/messages"] = calculateStats(msgTimes);

  // Step 4: Benchmark AI Design Task API Latency (25 samples)
  console.log("[4] Benchmarking AI Design Task Route Latency (25 samples)...");
  const aiTimes: number[] = [];
  for (let i = 0; i < 25; i++) {
    const res = await measureHttpRequest(`${WEB_URL}/api/ai/design?projectId=perf-test`);
    aiTimes.push(res.duration);
  }
  results["GET /api/ai/design (Status Query)"] = calculateStats(aiTimes);

  // Step 5: Concurrent HTTP Throughput Load Test (10 concurrent workers, 100 total requests)
  console.log("[5] Running Concurrent HTTP Load Test (10 concurrency, 100 requests to GET /)...");
  const TOTAL_HTTP_REQS = 100;
  const CONCURRENCY = 10;
  const concurrentHttpTimes: number[] = [];

  const loadStartTime = performance.now();
  let completed = 0;

  async function worker() {
    while (completed < TOTAL_HTTP_REQS) {
      completed++;
      const res = await measureHttpRequest(`${WEB_URL}/`);
      concurrentHttpTimes.push(res.duration);
    }
  }

  const workers = Array.from({ length: CONCURRENCY }, () => worker());
  await Promise.all(workers);

  const totalLoadTime = performance.now() - loadStartTime;
  const httpRps = (TOTAL_HTTP_REQS / (totalLoadTime / 1000)).toFixed(1);
  results["Concurrent GET / (Load Test)"] = calculateStats(concurrentHttpTimes);

  console.log(`   Completed ${TOTAL_HTTP_REQS} requests in ${totalLoadTime.toFixed(1)}ms`);
  console.log(`   Throughput: ${httpRps} requests/sec\n`);

  // Step 6: PostgreSQL / Prisma Database Query Latency Benchmarks
  console.log("[6] Benchmarking Prisma PostgreSQL Database Query Latency...");

  // Setup a test project and records
  const perfUserId = `perf_user_${Date.now()}`;
  const perfProjectId = `perf_proj_${Date.now()}`;

  const projCreateStart = performance.now();
  await prisma.project.create({
    data: {
      id: perfProjectId,
      name: "Performance Benchmark Project",
      ownerId: perfUserId,
    },
  });
  const projCreateTime = performance.now() - projCreateStart;
  console.log(`   Prisma Project Create: ${projCreateTime.toFixed(2)}ms`);

  // Create 20 chat messages for indexed query benchmark
  const chatInsertStart = performance.now();
  for (let m = 0; m < 20; m++) {
    await prisma.chatMessage.create({
      data: {
        id: `perf_msg_${m}_${Date.now()}`,
        projectId: perfProjectId,
        senderId: perfUserId,
        sender: "Perf Tester",
        role: "user",
        content: `Benchmark message ${m}`,
      },
    });
  }
  const chatInsertTime = performance.now() - chatInsertStart;
  console.log(`   Prisma 20 Chat Message Inserts: ${chatInsertTime.toFixed(2)}ms (avg: ${(chatInsertTime / 20).toFixed(2)}ms/insert)`);

  // Benchmark findUnique by ID (Primary Key) (25 samples)
  const pkQueryTimes: number[] = [];
  for (let i = 0; i < 25; i++) {
    const s = performance.now();
    await prisma.project.findUnique({
      where: { id: perfProjectId },
    });
    pkQueryTimes.push(performance.now() - s);
  }
  results["DB: Project.findUnique (PK)"] = calculateStats(pkQueryTimes);

  // Benchmark compound indexed query: chat messages by [projectId, createdAt] (25 samples)
  const chatQueryTimes: number[] = [];
  for (let i = 0; i < 25; i++) {
    const s = performance.now();
    await prisma.chatMessage.findMany({
      where: { projectId: perfProjectId },
      orderBy: { createdAt: "asc" },
      take: 50,
    });
    chatQueryTimes.push(performance.now() - s);
  }
  results["DB: ChatMessages (Compound Index)"] = calculateStats(chatQueryTimes);

  // Benchmark TaskRun unique indexed query by runId (25 samples)
  const taskRunId = `run_perf_${Date.now()}`;
  await prisma.taskRun.create({
    data: {
      runId: taskRunId,
      projectId: perfProjectId,
      userId: perfUserId,
    },
  });

  const taskRunQueryTimes: number[] = [];
  for (let i = 0; i < 25; i++) {
    const s = performance.now();
    await prisma.taskRun.findUnique({
      where: { runId: taskRunId },
    });
    taskRunQueryTimes.push(performance.now() - s);
  }
  results["DB: TaskRun.findUnique (runId)"] = calculateStats(taskRunQueryTimes);

  // Cleanup DB test data
  console.log("   Cleaning up benchmark database records...");
  await prisma.chatMessage.deleteMany({ where: { projectId: perfProjectId } });
  await prisma.taskRun.deleteMany({ where: { projectId: perfProjectId } });
  await prisma.project.delete({ where: { id: perfProjectId } });

  // Print Summary Table
  console.log("\n" + getStatsTableHeader());
  for (const [name, stats] of Object.entries(results)) {
    console.log(formatStatsRow(name, stats));
  }
  console.log("---------------------------------------------------------------------------------------------------");

  return {
    results,
    httpRps,
  };
}

if (require.main === module) {
  runWebBenchmark()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error("Web benchmark error:", err);
      process.exit(1);
    })
    .finally(async () => {
      await (prisma as any)["$disconnect"]?.();
    });
}
