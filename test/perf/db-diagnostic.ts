import "dotenv/config";
import dotenv from "dotenv";
dotenv.config({ path: ".env.local" });

import net from "net";
import tls from "tls";
import { Pool } from "pg";
import { prisma } from "../../lib/prisma";
import { calculateStats, formatStatsRow, getStatsTableHeader } from "./stats-helper";

async function measureTcpTlsHandshake(host: string, port: number): Promise<{ tcpMs: number; tlsMs: number }> {
  const start = performance.now();

  return new Promise((resolve, reject) => {
    let tcpConnectedAt = 0;
    const socket = net.createConnection({ host, port }, () => {
      tcpConnectedAt = performance.now();
      const tlsSocket = tls.connect(
        {
          socket,
          servername: host,
          rejectUnauthorized: false,
        },
        () => {
          const tlsConnectedAt = performance.now();
          const tcpMs = tcpConnectedAt - start;
          const tlsMs = tlsConnectedAt - tcpConnectedAt;
          tlsSocket.destroy();
          resolve({ tcpMs, tlsMs });
        }
      );

      tlsSocket.on("error", (err) => {
        socket.destroy();
        reject(err);
      });
    });

    socket.on("error", reject);
  });
}

export async function runDatabaseDiagnostic() {
  console.log("\n=======================================================");
  console.log("  Prisma & PostgreSQL Latency Diagnostic Suite        ");
  console.log("=======================================================\n");

  const databaseUrl = process.env.DATABASE_URL || "";
  if (!databaseUrl) {
    throw new Error("DATABASE_URL not set in environment");
  }

  const url = new URL(databaseUrl.replace(/^postgres:/, "http:"));
  const host = url.hostname;
  const port = parseInt(url.port || "5432", 10);

  console.log(`[Target Database] Host: ${host}, Port: ${port}`);
  console.log(`   Host lookup info: Remote Prisma Data Platform Pooler\n`);

  // 1. Raw TCP & TLS Handshake Latency (WAN Network RTT)
  console.log("[1] Measuring Raw Network TCP & TLS Connection Latency (5 samples)...");
  const tcpSamples: number[] = [];
  const tlsSamples: number[] = [];

  for (let i = 0; i < 5; i++) {
    try {
      const { tcpMs, tlsMs } = await measureTcpTlsHandshake(host, port);
      tcpSamples.push(tcpMs);
      tlsSamples.push(tlsMs);
    } catch (err: any) {
      console.warn("   Handshake measurement failed:", err.message);
    }
  }

  const tcpStats = calculateStats(tcpSamples);
  const tlsStats = calculateStats(tlsSamples);
  console.log(`   TCP Syn/Ack RTT:  ${tcpStats.p50}ms (min: ${tcpStats.min}ms, max: ${tcpStats.max}ms)`);
  console.log(`   TLS Handshake:    ${tlsStats.p50}ms (min: ${tlsStats.min}ms, max: ${tlsStats.max}ms)`);
  console.log(`   Total Network Transport: ${(tcpStats.p50 + tlsStats.p50).toFixed(2)}ms\n`);

  // 2. Raw pg.Pool vs Query Execution Time (EXPLAIN ANALYZE)
  console.log("[2] Measuring PostgreSQL Server Execution Time via EXPLAIN ANALYZE...");
  const rawPool = new Pool({ connectionString: databaseUrl, max: 2 });
  const client = await rawPool.connect();

  const serverExecTimes: number[] = [];
  const queryRoundTripTimes: number[] = [];

  for (let i = 0; i < 10; i++) {
    const start = performance.now();
    const result = await client.query(
      `EXPLAIN (ANALYZE, FORMAT JSON) SELECT * FROM "ChatMessage" WHERE "projectId" = 'nonexistent' ORDER BY "createdAt" ASC LIMIT 50;`
    );
    const rtt = performance.now() - start;
    queryRoundTripTimes.push(rtt);

    try {
      const plan = result.rows[0]["QUERY PLAN"][0];
      const actualExecTimeMs = plan["Execution Time"];
      serverExecTimes.push(actualExecTimeMs);
    } catch {
      // fallback
    }
  }

  client.release();
  await rawPool.end();

  const rttStats = calculateStats(queryRoundTripTimes);
  const execStats = calculateStats(serverExecTimes);

  console.log(`   Total Query Round-Trip (Client -> DB -> Client): ${rttStats.p50}ms (p95: ${rttStats.p95}ms)`);
  console.log(`   Actual Postgres Engine Execution Time:           ${execStats.p50}ms (p95: ${execStats.p95}ms)`);
  console.log(
    `   Network & Pooler Overhead Fraction:              ${(
      ((rttStats.p50 - execStats.p50) / rttStats.p50) *
      100
    ).toFixed(1)}%\n`
  );

  // 3. Prisma Client Layer Overhead
  console.log("[3] Measuring Prisma Client Serialization & Model Mapping Overhead...");
  const prismaQueryTimes: number[] = [];

  for (let i = 0; i < 10; i++) {
    const start = performance.now();
    await prisma.chatMessage.findMany({
      where: { projectId: "nonexistent" },
      orderBy: { createdAt: "asc" },
      take: 50,
    });
    prismaQueryTimes.push(performance.now() - start);
  }
  const prismaStats = calculateStats(prismaQueryTimes);
  console.log(`   Prisma Client findMany Total Duration: ${prismaStats.p50}ms`);
  console.log(`   Prisma Client Mapping Overhead:        ${(prismaStats.p50 - rttStats.p50).toFixed(2)}ms\n`);

  console.log("---------------------------------------------------------------------------------------------------");
  console.log("LATENCY DECOMPOSITION SUMMARY:");
  console.log(`1. Raw Network Transport (WAN RTT):          ~${tcpStats.p50.toFixed(1)}ms (${((tcpStats.p50 / prismaStats.p50) * 100).toFixed(1)}%)`);
  console.log(`2. Cloud Pooler / Gateway Processing:        ~${(rttStats.p50 - tcpStats.p50 - execStats.p50).toFixed(1)}ms`);
  console.log(`3. PostgreSQL Database Engine Query:         ~${execStats.p50.toFixed(3)}ms (${((execStats.p50 / prismaStats.p50) * 100).toFixed(2)}%)`);
  console.log(`4. Prisma Client Serialization & Parsing:    ~${(prismaStats.p50 - rttStats.p50).toFixed(1)}ms`);
  console.log("---------------------------------------------------------------------------------------------------\n");

  return {
    tcpStats,
    tlsStats,
    rttStats,
    execStats,
    prismaStats,
  };
}

if (require.main === module) {
  runDatabaseDiagnostic()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error("Diagnostic error:", err);
      process.exit(1);
    })
    .finally(async () => {
      await (prisma as any)["$disconnect"]?.();
    });
}
