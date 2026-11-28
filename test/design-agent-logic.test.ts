import "dotenv/config";
import dotenv from "dotenv";
dotenv.config({ path: ".env.local" });

import * as Y from "yjs";
import * as syncProtocol from "y-protocols/sync";
import * as awarenessProtocol from "y-protocols/awareness";
import * as encoding from "lib0/encoding";
import * as decoding from "lib0/decoding";
import { CanvasNode, CanvasEdge } from "../types/canvas";
import {
  DesignPlanSchema,
  validateDesignPlan,
  DesignPlan,
  ALLOWED_NODE_TYPES,
} from "../lib/ai/design-schema";
import {
  takeCanvasSnapshot,
  applyDesignPlan,
} from "../lib/ai/canvas-mutator";
import { planArchitectureChanges } from "../lib/ai/gemini-planner";
import { designAgentTask, runDesignAgent } from "../trigger/design-agent";
import { prisma } from "../lib/prisma";

function assert(condition: boolean, message: string) {
  if (!condition) {
    console.error(`❌ FAIL: ${message}`);
    process.exit(1);
  }
  console.log(`✅ PASS: ${message}`);
}

async function runDesignAgentLogicTests() {
  console.log("=================================================");
  console.log(" Running AI Design Agent Logic & Concurrency Test");
  console.log("=================================================");

  // -------------------------------------------------------------
  // Test 1: Task Payload & Invariant Validation
  // -------------------------------------------------------------
  console.log("\n[Test 1] Task payload validation & project-room invariant");

  try {
    await runDesignAgent(
      { prompt: "", roomId: "room_1", projectId: "room_1" },
      { ctx: { run: { id: "test_run" } } as any }
    );
    assert(false, "Should reject empty prompt");
  } catch (err: any) {
    assert(err.message.includes("prompt"), "Rejects empty prompt");
  }

  try {
    await runDesignAgent(
      { prompt: "Add cache", roomId: "room_1", projectId: "room_2" },
      { ctx: { run: { id: "test_run" } } as any }
    );
    assert(false, "Should reject mismatched roomId and projectId");
  } catch (err: any) {
    assert(
      err.message.includes("Invariant violation"),
      "Enforces project-room 1:1 invariant"
    );
  }

  // -------------------------------------------------------------
  // Test 2: Gemini Structured Plan Generation (Mocked Planner)
  // -------------------------------------------------------------
  console.log("\n[Test 2] Gemini structured plan generation with mocked planner");

  const mockPlan: DesignPlan = {
    summary: "Add Redis cache between API Gateway and Backend Service",
    operations: [
      {
        type: "add_node",
        id: "node-cache-redis",
        nodeType: "cache",
        label: "Redis Cache",
        sublabel: "In-Memory Store",
        description: "Caches frequent API query responses",
        position: { x: 500, y: 150 },
        status: "active",
        tech: "Redis 7.2",
      },
      {
        type: "add_edge",
        id: "e-gateway-to-cache",
        source: "node-gateway-1",
        target: "node-cache-redis",
        sourceHandle: "source-right",
        targetHandle: "target-left",
        label: "Cache query",
        animated: true,
      },
      {
        type: "add_edge",
        id: "e-cache-to-service",
        source: "node-cache-redis",
        target: "node-service-1",
        sourceHandle: "source-right",
        targetHandle: "target-left",
        label: "Cache miss",
        animated: true,
      },
    ],
  };

  const generatedPlan = await planArchitectureChanges(
    {
      prompt: "Add a Redis cache between API gateway and backend service",
      existingNodes: [
        {
          id: "node-gateway-1",
          type: "gateway",
          label: "API Gateway",
          x: 200,
          y: 150,
          width: 220,
          height: 100,
        },
        {
          id: "node-service-1",
          type: "service",
          label: "Backend Service",
          x: 800,
          y: 150,
          width: 220,
          height: 100,
        },
      ],
      existingEdges: [],
    },
    {
      customGeneratePlan: async () => mockPlan,
    }
  );

  assert(generatedPlan.summary.length > 0, "Generated plan has non-empty summary");
  assert(generatedPlan.operations.length === 3, "Plan contains 3 operations");
  assert(
    generatedPlan.operations[0].type === "add_node" &&
      generatedPlan.operations[0].id === "node-cache-redis",
    "First operation adds Redis cache node"
  );

  // -------------------------------------------------------------
  // Test 3: Schema Rejection of Malformed Model Output
  // -------------------------------------------------------------
  console.log("\n[Test 3] Rejection of malformed model output");

  const malformedPlanMissingSummary = {
    operations: [],
  };
  assert(
    !DesignPlanSchema.safeParse(malformedPlanMissingSummary).success,
    "Rejects plan missing summary"
  );

  const malformedInvalidNodeType = {
    summary: "Add invalid node",
    operations: [
      {
        type: "add_node",
        id: "node-invalid",
        nodeType: "quantum-cluster",
        label: "Quantum",
        position: { x: 100, y: 100 },
      },
    ],
  };
  assert(
    !DesignPlanSchema.safeParse(malformedInvalidNodeType).success,
    "Rejects unsupported node type"
  );

  // -------------------------------------------------------------
  // Test 4: Semantic Validation of Allowed Node Types, Handles & Edge References
  // -------------------------------------------------------------
  console.log("\n[Test 4] Semantic validation of node archetypes and edge endpoints");

  assert(
    ALLOWED_NODE_TYPES.includes("service") &&
      ALLOWED_NODE_TYPES.includes("database") &&
      ALLOWED_NODE_TYPES.includes("cache") &&
      ALLOWED_NODE_TYPES.includes("queue") &&
      ALLOWED_NODE_TYPES.includes("gateway") &&
      ALLOWED_NODE_TYPES.includes("storage") &&
      ALLOWED_NODE_TYPES.includes("client") &&
      ALLOWED_NODE_TYPES.includes("custom"),
    "All 8 standard system archetypes are allowed"
  );

  // Valid plan validation against existing nodes
  const validationResult = validateDesignPlan(
    mockPlan,
    new Set(["node-gateway-1", "node-service-1"]),
    new Set()
  );
  assert(validationResult.valid, "Valid plan passes semantic validation");

  // Plan with dangling edge reference
  const danglingEdgePlan: DesignPlan = {
    summary: "Connect to nonexistent node",
    operations: [
      {
        type: "add_edge",
        id: "e-dangling",
        source: "node-gateway-1",
        target: "node-nonexistent",
      },
    ],
  };
  const danglingResult = validateDesignPlan(
    danglingEdgePlan,
    new Set(["node-gateway-1"]),
    new Set()
  );
  assert(!danglingResult.valid, "Rejects edge pointing to nonexistent target");
  assert(
    danglingResult.errors.some((e) => e.includes("node-nonexistent")),
    "Identifies missing endpoint"
  );

  // Self-referencing edge rejection
  const selfEdgePlan: DesignPlan = {
    summary: "Self loop",
    operations: [
      {
        type: "add_edge",
        id: "e-loop",
        source: "node-gateway-1",
        target: "node-gateway-1",
      },
    ],
  };
  const selfResult = validateDesignPlan(
    selfEdgePlan,
    new Set(["node-gateway-1"]),
    new Set()
  );
  assert(!selfResult.valid, "Rejects self-referencing edge");

  // -------------------------------------------------------------
  // Test 5: Three-Phase Transaction: Add, Move, Resize, Update, Delete & Edges
  // -------------------------------------------------------------
  console.log("\n[Test 5] Three-Phase Transaction: Add, Move, Resize, Update, Delete");

  const doc = new Y.Doc();
  const nodesMap = doc.getMap("nodes");
  const edgesMap = doc.getMap("edges");

  // Initial nodes
  const initialNode1: CanvasNode = {
    id: "node-svc-1",
    type: "system",
    position: { x: 100, y: 100 },
    data: {
      label: "Legacy Service",
      sublabel: "v1.0",
      nodeType: "service",
      status: "idle",
    },
  };
  const initialNode2: CanvasNode = {
    id: "node-db-1",
    type: "system",
    position: { x: 400, y: 100 },
    data: {
      label: "User DB",
      sublabel: "Postgres",
      nodeType: "database",
      status: "active",
    },
  };
  const initialEdge1: CanvasEdge = {
    id: "e-svc-to-db",
    source: "node-svc-1",
    target: "node-db-1",
  };

  nodesMap.set(initialNode1.id, initialNode1);
  nodesMap.set(initialNode2.id, initialNode2);
  edgesMap.set(initialEdge1.id, initialEdge1);

  // Phase 1: Snapshot
  const snapshot = takeCanvasSnapshot(nodesMap, edgesMap);
  assert(snapshot.nodes.size === 2, "Snapshot captured 2 initial nodes");
  assert(snapshot.edges.size === 1, "Snapshot captured 1 initial edge");

  // Phase 2: Plan
  const plan: DesignPlan = {
    summary: "Refactor architecture",
    operations: [
      {
        type: "add_node",
        id: "node-queue-1",
        nodeType: "queue",
        label: "Event Queue",
        sublabel: "Kafka",
        position: { x: 250, y: 250 },
      },
      {
        type: "update_node",
        id: "node-svc-1",
        label: "Modern Service",
        sublabel: "v2.0",
        status: "active",
      },
      {
        type: "resize_node",
        id: "node-svc-1",
        width: 260,
        height: 120,
      },
      {
        type: "add_edge",
        id: "e-svc-to-queue",
        source: "node-svc-1",
        target: "node-queue-1",
      },
      {
        type: "delete_node",
        id: "node-db-1",
      },
    ],
  };

  // Phase 3: Validate & Apply
  const applyResult = applyDesignPlan({
    doc,
    nodesMap,
    edgesMap,
    plan,
    snapshot,
    runId: "run_refactor_001",
  });

  assert(applyResult.appliedCount === 5, "All 5 operations applied successfully");
  assert(applyResult.skippedCount === 0, "0 operations skipped");

  // Verify node addition
  assert(nodesMap.has("node-queue-1"), "Queue node added");
  // Verify node update
  const updatedSvc = nodesMap.get("node-svc-1") as CanvasNode;
  assert(updatedSvc.data.label === "Modern Service", "Service node label updated");
  assert(updatedSvc.data.status === "active", "Service node status updated");
  // Verify node resize
  assert(
    (updatedSvc.style as any)?.width === 260 && (updatedSvc.style as any)?.height === 120,
    "Service node dimensions resized"
  );
  // Verify node deletion
  assert(!nodesMap.has("node-db-1"), "Database node deleted");
  // Verify cascading edge deletion
  assert(!edgesMap.has("e-svc-to-db"), "Attached edge cascade deleted when DB node was removed");
  // Verify new edge
  assert(edgesMap.has("e-svc-to-queue"), "New edge connecting service to queue created");

  // -------------------------------------------------------------
  // Test 6: Idempotent Application After a Task Retry
  // -------------------------------------------------------------
  console.log("\n[Test 6] Idempotency: retry with same runId does not duplicate operations");

  const retryResult = applyDesignPlan({
    doc,
    nodesMap,
    edgesMap,
    plan,
    snapshot,
    runId: "run_refactor_001",
  });

  assert(retryResult.runAlreadyApplied, "Detected task retry via existing runId");
  assert(retryResult.appliedCount === 0, "No duplicate mutations applied on retry");
  assert(nodesMap.size === 2, "Canvas node count unchanged after retry");

  // -------------------------------------------------------------
  // Test 7: Concurrency: Handling Missing or Concurrently Deleted Targets
  // -------------------------------------------------------------
  console.log("\n[Test 7] Concurrency: target node deleted during planning is skipped safely");

  const snapshot2 = takeCanvasSnapshot(nodesMap, edgesMap);
  // Human deletes queue node concurrently
  nodesMap.delete("node-queue-1");

  const concurrentPlan: DesignPlan = {
    summary: "Update deleted queue",
    operations: [
      {
        type: "update_node",
        id: "node-queue-1",
        label: "Should Be Skipped",
      },
    ],
  };

  const concurrentResult = applyDesignPlan({
    doc,
    nodesMap,
    edgesMap,
    plan: concurrentPlan,
    snapshot: snapshot2,
    runId: "run_concurrent_del",
  });

  assert(concurrentResult.skippedCount === 1, "Skipped mutation on deleted target");
  assert(
    concurrentResult.skippedDetails[0].reason.includes("deleted during planning"),
    "Recorded informative skip reason"
  );

  // -------------------------------------------------------------
  // Test 8: Relative Movement Offsets & Preserving Human Canvas Edits
  // -------------------------------------------------------------
  console.log("\n[Test 8] Concurrency: relative movement offset preserves human drags during planning");

  // Node at (100, 100) at snapshot time
  const snapNode = nodesMap.get("node-svc-1") as CanvasNode;
  const snapshotBeforeHuman = takeCanvasSnapshot(nodesMap, edgesMap);

  // Human drags Node from (100, 100) to (120, 110) while Gemini is planning
  nodesMap.set("node-svc-1", {
    ...snapNode,
    position: { x: snapNode.position.x + 20, y: snapNode.position.y + 10 },
  });

  // Gemini planned to move Node by +50 in x based on the snapshot (target: x = snapX + 50, y = snapY)
  const movePlan: DesignPlan = {
    summary: "Move service right",
    operations: [
      {
        type: "move_node",
        id: "node-svc-1",
        position: {
          x: snapshotBeforeHuman.nodes.get("node-svc-1")!.position.x + 50,
          y: snapshotBeforeHuman.nodes.get("node-svc-1")!.position.y,
        },
      },
    ],
  };

  applyDesignPlan({
    doc,
    nodesMap,
    edgesMap,
    plan: movePlan,
    snapshot: snapshotBeforeHuman,
    runId: "run_relative_move",
  });

  const finalNode = nodesMap.get("node-svc-1") as CanvasNode;
  // Node position should be human edit (120, 110) + delta (50, 0) = (170, 110)
  assert(
    finalNode.position.x === snapNode.position.x + 20 + 50,
    `X position accurately applied relative offset (${finalNode.position.x} === ${snapNode.position.x + 70})`
  );
  assert(
    finalNode.position.y === snapNode.position.y + 10,
    `Y position preserved human drag (${finalNode.position.y} === ${snapNode.position.y + 10})`
  );

  // -------------------------------------------------------------
  // Test 9: Real-time Multi-Client Synchronization of AI Mutations
  // -------------------------------------------------------------
  console.log("\n[Test 9] Multi-client CRDT synchronization of AI operations");

  const docClientA = new Y.Doc();
  const docClientB = new Y.Doc();

  // Exchange updates between Client A and Client B
  docClientA.on("update", (update) => {
    Y.applyUpdate(docClientB, update);
  });
  docClientB.on("update", (update) => {
    Y.applyUpdate(docClientA, update);
  });

  const snapA = takeCanvasSnapshot(
    docClientA.getMap("nodes"),
    docClientA.getMap("edges")
  );

  const syncPlan: DesignPlan = {
    summary: "Create gateway and service",
    operations: [
      {
        type: "add_node",
        id: "node-gw-shared",
        nodeType: "gateway",
        label: "Shared Gateway",
        position: { x: 100, y: 150 },
      },
      {
        type: "add_node",
        id: "node-svc-shared",
        nodeType: "service",
        label: "Shared Service",
        position: { x: 400, y: 150 },
      },
      {
        type: "add_edge",
        id: "e-shared-gw-svc",
        source: "node-gw-shared",
        target: "node-svc-shared",
      },
    ],
  };

  applyDesignPlan({
    doc: docClientA,
    nodesMap: docClientA.getMap("nodes"),
    edgesMap: docClientA.getMap("edges"),
    plan: syncPlan,
    snapshot: snapA,
    runId: "run_sync_multi_client",
  });

  const nodesB = docClientB.getMap("nodes");
  const edgesB = docClientB.getMap("edges");

  assert(nodesB.has("node-gw-shared"), "Client B received node-gw-shared via CRDT sync");
  assert(nodesB.has("node-svc-shared"), "Client B received node-svc-shared via CRDT sync");
  assert(edgesB.has("e-shared-gw-svc"), "Client B received edge via CRDT sync");

  // -------------------------------------------------------------
  // Test 10: AI Presence Lifecycle, Thinking State, and Cleanup
  // -------------------------------------------------------------
  console.log("\n[Test 10] AI presence lifecycle: thinking status, cursor, and cleanup");

  const awarenessA = new awarenessProtocol.Awareness(docClientA);
  const awarenessB = new awarenessProtocol.Awareness(docClientB);

  awarenessA.on("update", ({ added, updated, removed }: any) => {
    const changed = added.concat(updated, removed);
    const update = awarenessProtocol.encodeAwarenessUpdate(awarenessA, changed);
    awarenessProtocol.applyAwarenessUpdate(awarenessB, update, "peer");
  });

  // Set AI thinking state
  awarenessA.setLocalStateField("user", {
    userId: "ai-agent",
    name: "AI Architect",
    avatar: "",
    color: "#8B5CF6",
  });
  awarenessA.setLocalStateField("presence", {
    cursor: { x: 350, y: 200 },
    isThinking: true,
    statusMessage: "Planning architecture changes...",
    runId: "run_presence_test",
  });

  // Client B reads awareness
  const statesB = awarenessB.getStates();
  let aiStateOnB: any = null;
  statesB.forEach((state) => {
    if (state?.user?.userId === "ai-agent") {
      aiStateOnB = state;
    }
  });

  assert(aiStateOnB !== null, "Client B received AI agent awareness");
  assert(aiStateOnB.presence?.isThinking === true, "AI agent isThinking is true on Client B");
  assert(
    aiStateOnB.presence?.statusMessage === "Planning architecture changes...",
    "AI agent status message matches on Client B"
  );
  assert(aiStateOnB.presence?.cursor?.x === 350, "AI agent cursor coordinate received on Client B");

  // Cleanup presence
  awarenessA.setLocalStateField("presence", {
    cursor: null,
    isThinking: false,
    statusMessage: "Design updated successfully",
    runId: "run_presence_test",
  });

  const finalAiStateOnB = awarenessB.getStates().get(awarenessA.clientID);
  assert(finalAiStateOnB?.presence?.isThinking === false, "Thinking state cleared on Client B");
  assert(finalAiStateOnB?.presence?.cursor === null, "Cursor cleared on Client B");

  // -------------------------------------------------------------
  // Test 11: End-to-End designAgentTask Execution
  // -------------------------------------------------------------
  console.log("\n[Test 11] End-to-end designAgentTask execution with mock planner");

  // Create temporary test project in PostgreSQL for task execution
  const testProjectId = `test_proj_${Date.now()}`;
  const testUserId = `test_user_${Date.now()}`;

  await prisma.project.create({
    data: {
      id: testProjectId,
      name: "E2E Test Project",
      ownerId: testUserId,
    },
  });

  try {
    const taskOutput = await runDesignAgent(
      {
        prompt: "Design a microservice payment gateway",
        roomId: testProjectId,
        projectId: testProjectId,
        userId: testUserId,
        plannerOptions: {
          customGeneratePlan: async () => ({
            summary: "Payment microservice with database",
            operations: [
              {
                type: "add_node",
                id: "node-pay-svc",
                nodeType: "service",
                label: "Payment Service",
                position: { x: 200, y: 150 },
              },
              {
                type: "add_node",
                id: "node-pay-db",
                nodeType: "database",
                label: "Payment DB",
                position: { x: 500, y: 150 },
              },
              {
                type: "add_edge",
                id: "e-pay-to-db",
                source: "node-pay-svc",
                target: "node-pay-db",
              },
            ],
          }),
        },
      },
      { ctx: { run: { id: `run_e2e_${Date.now()}` } } as any }
    );

    assert(taskOutput.success === true, "Task completed with success: true");
    assert(taskOutput.appliedCount === 3, "Task applied exactly 3 operations");
    assert(taskOutput.skippedCount === 0, "Task skipped 0 operations");
    assert(taskOutput.projectId === testProjectId, "Task output matches projectId");
    assert(typeof taskOutput.completedAt === "string", "Task output has completedAt timestamp");
  } finally {
    await prisma.project.delete({
      where: { id: testProjectId },
    });
  }

  // Teardown Docs
  doc.destroy();
  docClientA.destroy();
  docClientB.destroy();
  awarenessA.destroy();
  awarenessB.destroy();

  console.log("\n=================================================");
  console.log(" All AI Design Agent Logic Tests PASSED! 🎉     ");
  console.log("=================================================\n");
}

runDesignAgentLogicTests()
  .catch((err) => {
    console.error("Test failed with error:", err);
    process.exit(1);
  })
  .finally(async () => {
    await (prisma as any)["$disconnect"]?.();
  });
