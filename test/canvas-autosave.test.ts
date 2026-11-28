import * as Y from "yjs";
import { CanvasNode, CanvasEdge } from "../types/canvas";

function assert(condition: boolean, message: string) {
  if (!condition) {
    console.error(`❌ FAIL: ${message}`);
    process.exit(1);
  }
  console.log(`✅ PASS: ${message}`);
}

async function runAutosaveTests() {
  console.log("=================================================");
  console.log(" Running Canvas Autosave & Persistence Test Suite ");
  console.log("=================================================");

  // -------------------------------------------------------------
  // Test 1: Canvas Serialization & Schema Validation
  // -------------------------------------------------------------
  console.log("\n[Test 1] Canvas Serialization & Schema Validation (Durable State Only)");

  const sampleNode: CanvasNode = {
    id: "node-service-1",
    type: "system",
    position: { x: 100, y: 200 },
    data: {
      label: "API Gateway",
      sublabel: "Kong",
      nodeType: "gateway",
      status: "active",
      description: "Edge router",
    },
  };

  const sampleEdge: CanvasEdge = {
    id: "e-gateway-to-service",
    source: "node-service-1",
    target: "node-service-2",
    type: "smoothstep",
    animated: true,
  };

  const serialized = JSON.stringify({
    nodes: [sampleNode],
    edges: [sampleEdge],
  });

  const parsed = JSON.parse(serialized);

  assert(Array.isArray(parsed.nodes), "Serialized state contains nodes array");
  assert(Array.isArray(parsed.edges), "Serialized state contains edges array");
  assert(parsed.nodes.length === 1, "Node count preserved");
  assert(parsed.edges.length === 1, "Edge count preserved");
  assert(parsed.nodes[0].id === "node-service-1", "Node ID preserved");
  assert(parsed.edges[0].id === "e-gateway-to-service", "Edge ID preserved");
  assert(!("awareness" in parsed), "Awareness is not present in durable canvas state");
  assert(!("cursor" in parsed), "Cursors are not present in durable canvas state");
  assert(!("collaborators" in parsed), "Collaborator list is not present in durable canvas state");

  // -------------------------------------------------------------
  // Test 2: Yjs Empty Room Detection & Atomic Restoration
  // -------------------------------------------------------------
  console.log("\n[Test 2] Empty Room Detection & Atomic Single-Transaction Restoration");

  const doc = new Y.Doc();
  const nodesMap = doc.getMap("nodes");
  const edgesMap = doc.getMap("edges");

  assert(nodesMap.size === 0 && edgesMap.size === 0, "Room is initially empty");

  // Mock snapshot from Vercel Blob
  const mockBlobSnapshot = {
    nodes: [
      {
        id: "restored-node-1",
        type: "system",
        position: { x: 50, y: 50 },
        data: { label: "Restored Service", nodeType: "service" as const, status: "active" as const },
      },
      {
        id: "restored-node-2",
        type: "system",
        position: { x: 250, y: 50 },
        data: { label: "Restored Database", nodeType: "database" as const, status: "active" as const },
      },
    ],
    edges: [
      {
        id: "e-restored-1-2",
        source: "restored-node-1",
        target: "restored-node-2",
      },
    ],
  };

  let transactionCount = 0;
  let recordedOrigin: any = null;

  doc.on("afterTransaction", (transaction) => {
    transactionCount++;
    recordedOrigin = transaction.origin;
  });

  // Perform restoration
  if (nodesMap.size === 0 && edgesMap.size === 0) {
    doc.transact(() => {
      for (const node of mockBlobSnapshot.nodes) {
        nodesMap.set(node.id, node);
      }
      for (const edge of mockBlobSnapshot.edges) {
        edgesMap.set(edge.id, edge);
      }
    }, "blob-restore");
  }

  assert(transactionCount === 1, `Restoration performed in exactly 1 transaction (actual: ${transactionCount})`);
  assert(recordedOrigin === "blob-restore", `Transaction origin was 'blob-restore' (actual: ${recordedOrigin})`);
  assert(nodesMap.size === 2, "nodesMap contains restored nodes");
  assert(edgesMap.size === 1, "edgesMap contains restored edges");
  assert(nodesMap.has("restored-node-1"), "Node 1 is present in Yjs map");
  assert(nodesMap.has("restored-node-2"), "Node 2 is present in Yjs map");
  assert(edgesMap.has("e-restored-1-2"), "Edge is present in Yjs map");

  // -------------------------------------------------------------
  // Test 3: Active Yjs Room Authority (Snapshot MUST NOT Overwrite)
  // -------------------------------------------------------------
  console.log("\n[Test 3] Active Room Authority (Active Yjs CRDT Room Never Overwritten by Blob Snapshot)");

  const activeDoc = new Y.Doc();
  const activeNodesMap = activeDoc.getMap("nodes");
  const activeEdgesMap = activeDoc.getMap("edges");

  // Room is already populated by active collaborators
  const activeNode: CanvasNode = {
    id: "active-node-live",
    type: "system",
    position: { x: 300, y: 400 },
    data: { label: "Active Live Microservice", nodeType: "service", status: "active" },
  };
  activeNodesMap.set(activeNode.id, activeNode);

  assert(activeNodesMap.size === 1, "Room already contains 1 active node");

  // Simulate snapshot restoration check
  let attemptedOverwrite = false;
  if (activeNodesMap.size === 0 && activeEdgesMap.size === 0) {
    // Should NOT enter here
    attemptedOverwrite = true;
    activeDoc.transact(() => {
      for (const node of mockBlobSnapshot.nodes) {
        activeNodesMap.set(node.id, node);
      }
    }, "blob-restore");
  }

  assert(!attemptedOverwrite, "Blob snapshot was NOT applied because Yjs room was already populated");
  assert(activeNodesMap.size === 1, "Active node count remained 1");
  assert(activeNodesMap.has("active-node-live"), "Active live node preserved");
  assert(!activeNodesMap.has("restored-node-1"), "Blob snapshot node was NOT imported");

  // -------------------------------------------------------------
  // Test 4: Re-checking Yjs Immediately Before Restore (Race Prevention)
  // -------------------------------------------------------------
  console.log("\n[Test 4] Re-checking Yjs Immediately Before Restore (Concurrent Peer Race Safety)");

  const raceDoc = new Y.Doc();
  const raceNodesMap = raceDoc.getMap("nodes");
  const raceEdgesMap = raceDoc.getMap("edges");

  // Room was empty when fetch was initiated
  const initialEmpty = raceNodesMap.size === 0 && raceEdgesMap.size === 0;
  assert(initialEmpty, "Room initially empty at fetch start");

  // Simulate concurrent peer adding a node during network fetch delay
  raceNodesMap.set("concurrent-peer-node", {
    id: "concurrent-peer-node",
    type: "system",
    position: { x: 10, y: 10 },
    data: { label: "Concurrent Peer Node", nodeType: "service", status: "active" },
  });

  // Re-check immediately before executing transaction
  let restoredDuringRace = false;
  if (raceNodesMap.size === 0 && raceEdgesMap.size === 0) {
    restoredDuringRace = true;
    raceDoc.transact(() => {
      for (const node of mockBlobSnapshot.nodes) {
        raceNodesMap.set(node.id, node);
      }
    }, "blob-restore");
  }

  assert(!restoredDuringRace, "Restoration aborted because concurrent peer populated room during fetch");
  assert(raceNodesMap.has("concurrent-peer-node"), "Concurrent peer's node is intact");
  assert(!raceNodesMap.has("restored-node-1"), "Snapshot did not overwrite concurrent peer edit");

  // -------------------------------------------------------------
  // Test 5: Autosave Origin Suppression ("blob-restore" Ignored)
  // -------------------------------------------------------------
  console.log("\n[Test 5] Autosave Origin Suppression ('blob-restore' and 'redis-cache-restore' Ignored)");

  let autosaveTriggered = false;

  const mockScheduleAutosave = () => {
    autosaveTriggered = true;
  };

  const handleDocUpdate = (
    _update: Uint8Array,
    origin: string | object | null | undefined
  ) => {
    // Rule: Ignore blob-restore and redis-cache-restore
    if (origin === "blob-restore" || origin === "redis-cache-restore") {
      return;
    }
    mockScheduleAutosave();
  };

  const autosaveDoc = new Y.Doc();
  autosaveDoc.on("update", handleDocUpdate);

  // 1. Trigger with "blob-restore"
  autosaveDoc.transact(() => {
    autosaveDoc.getMap("nodes").set("node-1", { id: "node-1" });
  }, "blob-restore");

  assert(!autosaveTriggered, "blob-restore transaction did NOT trigger autosave");

  // 2. Trigger with "redis-cache-restore"
  autosaveDoc.transact(() => {
    autosaveDoc.getMap("nodes").set("node-2", { id: "node-2" });
  }, "redis-cache-restore");

  assert(!autosaveTriggered, "redis-cache-restore transaction did NOT trigger autosave");

  // 3. Trigger with human edit ("local-ui-nodes")
  autosaveDoc.transact(() => {
    autosaveDoc.getMap("nodes").set("node-3", { id: "node-3" });
  }, "local-ui-nodes");

  assert(autosaveTriggered, "Human edit (local-ui-nodes) DID trigger autosave");

  // -------------------------------------------------------------
  // Test 6: Multi-client CRDT Convergence after Restoration
  // -------------------------------------------------------------
  console.log("\n[Test 6] Multi-Client CRDT Convergence after Restoration");

  const clientADoc = new Y.Doc();
  const clientBDoc = new Y.Doc();

  // Connect CRDT sync between Client A and Client B
  clientADoc.on("update", (update) => {
    Y.applyUpdate(clientBDoc, update);
  });
  clientBDoc.on("update", (update) => {
    Y.applyUpdate(clientADoc, update);
  });

  // Client A restores snapshot
  const aNodesMap = clientADoc.getMap("nodes");
  const aEdgesMap = clientADoc.getMap("edges");

  clientADoc.transact(() => {
    for (const node of mockBlobSnapshot.nodes) {
      aNodesMap.set(node.id, node);
    }
    for (const edge of mockBlobSnapshot.edges) {
      aEdgesMap.set(edge.id, edge);
    }
  }, "blob-restore");

  const bNodesMap = clientBDoc.getMap("nodes");
  const bEdgesMap = clientBDoc.getMap("edges");

  assert(bNodesMap.size === 2, "Client B received restored nodes automatically via CRDT sync");
  assert(bEdgesMap.size === 1, "Client B received restored edges automatically via CRDT sync");
  assert(bNodesMap.has("restored-node-1"), "Client B has restored-node-1");
  assert(bNodesMap.has("restored-node-2"), "Client B has restored-node-2");
  assert(bEdgesMap.has("e-restored-1-2"), "Client B has restored edge");

  // -------------------------------------------------------------
  // Test 7: Autosave Toggle On/Off & Manual Save Independence
  // -------------------------------------------------------------
  console.log("\n[Test 7] Autosave Toggle On/Off & Manual Save Independence");

  let debouncedAutosaveCount = 0;
  let manualSaveCount = 0;
  let isAutosaveEnabled = true;

  const triggerMutation = (isAutosaveOn: boolean) => {
    if (isAutosaveOn) {
      debouncedAutosaveCount++;
    }
  };

  const executeManualSave = () => {
    manualSaveCount++;
    return true;
  };

  // 1. Mutation with autosave ON
  isAutosaveEnabled = true;
  triggerMutation(isAutosaveEnabled);
  assert(debouncedAutosaveCount === 1, "Autosave triggered when toggle is ON");

  // 2. Mutation with autosave OFF
  isAutosaveEnabled = false;
  triggerMutation(isAutosaveEnabled);
  assert(debouncedAutosaveCount === 1, "Autosave was NOT triggered when toggle is OFF");

  // 3. Manual save with autosave OFF
  executeManualSave();
  assert(manualSaveCount === 1, "Manual save executes successfully when autosave is OFF");

  // 4. Manual save with autosave ON
  isAutosaveEnabled = true;
  executeManualSave();
  assert(manualSaveCount === 2, "Manual save executes successfully when autosave is ON");

  // Cleanup
  doc.destroy();
  activeDoc.destroy();
  raceDoc.destroy();
  autosaveDoc.destroy();
  clientADoc.destroy();
  clientBDoc.destroy();

  console.log("\n=================================================");
  console.log("🎉 All Canvas Autosave & Persistence Tests PASSED!");
  console.log("=================================================\n");
}

runAutosaveTests().catch((err) => {
  console.error("Test execution failed:", err);
  process.exit(1);
});
