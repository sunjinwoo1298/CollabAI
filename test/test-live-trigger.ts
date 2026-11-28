import "dotenv/config";
import dotenv from "dotenv";
dotenv.config({ path: ".env.local" });

import { tasks, runs } from "@trigger.dev/sdk";
import { prisma } from "../lib/prisma";

async function testLiveTrigger() {
  console.log("=================================================");
  console.log(" Testing Live Trigger.dev Worker Execution       ");
  console.log("=================================================\n");

  // 1. Create or retrieve an existing project
  const testUserId = `user_trigger_test_${Date.now()}`;
  const testProjectId = `proj_trigger_${Date.now()}`;

  console.log(`[1] Creating test project in PostgreSQL (ID: ${testProjectId})...`);
  const project = await prisma.project.create({
    data: {
      id: testProjectId,
      name: "Trigger.dev Live Test Project",
      ownerId: testUserId,
    },
  });
  console.log(`✅ Project created: ${project.id}\n`);

  try {
    // 2. Trigger the task
    console.log(`[2] Triggering 'design-agent' task via tasks.trigger...`);
    const prompt = "Add a Redis cache and a PostgreSQL database for session management";
    const handle = await tasks.trigger("design-agent", {
      prompt,
      roomId: testProjectId,
      projectId: testProjectId,
      userId: testUserId,
    });

    console.log(`✅ Task successfully triggered!`);
    console.log(`   Run ID: ${handle.id}`);
    console.log(`   Waiting for local worker to execute run...\n`);

    // 3. Poll run status
    let status = "QUEUED";
    let attempts = 0;
    const maxAttempts = 35; // 35 seconds max wait

    while (attempts < maxAttempts) {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      attempts++;

      const runDetails = await runs.retrieve(handle.id);
      status = runDetails.status;
      console.log(`   [Poll ${attempts}/${maxAttempts}] Run status: ${status}`);

      if (status === "COMPLETED") {
        console.log("\n🎉 Run COMPLETED successfully!");
        console.log("   Output:", JSON.stringify(runDetails.output, null, 2));
        break;
      }

      if (status === "FAILED" || status === "CANCELED" || status === "CRASHED") {
        console.error(`\n❌ Run finished with error status: ${status}`);
        console.error("   Error details:", (runDetails as any).error || runDetails);
        throw new Error(`Run ended with status: ${status}`);
      }
    }

    if (status !== "COMPLETED") {
      throw new Error(`Timed out waiting for run to complete. Final status: ${status}`);
    }

    console.log("\n=================================================");
    console.log(" Trigger.dev is working properly! Everything PASSED ");
    console.log("=================================================\n");
  } finally {
    // 4. Cleanup
    console.log("[Cleanup] Removing test project and task records...");
    await prisma.taskRun.deleteMany({
      where: { projectId: testProjectId },
    });
    await prisma.project.delete({
      where: { id: testProjectId },
    });
    console.log("✅ Cleanup complete.");
  }
}

testLiveTrigger()
  .catch((err) => {
    console.error("❌ Live Trigger.dev test failed:", err.message);
    process.exit(1);
  })
  .finally(async () => {
    await (prisma as any)["$disconnect"]?.();
  });
