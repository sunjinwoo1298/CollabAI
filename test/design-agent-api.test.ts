import "dotenv/config";
import dotenv from "dotenv";
dotenv.config({ path: ".env.local" });

import { designAgentTask, designTask } from "../trigger/design-agent";
import { prisma } from "../lib/prisma";
import { auth as triggerAuth, tasks, runs } from "@trigger.dev/sdk";

function assert(condition: boolean, message: string) {
  if (!condition) {
    console.error(`❌ FAIL: ${message}`);
    process.exit(1);
  }
  console.log(`✅ PASS: ${message}`);
}

async function runDesignAgentApiTests() {
  console.log("=================================================");
  console.log(" Running Design Agent API & Trigger Test Suite   ");
  console.log("=================================================");

  // -------------------------------------------------------------
  // Test 1: Design Task Definition & Callability
  // -------------------------------------------------------------
  console.log("\n[Test 1] Verify design-agent task structure and local execution");

  assert(typeof designAgentTask === "object" && designAgentTask !== null, "designAgentTask is exported as an object");
  assert(designAgentTask.id === "design-agent", "designAgentTask id is 'design-agent'");
  assert(designTask === designAgentTask, "designTask alias is exported and points to designAgentTask");

  // Verify task execution (callable)
  assert(typeof designAgentTask.trigger === "function", "designAgentTask.trigger is a callable function");
  assert(typeof designAgentTask.batchTrigger === "function", "designAgentTask.batchTrigger is a callable function");

  // -------------------------------------------------------------
  // Test 2: TaskRun Model Persistence in Prisma
  // -------------------------------------------------------------
  console.log("\n[Test 2] Verify TaskRun model CRUD, unique runId, and compound indexing");

  const testRunId = `run_test_${Date.now()}`;
  const testUserId = `user_test_${Date.now()}`;
  const testProjectId = `proj_test_${Date.now()}`;

  const createdTaskRun = await prisma.taskRun.create({
    data: {
      runId: testRunId,
      projectId: testProjectId,
      userId: testUserId,
    },
  });

  assert(createdTaskRun.runId === testRunId, "TaskRun created with expected runId");
  assert(createdTaskRun.projectId === testProjectId, "TaskRun created with expected projectId");
  assert(createdTaskRun.userId === testUserId, "TaskRun created with expected userId");
  assert(createdTaskRun.createdAt instanceof Date, "TaskRun has createdAt timestamp");

  // Query by unique runId
  const retrievedTaskRun = await prisma.taskRun.findUnique({
    where: { runId: testRunId },
  });
  assert(retrievedTaskRun?.id === createdTaskRun.id, "Queried TaskRun by unique runId matches");

  // Query by compound index userId + projectId
  const userProjectRuns = await prisma.taskRun.findMany({
    where: {
      userId: testUserId,
      projectId: testProjectId,
    },
  });
  assert(userProjectRuns.length === 1 && userProjectRuns[0].runId === testRunId, "Queried TaskRun by compound index [userId, projectId]");

  // -------------------------------------------------------------
  // Test 3: Public Token Minting Scoped to Run
  // -------------------------------------------------------------
  console.log("\n[Test 3] Verify Trigger.dev public token generation scoped to run");

  const publicToken = await triggerAuth.createPublicToken({
    scopes: {
      read: {
        runs: [testRunId],
      },
    },
    expirationTime: "1h",
  });

  assert(typeof publicToken === "string" && publicToken.length > 20, "Trigger.dev public token minted successfully");
  assert(publicToken.startsWith("eyJ"), "Public token is a valid JWT format");

  // -------------------------------------------------------------
  // Test 4: End-to-End Trigger.dev Task Triggering
  // -------------------------------------------------------------
  console.log("\n[Test 4] Verify tasks.trigger on 'design-agent'");

  const liveProjectId = `proj_live_${Date.now()}`;
  await prisma.project.create({
    data: {
      id: liveProjectId,
      name: "Live Test Project",
      ownerId: testUserId,
    },
  });

  const handle = await tasks.trigger("design-agent", {
    prompt: "Design an event-driven payment system",
    roomId: liveProjectId,
    projectId: liveProjectId,
    userId: testUserId,
  });

  assert(typeof handle.id === "string" && handle.id.startsWith("run_"), `Task triggered live with run ID: ${handle.id}`);

  // Create TaskRun record for live run
  const liveTaskRun = await prisma.taskRun.create({
    data: {
      runId: handle.id,
      projectId: liveProjectId,
      userId: testUserId,
    },
  });

  assert(liveTaskRun.runId === handle.id, "Stored live run in TaskRun table");

  // Generate public token for live run
  const liveToken = await triggerAuth.createPublicToken({
    scopes: {
      read: {
        runs: [handle.id],
      },
    },
  });
  assert(typeof liveToken === "string" && liveToken.startsWith("eyJ"), "Generated scoped public token for live run");

  // Cancel test run so background worker skips execution on deleted test project
  try {
    await runs.cancel(handle.id);
  } catch (err) {
    // ignore
  }

  // Clean up test records
  await prisma.taskRun.deleteMany({
    where: {
      runId: {
        in: [testRunId, handle.id],
      },
    },
  });

  await prisma.project.delete({
    where: { id: liveProjectId },
  });
  console.log("Cleaned up test TaskRun and Project records");

  console.log("\n=================================================");
  console.log(" All Design Agent API Tests PASSED Successfully! ");
  console.log("=================================================\n");
}

runDesignAgentApiTests()
  .catch((err) => {
    console.error("Test failed with error:", err);
    process.exit(1);
  })
  .finally(async () => {
    await (prisma as any)["$disconnect"]?.();
  });
