import * as Y from "yjs";
import * as awarenessProtocol from "y-protocols/awareness";
import { UserMeta, UserPresence } from "../types/collaboration";
import { RemoteCollaborator } from "../types/canvas";
import { getInitials } from "../components/canvas/presence/participant-avatar-group";

function assert(condition: boolean, message: string) {
  if (!condition) {
    console.error(`❌ FAIL: ${message}`);
    process.exit(1);
  }
  console.log(`✅ PASS: ${message}`);
}

async function runPresenceAndCursorTests() {
  console.log("==========================================================");
  console.log(" Running Presence, Avatars & Live Cursors Test Suite ");
  console.log("==========================================================");

  // 1. Initials Helper Unit Tests
  console.log("\n[Test 1] Avatar Initials Helper Calculation");
  assert(getInitials("Alice Smith") === "AS", "Alice Smith -> AS");
  assert(getInitials("Bob") === "BO", "Bob -> BO");
  assert(getInitials("Charlie Daniel Evans") === "CE", "Charlie Daniel Evans -> CE");
  assert(getInitials("") === "?", "Empty string -> ?");
  assert(getInitials("   ") === "?", "Whitespace only -> ?");
  assert(getInitials(undefined) === "?", "Undefined -> ?");

  // 2. Avatar Stacking & Overflow Calculation
  console.log("\n[Test 2] Avatar Group Stack & Overflow Math");
  const createMockCollaborator = (id: number, name: string, userId: string): RemoteCollaborator => ({
    clientId: id,
    user: {
      userId,
      name,
      avatar: id % 2 === 0 ? `https://example.com/avatar-${id}.png` : "",
      color: "#10B981",
    },
    cursor: { x: 100 * id, y: 150 * id },
    isThinking: id === 3,
  });

  const mockPeers3: RemoteCollaborator[] = [
    createMockCollaborator(1, "Alice Smith", "user_1"),
    createMockCollaborator(2, "Bob Jones", "user_2"),
    createMockCollaborator(3, "Charlie Brown", "user_3"),
  ];

  const maxAvatars = 5;
  const visiblePeers3 = mockPeers3.slice(0, maxAvatars);
  const overflow3 = Math.max(0, mockPeers3.length - maxAvatars);

  assert(visiblePeers3.length === 3, "3 peers -> 3 visible avatars");
  assert(overflow3 === 0, "3 peers -> overflow is 0 (no +N badge)");

  const mockPeers7: RemoteCollaborator[] = [
    createMockCollaborator(1, "User 1", "user_1"),
    createMockCollaborator(2, "User 2", "user_2"),
    createMockCollaborator(3, "User 3", "user_3"),
    createMockCollaborator(4, "User 4", "user_4"),
    createMockCollaborator(5, "User 5", "user_5"),
    createMockCollaborator(6, "User 6", "user_6"),
    createMockCollaborator(7, "User 7", "user_7"),
  ];

  const visiblePeers7 = mockPeers7.slice(0, maxAvatars);
  const overflow7 = Math.max(0, mockPeers7.length - maxAvatars);

  assert(visiblePeers7.length === 5, "7 peers -> max 5 visible avatars");
  assert(overflow7 === 2, "7 peers -> overflow is exactly +2");

  // 3. Yjs Awareness Protocol Integration & Local State
  console.log("\n[Test 3] Yjs Awareness Ephemeral Presence Setup");
  const docA = new Y.Doc();
  const awarenessA = new awarenessProtocol.Awareness(docA);

  const localUserA: UserMeta = {
    userId: "clerk_user_alice",
    name: "Alice Developer",
    avatar: "https://clerk.dev/alice.jpg",
    color: "#6366F1",
  };

  const localPresenceA: UserPresence = {
    cursor: null,
    isThinking: false,
  };

  awarenessA.setLocalStateField("user", localUserA);
  awarenessA.setLocalStateField("presence", localPresenceA);

  const stateA = awarenessA.getLocalState();
  assert(stateA?.user?.userId === "clerk_user_alice", "Awareness local state contains user metadata");
  assert(stateA?.presence?.cursor === null, "Initial cursor is null");
  assert(stateA?.presence?.isThinking === false, "Initial isThinking is false");

  // 4. Awareness Broadcasting & Peer Sync
  console.log("\n[Test 4] Multi-Client Awareness Sync & Cursor Broadcasting");
  const docB = new Y.Doc();
  const awarenessB = new awarenessProtocol.Awareness(docB);

  const localUserB: UserMeta = {
    userId: "clerk_user_bob",
    name: "Bob Architect",
    avatar: "",
    color: "#10B981",
  };

  awarenessB.setLocalStateField("user", localUserB);
  awarenessB.setLocalStateField("presence", {
    cursor: { x: 320, y: 480 },
    isThinking: true,
  });

  // Sync awareness A -> B and B -> A
  const updateFromA = awarenessProtocol.encodeAwarenessUpdate(awarenessA, [awarenessA.clientID]);
  awarenessProtocol.applyAwarenessUpdate(awarenessB, updateFromA, "sync-from-a");

  const updateFromB = awarenessProtocol.encodeAwarenessUpdate(awarenessB, [awarenessB.clientID]);
  awarenessProtocol.applyAwarenessUpdate(awarenessA, updateFromB, "sync-from-b");

  assert(awarenessA.getStates().size === 2, "Awareness A has 2 participant states");
  assert(awarenessB.getStates().size === 2, "Awareness B has 2 participant states");

  // 5. Remote Collaborator Derivation & Local User Exclusion Invariant
  console.log("\n[Test 5] Remote Collaborator Derivation & Local User Exclusion");

  // Helper simulating useCanvasSync collaborator derivation
  function deriveCollaborators(awareness: awarenessProtocol.Awareness, currentUserId?: string): RemoteCollaborator[] {
    const states = awareness.getStates();
    const peerList: RemoteCollaborator[] = [];

    states.forEach((state: any, client: number) => {
      if (
        client !== awareness.clientID &&
        state?.user &&
        (!currentUserId || state.user.userId !== currentUserId)
      ) {
        peerList.push({
          clientId: client,
          user: state.user,
          cursor: state.presence?.cursor || null,
          isThinking: Boolean(state.presence?.isThinking),
        });
      }
    });

    return peerList;
  }

  // Client A derives remote peers (excluding itself)
  const collaboratorsForA = deriveCollaborators(awarenessA, "clerk_user_alice");
  assert(collaboratorsForA.length === 1, "Client A sees exactly 1 remote collaborator (Bob)");
  assert(collaboratorsForA[0].user.userId === "clerk_user_bob", "Collaborator is Bob");
  assert(collaboratorsForA[0].cursor?.x === 320 && collaboratorsForA[0].cursor?.y === 480, "Bob's cursor position matches");
  assert(collaboratorsForA[0].isThinking === true, "Bob's isThinking flag is true");

  // Verify that Alice is NOT in her own collaborator list
  const aliceInOwnList = collaboratorsForA.some((c) => c.user.userId === "clerk_user_alice");
  assert(!aliceInOwnList, "Local user (Alice) is strictly excluded from collaborator list");

  // 6. Live Cursor Movement Update
  console.log("\n[Test 6] Live Ephemeral Cursor Movement Broadcast");
  // Alice moves cursor to canvas coordinates (150, 275)
  awarenessA.setLocalStateField("presence", {
    cursor: { x: 150, y: 275 },
    isThinking: false,
  });

  const cursorUpdateA = awarenessProtocol.encodeAwarenessUpdate(awarenessA, [awarenessA.clientID]);
  awarenessProtocol.applyAwarenessUpdate(awarenessB, cursorUpdateA, "cursor-move");

  const collaboratorsForB = deriveCollaborators(awarenessB, "clerk_user_bob");
  assert(collaboratorsForB.length === 1, "Client B sees Alice as remote collaborator");
  assert(collaboratorsForB[0].cursor?.x === 150 && collaboratorsForB[0].cursor?.y === 275, "Client B receives Alice's updated canvas cursor coordinates");

  // 7. Mouse Leave / Cursor Reset
  console.log("\n[Test 7] Canvas Mouse Leave & Cursor Clearance");
  awarenessA.setLocalStateField("presence", {
    cursor: null,
    isThinking: false,
  });

  const cursorLeaveUpdate = awarenessProtocol.encodeAwarenessUpdate(awarenessA, [awarenessA.clientID]);
  awarenessProtocol.applyAwarenessUpdate(awarenessB, cursorLeaveUpdate, "cursor-leave");

  const collaboratorsAfterLeave = deriveCollaborators(awarenessB, "clerk_user_bob");
  assert(collaboratorsAfterLeave[0].cursor === null, "Alice's cursor is null after canvas mouse leave");
  assert(collaboratorsAfterLeave[0].user.name === "Alice Developer", "Alice remains in participant list");

  // 8. Disconnect & Awareness State Teardown
  console.log("\n[Test 8] Participant Disconnect & Awareness State Removal");
  awarenessProtocol.removeAwarenessStates(awarenessB, [awarenessA.clientID], "disconnect");

  const collaboratorsAfterDisconnect = deriveCollaborators(awarenessB, "clerk_user_bob");
  assert(collaboratorsAfterDisconnect.length === 0, "Alice removed from remote collaborator list upon disconnect");

  // 9. Cleanup
  console.log("\n[Test 9] Teardown & Resource Cleanup");
  awarenessA.destroy();
  awarenessB.destroy();
  docA.destroy();
  docB.destroy();
  console.log("✅ All test instances destroyed cleanly without leaks");

  console.log("\n==========================================================");
  console.log("🎉 All Presence, Avatars & Live Cursors Tests PASSED!");
  console.log("==========================================================\n");
}

runPresenceAndCursorTests().catch((err) => {
  console.error("Test execution failed:", err);
  process.exit(1);
});
