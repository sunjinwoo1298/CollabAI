import * as Y from "yjs";
import {
  calculateStats,
  formatStatsRow,
  getStatsTableHeader,
  MetricStats,
} from "./stats-helper";
import { applyDesignPlan, takeCanvasSnapshot, CanvasSnapshot } from "../../lib/ai/canvas-mutator";
import { DesignPlan } from "../../lib/ai/design-schema";

export async function runCrdtBenchmark() {
  console.log("\n=======================================================");
  console.log("  Yjs CRDT & Canvas Graph Scaling Performance Suite    ");
  console.log("=======================================================\n");

  const results: Record<string, MetricStats> = {};
  const sizeResults: Record<string, { nodes: number; edges: number; updateBytes: number; stateVectorBytes: number }> = {};

  // Step 1: Scale Testing (10, 50, 200, 500 nodes)
  const scales = [
    { name: "Small Graph (10 nodes, 15 edges)", nodes: 10, edges: 15 },
    { name: "Medium Graph (50 nodes, 75 edges)", nodes: 50, edges: 75 },
    { name: "Large Graph (200 nodes, 300 edges)", nodes: 200, edges: 300 },
    { name: "Stress Graph (500 nodes, 750 edges)", nodes: 500, edges: 750 },
  ];

  for (const scale of scales) {
    const txTimes: number[] = [];
    const applyTimes: number[] = [];
    let lastUpdateBytes = 0;
    let lastVectorBytes = 0;

    // Run 15 samples per scale
    for (let sample = 0; sample < 15; sample++) {
      const doc = new Y.Doc();
      const nodesMap = doc.getMap("nodes");
      const edgesMap = doc.getMap("edges");

      // Transaction time
      const txStart = performance.now();
      doc.transact(() => {
        for (let i = 0; i < scale.nodes; i++) {
          nodesMap.set(`node-${i}`, {
            id: `node-${i}`,
            type: i % 4 === 0 ? "database" : i % 3 === 0 ? "cache" : "service",
            data: { label: `System Component ${i}`, status: "healthy" },
            position: { x: 100 + (i % 10) * 150, y: 100 + Math.floor(i / 10) * 120 },
            measured: { width: 180, height: 80 },
          });
        }
        for (let e = 0; e < scale.edges; e++) {
          edgesMap.set(`edge-${e}`, {
            id: `edge-${e}`,
            source: `node-${e % scale.nodes}`,
            target: `node-${(e + 1) % scale.nodes}`,
            type: "smoothstep",
            animated: e % 2 === 0,
          });
        }
      }, "scale-test");
      txTimes.push(performance.now() - txStart);

      // Encoding
      const update = Y.encodeStateAsUpdate(doc);
      const stateVector = Y.encodeStateVector(doc);
      lastUpdateBytes = update.byteLength;
      lastVectorBytes = stateVector.byteLength;

      // Apply update on secondary doc
      const doc2 = new Y.Doc();
      const applyStart = performance.now();
      Y.applyUpdate(doc2, update);
      applyTimes.push(performance.now() - applyStart);

      doc.destroy();
      doc2.destroy();
    }

    results[`${scale.name} - Transact`] = calculateStats(txTimes);
    results[`${scale.name} - Apply`] = calculateStats(applyTimes);
    sizeResults[scale.name] = {
      nodes: scale.nodes,
      edges: scale.edges,
      updateBytes: lastUpdateBytes,
      stateVectorBytes: lastVectorBytes,
    };
  }

  // Step 2: Multi-Peer Concurrent Merge Conflict Resolution
  console.log("[2] Benchmarking Multi-Peer Concurrent Merge Resolution (5 peers, 250 conflicting mutations)...");
  const PEER_COUNT = 5;
  const CONFLICT_NODES = 50;
  const conflictResolutionTimes: number[] = [];

  for (let iter = 0; iter < 10; iter++) {
    // 1. Initialize base doc
    const baseDoc = new Y.Doc();
    const baseNodes = baseDoc.getMap("nodes");
    baseDoc.transact(() => {
      for (let n = 0; n < CONFLICT_NODES; n++) {
        baseNodes.set(`conflict-node-${n}`, {
          id: `conflict-node-${n}`,
          x: 100,
          y: 100,
          label: `Initial ${n}`,
        });
      }
    });
    const baseUpdate = Y.encodeStateAsUpdate(baseDoc);

    // 2. Spawn 5 peer docs with base state
    const peerDocs = Array.from({ length: PEER_COUNT }, () => {
      const d = new Y.Doc();
      Y.applyUpdate(d, baseUpdate);
      return d;
    });

    // 3. Each peer concurrently modifies all 50 nodes with divergent values
    const peerUpdates: Uint8Array[] = [];
    for (let p = 0; p < PEER_COUNT; p++) {
      const pDoc = peerDocs[p];
      const pNodes = pDoc.getMap("nodes");
      const sv = Y.encodeStateVector(pDoc);

      pDoc.transact(() => {
        for (let n = 0; n < CONFLICT_NODES; n++) {
          pNodes.set(`conflict-node-${n}`, {
            id: `conflict-node-${n}`,
            x: 100 + p * 50,
            y: 100 + p * 30,
            label: `Peer ${p} Edit on Node ${n}`,
            lastEditedBy: `peer-${p}`,
          });
        }
      }, `peer-${p}-tx`);

      peerUpdates.push(Y.encodeStateAsUpdate(pDoc, sv));
    }

    // 4. Measure time to merge all peer updates into all docs
    const mergeStart = performance.now();
    for (let p = 0; p < PEER_COUNT; p++) {
      for (let u = 0; u < PEER_COUNT; u++) {
        if (p !== u) {
          Y.applyUpdate(peerDocs[p], peerUpdates[u]);
        }
      }
    }
    const mergeDuration = performance.now() - mergeStart;
    conflictResolutionTimes.push(mergeDuration);

    // Verify 100% convergence across all peers
    const targetVector = Y.encodeStateVector(peerDocs[0]);
    const allConverged = peerDocs.every((d) => {
      const v = Y.encodeStateVector(d);
      return (
        v.byteLength === targetVector.byteLength &&
        d.getMap("nodes").size === CONFLICT_NODES
      );
    });

    if (!allConverged) {
      console.warn(`   ⚠️ Warning: Divergence detected in iteration ${iter}`);
    }

    // Cleanup
    baseDoc.destroy();
    peerDocs.forEach((d) => d.destroy());
  }
  results["5-Peer Conflict Merge (250 edits)"] = calculateStats(conflictResolutionTimes);

  // Step 3: Three-Phase Transaction Engine Performance (lib/ai/canvas-mutator.ts)
  console.log("[3] Benchmarking Three-Phase Transaction Engine (Snapshot & Apply)...");
  const testDoc = new Y.Doc();
  const testNodes = testDoc.getMap("nodes");
  const testEdges = testDoc.getMap("edges");

  // Populate 30 initial nodes
  testDoc.transact(() => {
    for (let i = 0; i < 30; i++) {
      testNodes.set(`svc-${i}`, {
        id: `svc-${i}`,
        type: "service",
        data: { label: `Service ${i}` },
        position: { x: i * 100, y: 150 },
      });
    }
  });

  const snapshotTimes: number[] = [];
  let testSnapshot = takeCanvasSnapshot(testNodes, testEdges);

  for (let s = 0; s < 30; s++) {
    const start = performance.now();
    testSnapshot = takeCanvasSnapshot(testNodes, testEdges);
    snapshotTimes.push(performance.now() - start);
  }
  results["Three-Phase: Snapshot Generation"] = calculateStats(snapshotTimes);

  // Benchmark Validate & Apply with 4 design operations (add, move, update, edge)
  const applyPlanTimes: number[] = [];
  for (let p = 0; p < 20; p++) {
    const runId = `perf-run-${p}`;
    const mockPlan: DesignPlan = {
      summary: "Add cache and update service",
      operations: [
        {
          type: "add_node",
          id: `cache-${p}`,
          nodeType: "cache",
          label: `Cache ${p}`,
          position: { x: 400, y: 200 },
        },
        {
          type: "update_node",
          id: `svc-${p % 10}`,
          label: `Updated Service ${p}`,
        },
        {
          type: "move_node",
          id: `svc-${(p + 1) % 10}`,
          position: { x: 500, y: 300 },
        },
        {
          type: "add_edge",
          id: `edge-${p}`,
          source: `svc-${p % 10}`,
          target: `cache-${p}`,
          animated: true,
        },
      ],
    };

    const start = performance.now();
    applyDesignPlan({
      doc: testDoc,
      nodesMap: testNodes,
      edgesMap: testEdges,
      plan: mockPlan,
      snapshot: testSnapshot,
      runId,
    });
    applyPlanTimes.push(performance.now() - start);
  }
  results["Three-Phase: ApplyDesignPlan (4 ops)"] = calculateStats(applyPlanTimes);

  testDoc.destroy();

  // Print Summary Table
  console.log("\n" + getStatsTableHeader());
  for (const [name, stats] of Object.entries(results)) {
    console.log(formatStatsRow(name, stats));
  }
  console.log("---------------------------------------------------------------------------------------------------");

  console.log("\n📦 CRDT Wire Payload Efficiency:");
  console.log("Scale                            | Update Size | State Vector Size");
  console.log("------------------------------------------------------------------");
  for (const [name, s] of Object.entries(sizeResults)) {
    const pad = (str: string, n: number) => str.padEnd(n);
    console.log(
      `${pad(name, 32)} | ${pad((s.updateBytes / 1024).toFixed(2) + " KB", 11)} | ${(s.stateVectorBytes / 1024).toFixed(2)} KB`
    );
  }
  console.log("------------------------------------------------------------------");

  return { results, sizeResults };
}

if (require.main === module) {
  runCrdtBenchmark()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error("CRDT benchmark error:", err);
      process.exit(1);
    });
}
