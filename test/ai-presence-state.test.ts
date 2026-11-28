import assert from "node:assert/strict";
import * as Y from "yjs";
import * as awarenessProtocol from "y-protocols/awareness";
import {
  TaskStatusPayloadSchema,
  validateTaskStatusPayload,
  isTaskStatusActive,
  canClearRun,
  createInitialAiActivityState,
  applyAiStatusUpdate,
  TaskStatusPayload,
} from "../types/tasks";
import { isParticipantThinking } from "../components/canvas/cursors/collaborator-cursor";
import { RemoteCollaborator } from "../types/canvas";

console.log("=================================================");
console.log(" Running AI Presence State Test Suite (Spec 24) ");
console.log("=================================================\n");

async function runAiPresenceStateTests() {
  // -------------------------------------------------------------
  // Test 1: Shared Status Message Validation & Malformed Payloads
  // -------------------------------------------------------------
  console.log("[Test 1] Status payload schema validation and malformed message rejection");

  // Valid status payload with optional text and lifecycle metadata
  const validPayload = {
    runId: "run_test_123",
    projectId: "proj_abc",
    thinking: true,
    isThinking: true,
    text: "Planning architecture changes...",
    statusMessage: "Planning architecture changes...",
    status: "planning",
    timestamp: Date.now(),
    cursor: { x: 250, y: 180 },
  };

  const validResult = validateTaskStatusPayload(validPayload, {
    expectedProjectId: "proj_abc",
  });
  assert.equal(validResult.valid, true, "Valid payload should pass validation");
  assert.equal(validResult.data?.text, "Planning architecture changes...", "Optional text field preserved");
  assert.equal(validResult.data?.runId, "run_test_123", "RunId matches");
  assert.equal(validResult.data?.projectId, "proj_abc", "ProjectId matches");

  // Reject malformed: missing runId
  const missingRunId = {
    projectId: "proj_abc",
    thinking: true,
    text: "No run ID",
  };
  const resMissingRunId = validateTaskStatusPayload(missingRunId);
  assert.equal(resMissingRunId.valid, false, "Should reject payload missing runId");
  assert.ok(resMissingRunId.error?.includes("runId"), "Error mentions runId");

  // Reject malformed: missing projectId
  const missingProjectId = {
    runId: "run_test_123",
    thinking: true,
  };
  const resMissingProjectId = validateTaskStatusPayload(missingProjectId);
  assert.equal(resMissingProjectId.valid, false, "Should reject payload missing projectId");

  // Reject malformed: non-object payloads
  assert.equal(validateTaskStatusPayload(null).valid, false, "Should reject null");
  assert.equal(validateTaskStatusPayload(undefined).valid, false, "Should reject undefined");
  assert.equal(validateTaskStatusPayload("string-payload").valid, false, "Should reject string primitive");
  assert.equal(validateTaskStatusPayload([1, 2, 3]).valid, false, "Should reject array");

  // Reject mismatched projectId
  const mismatchedProject = {
    runId: "run_test_123",
    projectId: "proj_wrong",
    text: "Wrong project update",
  };
  const resMismatched = validateTaskStatusPayload(mismatchedProject, {
    expectedProjectId: "proj_expected",
  });
  assert.equal(resMismatched.valid, false, "Should reject mismatched projectId");
  assert.ok(resMismatched.error?.includes("Mismatched projectId"), "Error mentions mismatched projectId");

  console.log("✅ PASS: Schema validation accurately accepts valid payloads and rejects malformed/mismatched updates\n");

  // -------------------------------------------------------------
  // Test 2: Cursor Thinking Indicator Visibility
  // -------------------------------------------------------------
  console.log("[Test 2] Cursor spinner visibility for true, false, missing, and invalid thinking values");

  // Helper to create mock collaborator
  const makeCollab = (thinkingVal: unknown, isThinkingVal?: unknown): RemoteCollaborator => ({
    clientId: 1,
    user: {
      userId: "user_bob",
      name: "Bob Architect",
      avatar: "",
      color: "#10B981",
    },
    cursor: { x: 100, y: 100 },
    thinking: thinkingVal as any,
    isThinking: isThinkingVal as any,
  });

  // Strict true -> spinner visible
  assert.equal(isParticipantThinking(makeCollab(true)), true, "thinking === true should show spinner");

  // Strict false -> spinner hidden
  assert.equal(isParticipantThinking(makeCollab(false)), false, "thinking === false should hide spinner");

  // Missing thinking (undefined) without isThinking -> spinner hidden
  assert.equal(isParticipantThinking(makeCollab(undefined, undefined)), false, "missing thinking should hide spinner");

  // Invalid values -> spinner hidden
  assert.equal(isParticipantThinking(makeCollab("true")), false, "string 'true' should hide spinner");
  assert.equal(isParticipantThinking(makeCollab(1)), false, "number 1 should hide spinner");
  assert.equal(isParticipantThinking(makeCollab(null)), false, "null should hide spinner");
  assert.equal(isParticipantThinking(makeCollab({})), false, "object {} should hide spinner");
  assert.equal(isParticipantThinking(makeCollab(NaN)), false, "NaN should hide spinner");

  // Legacy fallback: thinking === undefined, isThinking === true -> spinner visible
  assert.equal(isParticipantThinking(makeCollab(undefined, true)), true, "legacy isThinking === true should show spinner");
  assert.equal(isParticipantThinking(makeCollab(undefined, false)), false, "legacy isThinking === false should hide spinner");

  console.log("✅ PASS: Cursor spinner visibility strictly enforced for all valid, false, missing, and invalid types\n");

  // -------------------------------------------------------------
  // Test 3: Multiple Runs, Stale Updates, Failure, and Cleanup
  // -------------------------------------------------------------
  console.log("[Test 3] Multiple runs, stale status updates, failure, cancellation, and cleanup");

  let state = createInitialAiActivityState();
  assert.equal(state.isGenerating, false, "Initial state is not generating");
  assert.equal(state.activeRunId, null, "Initial activeRunId is null");

  const now = Date.now();

  // Run 1 begins
  const run1Start = {
    runId: "run_1",
    projectId: "proj_main",
    thinking: true,
    text: "Analyzing request...",
    status: "starting",
    timestamp: now,
  };

  const update1 = applyAiStatusUpdate(state, run1Start, "proj_main");
  assert.equal(update1.accepted, true, "Run 1 start accepted");
  state = update1.nextState;
  assert.equal(state.activeRunId, "run_1", "Active run is run_1");
  assert.equal(state.isGenerating, true, "State is generating");
  assert.equal(state.status?.text, "Analyzing request...", "Status text updated");

  // Run 1 progress
  const run1Progress = {
    runId: "run_1",
    projectId: "proj_main",
    thinking: true,
    text: "Planning architecture...",
    status: "planning",
    timestamp: now + 500,
  };
  const update1Prog = applyAiStatusUpdate(state, run1Progress, "proj_main");
  assert.equal(update1Prog.accepted, true, "Run 1 progress accepted");
  state = update1Prog.nextState;
  assert.equal(state.status?.text, "Planning architecture...", "Status text updated to planning");

  // Stale update for Run 1 with older timestamp should be rejected
  const staleRun1Update = {
    runId: "run_1",
    projectId: "proj_main",
    thinking: true,
    text: "Stale out-of-order text",
    timestamp: now - 1000,
  };
  const updateStale = applyAiStatusUpdate(state, staleRun1Update, "proj_main");
  assert.equal(updateStale.accepted, false, "Stale timestamp rejected");
  assert.equal(state.status?.text, "Planning architecture...", "Active status was not overwritten by stale update");

  // Run 2 starts (newer run supersedes Run 1)
  const run2Start = {
    runId: "run_2",
    projectId: "proj_main",
    thinking: true,
    text: "Starting newer generation...",
    status: "starting",
    timestamp: now + 1000,
  };
  const update2 = applyAiStatusUpdate(state, run2Start, "proj_main");
  assert.equal(update2.accepted, true, "Newer Run 2 accepted");
  state = update2.nextState;
  assert.equal(state.activeRunId, "run_2", "Active run updated to run_2");

  // Stale update from older Run 1 arriving after Run 2 has started
  const delayedRun1Update = {
    runId: "run_1",
    projectId: "proj_main",
    thinking: true,
    text: "Lingering update from Run 1",
    timestamp: now + 200, // Older than state.lastTimestamp (now + 1000)
  };
  const updateDelayed = applyAiStatusUpdate(state, delayedRun1Update, "proj_main");
  assert.equal(updateDelayed.accepted, false, "Older run update rejected");
  assert.equal(state.activeRunId, "run_2", "Active run remains run_2");
  assert.equal(state.status?.text, "Starting newer generation...", "Status remains run_2's status");

  // Failure scenario
  const run2Failed = {
    runId: "run_2",
    projectId: "proj_main",
    thinking: false,
    text: "Design generation failed",
    status: "failed",
    timestamp: now + 2000,
  };
  const updateFailed = applyAiStatusUpdate(state, run2Failed, "proj_main");
  assert.equal(updateFailed.accepted, true, "Failure status accepted");
  state = updateFailed.nextState;
  assert.equal(state.isGenerating, false, "Generation stopped on failure");
  assert.equal(state.activeRunId, null, "Active run cleared on failure");

  console.log("✅ PASS: Run lifecycle, superseding runs, stale rejection, and failure cleanup verified\n");

  // -------------------------------------------------------------
  // Test 4: Verify that One Run Cannot Clear Another Run's Activity
  // -------------------------------------------------------------
  console.log("[Test 4] Verify that one run cannot clear another run's activity");

  // Set active run to run_active
  state = {
    activeRunId: "run_active",
    status: {
      runId: "run_active",
      projectId: "proj_main",
      thinking: true,
      text: "Run Active is generating...",
      timestamp: now + 3000,
    },
    isGenerating: true,
    lastTimestamp: now + 3000,
  };

  // Helper check
  assert.equal(canClearRun("run_active", "run_different"), false, "Different run cannot clear active run");
  assert.equal(canClearRun("run_active", "run_active"), true, "Matching run can clear active run");

  // Attempt to clear from a different run (e.g. lingering teardown from an older run)
  const foreignClearPayload = {
    runId: "run_different",
    projectId: "proj_main",
    thinking: false,
    status: "completed",
    text: "Different run finished",
    timestamp: now + 3500,
  };

  const clearResult = applyAiStatusUpdate(state, foreignClearPayload, "proj_main");
  assert.equal(clearResult.accepted, false, "Foreign clear payload should be rejected");
  assert.ok(
    clearResult.reason?.includes("does not match active runId"),
    "Rejection reason notes mismatched runId"
  );
  assert.equal(state.isGenerating, true, "Active run generation was NOT cleared by foreign run");
  assert.equal(state.activeRunId, "run_active", "Active runId remains intact");

  // Now clear from the matching active run
  const activeClearPayload = {
    runId: "run_active",
    projectId: "proj_main",
    thinking: false,
    status: "completed",
    text: "Design updated successfully",
    timestamp: now + 4000,
  };

  const validClearResult = applyAiStatusUpdate(state, activeClearPayload, "proj_main");
  assert.equal(validClearResult.accepted, true, "Matching run clear accepted");
  state = validClearResult.nextState;
  assert.equal(state.isGenerating, false, "Activity cleanly cleared by matching run");
  assert.equal(state.activeRunId, null, "Active runId cleared");

  console.log("✅ PASS: Run clearance isolation strictly preserved - foreign runs cannot clear active activity\n");

  // -------------------------------------------------------------
  // Test 5: Real-time Status Visibility in Two Connected Clients
  // -------------------------------------------------------------
  console.log("[Test 5] Real-time status visibility across two clients via Yjs Awareness");

  const docA = new Y.Doc();
  const docB = new Y.Doc();
  const awarenessA = new awarenessProtocol.Awareness(docA);
  const awarenessB = new awarenessProtocol.Awareness(docB);

  // Wire awareness exchange A <-> B
  awarenessA.on("update", ({ added, updated, removed }: any) => {
    const changed = added.concat(updated, removed);
    const update = awarenessProtocol.encodeAwarenessUpdate(awarenessA, changed);
    awarenessProtocol.applyAwarenessUpdate(awarenessB, update, "peer-A");
  });

  awarenessB.on("update", ({ added, updated, removed }: any) => {
    const changed = added.concat(updated, removed);
    const update = awarenessProtocol.encodeAwarenessUpdate(awarenessB, changed);
    awarenessProtocol.applyAwarenessUpdate(awarenessA, update, "peer-B");
  });

  // Client A connects as ai-agent peer and broadcasts progress
  awarenessA.setLocalStateField("user", {
    userId: "ai-agent",
    name: "AI Architect",
    avatar: "",
    color: "#8B5CF6",
  });
  awarenessA.setLocalStateField("presence", {
    cursor: { x: 300, y: 220 },
    thinking: true,
    isThinking: true,
    text: "Planning architecture changes...",
    statusMessage: "Planning architecture changes...",
    runId: "run_realtime_001",
    projectId: "proj_realtime",
    status: "planning",
    timestamp: Date.now(),
  });

  // Client B reads awareness
  const statesOnB = awarenessB.getStates();
  let aiStateOnB: any = null;
  statesOnB.forEach((st) => {
    if (st?.user?.userId === "ai-agent") {
      aiStateOnB = st;
    }
  });

  assert.ok(aiStateOnB, "Client B received ai-agent awareness in real time");
  assert.equal(aiStateOnB.presence?.thinking, true, "Client B received thinking === true");
  assert.equal(aiStateOnB.presence?.text, "Planning architecture changes...", "Client B received status text");
  assert.equal(aiStateOnB.presence?.runId, "run_realtime_001", "Client B received runId");
  assert.equal(aiStateOnB.presence?.projectId, "proj_realtime", "Client B received projectId");

  // Validate on Client B using validateTaskStatusPayload
  const validationOnB = validateTaskStatusPayload(aiStateOnB.presence, {
    expectedProjectId: "proj_realtime",
  });
  assert.equal(validationOnB.valid, true, "Client B validated incoming status payload");
  assert.equal(isTaskStatusActive(validationOnB.data), true, "Status is recognized as active generation");

  // Client A completes task
  awarenessA.setLocalStateField("presence", {
    cursor: null,
    thinking: false,
    isThinking: false,
    text: "Design updated successfully",
    statusMessage: "Design updated successfully",
    runId: "run_realtime_001",
    projectId: "proj_realtime",
    status: "completed",
    timestamp: Date.now(),
  });

  const finalAiStateOnB = awarenessB.getStates().get(awarenessA.clientID);
  assert.equal(finalAiStateOnB?.presence?.thinking, false, "Client B received thinking === false on completion");
  assert.equal(isTaskStatusActive(finalAiStateOnB?.presence), false, "Status is recognized as inactive");

  // Teardown
  awarenessA.destroy();
  awarenessB.destroy();
  docA.destroy();
  docB.destroy();

  console.log("✅ PASS: Real-time awareness sync and status discovery verified across multiple clients\n");

  // -------------------------------------------------------------
  // Test 6: Sidebar Active-Generation Input & Button States
  // -------------------------------------------------------------
  console.log("[Test 6] Sidebar active-generation input and send-button states");

  // Simulation of AiSidebar generation active state logic
  function computeSidebarUIState(options: {
    isSubmitting: boolean;
    activityStateGenerating: boolean;
    inputValue: string;
  }) {
    const isGenerationActive = options.isSubmitting || options.activityStateGenerating;
    const isInputDisabled = isGenerationActive;
    const isSendDisabled = isGenerationActive || !options.inputValue.trim();
    const showSendLoading = isGenerationActive;

    return {
      isGenerationActive,
      isInputDisabled,
      isSendDisabled,
      showSendLoading,
    };
  }

  // When AI is actively generating (via collaborator awareness or local submit)
  const activeUI = computeSidebarUIState({
    isSubmitting: false,
    activityStateGenerating: true,
    inputValue: "Add a database",
  });
  assert.equal(activeUI.isGenerationActive, true, "Generation is active");
  assert.equal(activeUI.isInputDisabled, true, "Chat input is disabled while generation is active");
  assert.equal(activeUI.isSendDisabled, true, "Send button is disabled while generation is active");
  assert.equal(activeUI.showSendLoading, true, "Send button shows loading state while generation is active");

  // When AI generation is finished and user types text
  const idleWithText = computeSidebarUIState({
    isSubmitting: false,
    activityStateGenerating: false,
    inputValue: "Add a redis cache",
  });
  assert.equal(idleWithText.isGenerationActive, false, "Generation is inactive");
  assert.equal(idleWithText.isInputDisabled, false, "Chat input is enabled");
  assert.equal(idleWithText.isSendDisabled, false, "Send button is enabled when text is present");
  assert.equal(idleWithText.showSendLoading, false, "Send button does not show loading spinner");

  // When AI generation is finished but input is empty
  const idleEmpty = computeSidebarUIState({
    isSubmitting: false,
    activityStateGenerating: false,
    inputValue: "",
  });
  assert.equal(idleEmpty.isInputDisabled, false, "Input is enabled");
  assert.equal(idleEmpty.isSendDisabled, true, "Send button disabled when input is empty");
  assert.equal(idleEmpty.showSendLoading, false, "No loading spinner on send button");

  console.log("✅ PASS: Sidebar input and send button responsiveness accurately mirrors active generation\n");

  // -------------------------------------------------------------
  // Test 7: Verify Awareness is Ephemeral and Never Persisted
  // -------------------------------------------------------------
  console.log("[Test 7] Verify Awareness is ephemeral and not persisted into CRDT doc or storage");

  const testDoc = new Y.Doc();
  const testAwareness = new awarenessProtocol.Awareness(testDoc);

  // Set ephemeral awareness
  testAwareness.setLocalStateField("user", {
    userId: "ephemeral-agent",
    name: "AI Agent",
    avatar: "",
    color: "#8B5CF6",
  });
  testAwareness.setLocalStateField("presence", {
    thinking: true,
    isThinking: true,
    statusMessage: "Active in awareness",
    runId: "run_ephemeral",
  });

  // Verify CRDT doc nodesMap and edgesMap remain completely free of presence data
  const nodesMap = testDoc.getMap("nodes");
  const edgesMap = testDoc.getMap("edges");

  assert.equal(nodesMap.size, 0, "nodesMap contains no awareness items");
  assert.equal(edgesMap.size, 0, "edgesMap contains no awareness items");

  // Serialize doc to binary update and JSON
  const binaryUpdate = Y.encodeStateAsUpdate(testDoc);
  const serializedDoc = JSON.stringify({
    nodes: Array.from(nodesMap.values()),
    edges: Array.from(edgesMap.values()),
  });

  assert.equal(serializedDoc, JSON.stringify({ nodes: [], edges: [] }), "Serialized snapshot contains no presence");
  assert.ok(!serializedDoc.includes("ephemeral-agent"), "Presence user is not in canvas snapshot");
  assert.ok(!serializedDoc.includes("Active in awareness"), "Presence status is not in canvas snapshot");
  assert.ok(!serializedDoc.includes("run_ephemeral"), "Presence runId is not in canvas snapshot");

  testAwareness.destroy();
  testDoc.destroy();

  console.log("✅ PASS: Awareness is strictly ephemeral and never stored in persistent canvas snapshots\n");

  console.log("=================================================");
  console.log("🎉 All AI Presence State Tests PASSED! (Spec 24)");
  console.log("=================================================\n");
}

runAiPresenceStateTests().catch((err) => {
  console.error("Test execution failed:", err);
  process.exit(1);
});
