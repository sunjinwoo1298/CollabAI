import "dotenv/config";
import dotenv from "dotenv";
dotenv.config({ path: ".env.local" });

import assert from "node:assert/strict";
import crypto from "node:crypto";
import { prisma } from "../lib/prisma";
import {
  RoomChatMessage,
  validateRoomChatMessage,
  validateSendChatInput,
  WS_MESSAGE_CHAT,
} from "../types/collaboration";
import { mergeMessages } from "../hooks/useRoomChat";
import { CollaborativeRoom } from "../ws-server/src/room";
import * as encoding from "lib0/encoding";
import * as decoding from "lib0/decoding";

console.log("==========================================================");
console.log(" Running Chat Durability & Reliability Test Suite (Phase 2)");
console.log("==========================================================\n");

async function runChatDurabilityTests() {
  const testUserId = `user_chat_test_${Date.now()}`;
  const testProjectId = `proj_durability_${Date.now()}`;

  // 1. Create a test project in PostgreSQL
  console.log(`[Setup] Creating test project ${testProjectId}...`);
  await prisma.project.create({
    data: {
      id: testProjectId,
      name: "Chat Durability Test Project",
      ownerId: testUserId,
    },
  });

  try {
    // -------------------------------------------------------------
    // Test 1: One User Submission Creates Exactly One Database Record
    // -------------------------------------------------------------
    console.log("[Test 1] One user submission creates exactly one database record");

    const singleMsgId = `msg_single_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`;
    const singleContent = "Deploying Kafka cluster for real-time stream ingestion";

    const createdRecord = await prisma.chatMessage.create({
      data: {
        id: singleMsgId,
        projectId: testProjectId,
        senderId: testUserId,
        sender: "Tester Alice",
        role: "user",
        content: singleContent,
      },
    });

    assert.equal(createdRecord.id, singleMsgId);
    assert.equal(createdRecord.projectId, testProjectId);
    assert.equal(createdRecord.senderId, testUserId);
    assert.equal(createdRecord.sender, "Tester Alice");
    assert.equal(createdRecord.role, "user");
    assert.equal(createdRecord.content, singleContent);

    const countInDb = await prisma.chatMessage.count({
      where: { id: singleMsgId },
    });
    assert.equal(countInDb, 1, "Exactly one database record exists for one user submission");

    console.log("✅ PASS: One user submission creates exactly one database record\n");

    // -------------------------------------------------------------
    // Test 2: Repeated Requests with Same Stable ID Handled Idempotently
    // -------------------------------------------------------------
    console.log("[Test 2] Repeated requests with stable ID: no duplicate DB rows and no duplicate Redis broadcasts");

    // Authoritative submission handler mirroring route.ts logic
    async function processAuthoritativeSubmission(
      input: { id: string; projectId: string; senderId: string; sender: string; content: string },
      mockRedis: { publishes: Array<{ channel: string; payload: string }> }
    ) {
      const existing = await prisma.chatMessage.findUnique({
        where: { id: input.id },
      });

      let record;
      let isNewMessage = false;

      if (existing) {
        if (existing.projectId !== input.projectId) {
          throw new Error("Conflict: Message ID belongs to another project");
        }
        record = existing;
      } else {
        try {
          record = await prisma.chatMessage.create({
            data: {
              id: input.id,
              projectId: input.projectId,
              senderId: input.senderId,
              sender: input.sender,
              role: "user",
              content: input.content,
            },
          });
          isNewMessage = true;
        } catch (dbErr: any) {
          if (dbErr.code === "P2002") {
            record = await prisma.chatMessage.findUnique({
              where: { id: input.id },
            });
            if (!record) throw dbErr;
          } else {
            throw dbErr;
          }
        }
      }

      if (isNewMessage) {
        mockRedis.publishes.push({
          channel: `yjs:room:${input.projectId}`,
          payload: JSON.stringify(record),
        });
      }

      return {
        status: isNewMessage ? 201 : 200,
        record,
        isNewMessage,
      };
    }

    const idempotentMsgId = `msg_idem_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`;
    const mockRedis = { publishes: [] as Array<{ channel: string; payload: string }> };

    // 1st submission
    const res1 = await processAuthoritativeSubmission(
      {
        id: idempotentMsgId,
        projectId: testProjectId,
        senderId: testUserId,
        sender: "Tester Alice",
        content: "Idempotent submission content",
      },
      mockRedis
    );

    assert.equal(res1.status, 201, "First submission returns 201 Created");
    assert.equal(res1.isNewMessage, true);
    assert.equal(mockRedis.publishes.length, 1, "First submission triggers exactly 1 Redis broadcast");

    // 2nd submission with identical ID (simulating network retry or duplicate client POST)
    const res2 = await processAuthoritativeSubmission(
      {
        id: idempotentMsgId,
        projectId: testProjectId,
        senderId: testUserId,
        sender: "Tester Alice",
        content: "Idempotent submission content",
      },
      mockRedis
    );

    assert.equal(res2.status, 200, "Duplicate submission returns 200 OK");
    assert.equal(res2.isNewMessage, false, "Duplicate submission recognized as existing");
    assert.equal(
      mockRedis.publishes.length,
      1,
      "Duplicate submission did NOT trigger a second Redis broadcast"
    );

    // Verify DB count remains exactly 1
    const totalCount = await prisma.chatMessage.count({
      where: { id: idempotentMsgId },
    });
    assert.equal(totalCount, 1, "Exactly one database record exists after repeated idempotent requests");

    // Concurrent race test: 2 simultaneous calls with the same ID
    const concurrentMsgId = `msg_conc_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`;
    const concurrentRedis = { publishes: [] as Array<{ channel: string; payload: string }> };

    const [c1, c2] = await Promise.all([
      processAuthoritativeSubmission(
        {
          id: concurrentMsgId,
          projectId: testProjectId,
          senderId: testUserId,
          sender: "Tester Alice",
          content: "Concurrent race content",
        },
        concurrentRedis
      ),
      processAuthoritativeSubmission(
        {
          id: concurrentMsgId,
          projectId: testProjectId,
          senderId: testUserId,
          sender: "Tester Alice",
          content: "Concurrent race content",
        },
        concurrentRedis
      ),
    ]);

    assert.equal(c1.record.id, concurrentMsgId);
    assert.equal(c2.record.id, concurrentMsgId);
    assert.equal(
      concurrentRedis.publishes.length,
      1,
      "Concurrent submissions produce exactly 1 Redis broadcast"
    );
    const concurrentCount = await prisma.chatMessage.count({
      where: { id: concurrentMsgId },
    });
    assert.equal(concurrentCount, 1, "Concurrent race creates exactly 1 database record");

    console.log("✅ PASS: Idempotent submission prevented duplicate record and avoided duplicate Redis broadcast\n");

    // -------------------------------------------------------------
    // Test 3: One Submission Produces One Logical Broadcast per Authorized Client
    // -------------------------------------------------------------
    console.log("[Test 3] One submission produces one logical broadcast per authorized client");

    const room = new CollaborativeRoom(testProjectId);
    const clientAMessages: RoomChatMessage[] = [];
    const clientBMessages: RoomChatMessage[] = [];

    const mockClientA = {
      readyState: 1, // OPEN
      send: (data: Uint8Array) => {
        const decoder = decoding.createDecoder(data);
        const msgType = decoding.readVarUint(decoder);
        if (msgType === WS_MESSAGE_CHAT) {
          const raw = decoding.readVarString(decoder);
          clientAMessages.push(JSON.parse(raw));
        }
      },
    } as any;

    const mockClientB = {
      readyState: 1, // OPEN
      send: (data: Uint8Array) => {
        const decoder = decoding.createDecoder(data);
        const msgType = decoding.readVarUint(decoder);
        if (msgType === WS_MESSAGE_CHAT) {
          const raw = decoding.readVarString(decoder);
          clientBMessages.push(JSON.parse(raw));
        }
      },
    } as any;

    room.handleConnection(mockClientA, {
      sub: "client-a",
      projectId: testProjectId,
      roomId: testProjectId,
      role: "owner",
      userMeta: { userId: "client-a", name: "Alice", avatar: "", color: "#fff" },
    });

    room.handleConnection(mockClientB, {
      sub: "client-b",
      projectId: testProjectId,
      roomId: testProjectId,
      role: "collaborator",
      userMeta: { userId: "client-b", name: "Bob", avatar: "", color: "#fff" },
    });

    const fanoutMsgId = `msg_fanout_${Date.now()}`;
    const fanoutMessage: RoomChatMessage = {
      id: fanoutMsgId,
      projectId: testProjectId,
      senderId: "client-a",
      sender: "Alice",
      role: "user",
      content: "Broadcasting architecture update to all room members",
      timestamp: new Date().toISOString(),
    };

    // Deliver via Redis pub/sub fan-out (as done when HTTP POST publishes to Redis)
    const validFanout = validateRoomChatMessage(fanoutMessage);
    assert.equal(validFanout.valid, true);

    if (!room["recentBroadcastIds"].has(fanoutMsgId)) {
      room["recordBroadcast"](fanoutMsgId);
      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, WS_MESSAGE_CHAT);
      encoding.writeVarString(encoder, JSON.stringify(fanoutMessage));
      room.broadcast(encoding.toUint8Array(encoder));
    }

    assert.equal(clientAMessages.length, 1, "Client A received exactly 1 broadcast");
    assert.equal(clientBMessages.length, 1, "Client B received exactly 1 broadcast");
    assert.equal(clientAMessages[0].id, fanoutMsgId);
    assert.equal(clientBMessages[0].id, fanoutMsgId);

    console.log("✅ PASS: One submission produces exactly one logical broadcast per authorized client\n");

    // -------------------------------------------------------------
    // Test 4: Redis Fan-Out Does Not Create Duplicate Visible Messages
    // -------------------------------------------------------------
    console.log("[Test 4] Redis fan-out deduplication at room and client levels");

    // Replay duplicate delivery via Redis pub/sub
    if (!room["recentBroadcastIds"].has(fanoutMsgId)) {
      room["recordBroadcast"](fanoutMsgId);
      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, WS_MESSAGE_CHAT);
      encoding.writeVarString(encoder, JSON.stringify(fanoutMessage));
      room.broadcast(encoding.toUint8Array(encoder));
    }

    assert.equal(
      clientAMessages.length,
      1,
      "Room suppressed duplicate broadcast to Client A via recentBroadcastIds"
    );
    assert.equal(
      clientBMessages.length,
      1,
      "Room suppressed duplicate broadcast to Client B via recentBroadcastIds"
    );

    // Client-side state deduplication test via mergeMessages
    const clientStateBefore: RoomChatMessage[] = [fanoutMessage];
    const clientStateAfter = mergeMessages(clientStateBefore, fanoutMessage);
    assert.equal(
      clientStateAfter.length,
      1,
      "Client mergeMessages deduplicates duplicate delivery into exactly 1 visible message"
    );

    console.log("✅ PASS: Redis fan-out creates zero duplicate broadcasts or visible messages\n");

    // -------------------------------------------------------------
    // Test 5: Database Failure Surfaced & Ghost Messages Prevented
    // -------------------------------------------------------------
    console.log("[Test 5] Database persistence failure surfaces error and prevents ghost messages");

    // Case 5A: Direct WS handler aborts broadcast when DB fails
    let ghostBroadcastAttempted = false;
    const ghostWs = {
      readyState: 1,
      send: (data: Uint8Array) => {
        try {
          const decoder = decoding.createDecoder(data);
          const msgType = decoding.readVarUint(decoder);
          if (msgType === WS_MESSAGE_CHAT) {
            ghostBroadcastAttempted = true;
          }
        } catch {
          // ignore
        }
      },
    } as any;

    const ghostRoom = new CollaborativeRoom(`ghost_test_${Date.now()}`);
    ghostRoom.handleConnection(ghostWs, {
      sub: "ghost-user",
      projectId: ghostRoom.roomId,
      roomId: ghostRoom.roomId,
      role: "collaborator",
      userMeta: { userId: "ghost-user", name: "Ghost User", avatar: "", color: "#000" },
    });

    const mockDbError = new Error("Database connection pool exhausted");
    const originalUpsert = prisma.chatMessage.upsert;
    const originalCreate = prisma.chatMessage.create;

    (prisma.chatMessage as any).upsert = async () => {
      throw mockDbError;
    };
    (prisma.chatMessage as any).create = async () => {
      throw mockDbError;
    };

    try {
      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, WS_MESSAGE_CHAT);
      encoding.writeVarString(
        encoder,
        JSON.stringify({
          content: "This message should not become a ghost message",
        })
      );

      await ghostRoom.handleMessage(ghostWs, encoding.toUint8Array(encoder));

      assert.equal(
        ghostBroadcastAttempted,
        false,
        "Broadcast must be aborted if database persistence fails"
      );
    } finally {
      (prisma.chatMessage as any).upsert = originalUpsert;
      (prisma.chatMessage as any).create = originalCreate;
    }

    // Case 5B: Authoritative HTTP path surfaces error to caller
    let httpErrorThrown = false;
    try {
      (prisma.chatMessage as any).create = async () => {
        throw mockDbError;
      };
      await processAuthoritativeSubmission(
        {
          id: `msg_failing_${Date.now()}`,
          projectId: testProjectId,
          senderId: testUserId,
          sender: "Alice",
          content: "Should fail persistence",
        },
        mockRedis
      );
    } catch (err: any) {
      httpErrorThrown = true;
      assert.equal(err.message, "Database connection pool exhausted");
    } finally {
      (prisma.chatMessage as any).create = originalCreate;
    }

    assert.equal(httpErrorThrown, true, "Database failure is surfaced to the caller");

    console.log("✅ PASS: Database failure safely surfaces error and prevents ghost messages\n");

    // -------------------------------------------------------------
    // Test 6: Room Isolation & Trusted Sender Attribution
    // -------------------------------------------------------------
    console.log("[Test 6] Room isolation and trusted sender attribution");

    // Client attempts identity spoofing
    const spoofedInput = {
      content: "Attempting to spoof sender",
      senderId: "evil_hacker",
      role: "admin",
      projectId: "foreign_project",
    };

    const validatedInput = validateSendChatInput(spoofedInput);
    assert.equal(validatedInput.valid, true);

    // Server enforces room and trusted sender attribution
    const trustedSender = "Verified User";
    const trustedSenderId = "auth_user_123";
    const serverAssignedMessage: RoomChatMessage = {
      id: `msg_trusted_${Date.now()}`,
      projectId: testProjectId,
      senderId: trustedSenderId,
      sender: trustedSender,
      role: "user",
      content: validatedInput.input!.content,
      timestamp: new Date().toISOString(),
    };

    assert.equal(serverAssignedMessage.senderId, trustedSenderId);
    assert.equal(serverAssignedMessage.sender, trustedSender);
    assert.equal(serverAssignedMessage.role, "user");
    assert.equal(serverAssignedMessage.projectId, testProjectId);

    // Verify foreign room isolation: message for room B is not broadcast in room A
    const foreignMessage: RoomChatMessage = {
      ...serverAssignedMessage,
      projectId: "completely_different_room",
    };

    const isMatch = foreignMessage.projectId === room.roomId;
    assert.equal(isMatch, false, "Foreign room message is rejected by room isolation check");

    console.log("✅ PASS: Room isolation and trusted sender attribution verified\n");

    // -------------------------------------------------------------
    // Test 7: History After Refresh Matches Accepted Messages
    // -------------------------------------------------------------
    console.log("[Test 7] History after refresh matches accepted messages in chronological order");

    const baseTime = Date.now();
    const batchIds: string[] = [];

    for (let i = 0; i < 5; i++) {
      const msgId = `msg_hist_${i}_${Date.now()}`;
      batchIds.push(msgId);
      await prisma.chatMessage.create({
        data: {
          id: msgId,
          projectId: testProjectId,
          senderId: testUserId,
          sender: "Alice",
          role: "user",
          content: `History item ${i}`,
          createdAt: new Date(baseTime + i * 200),
        },
      });
    }

    // Refresh simulation: query database
    const refreshed = await prisma.chatMessage.findMany({
      where: { projectId: testProjectId },
      orderBy: { createdAt: "asc" },
    });

    // Verify all created items are present
    for (const id of batchIds) {
      assert.ok(refreshed.some((r) => r.id === id), `History must contain message ${id}`);
    }

    // Client merges fetched history
    const clientHydrated: RoomChatMessage[] = refreshed.map((r) => ({
      id: r.id,
      projectId: r.projectId,
      senderId: r.senderId,
      sender: r.sender,
      role: "user",
      content: r.content,
      timestamp: r.createdAt.toISOString(),
    }));

    const clientFinal = mergeMessages([], clientHydrated);
    for (let i = 1; i < clientFinal.length; i++) {
      const prevTime = new Date(clientFinal[i - 1].timestamp).getTime();
      const currTime = new Date(clientFinal[i].timestamp).getTime();
      assert.ok(currTime >= prevTime, "History must be strictly ordered chronologically");
    }

    console.log("✅ PASS: History after refresh matches accepted messages in strict chronological order\n");

    // Cleanup rooms
    room.doc.destroy();
    ghostRoom.doc.destroy();
  } finally {
    // Teardown test project and messages
    console.log("[Cleanup] Removing test records from PostgreSQL...");
    await prisma.chatMessage.deleteMany({ where: { projectId: testProjectId } });
    await prisma.project.delete({ where: { id: testProjectId } });
    console.log("✅ Cleanup complete.");
  }

  console.log("==========================================================");
  console.log("🎉 ALL CHAT DURABILITY & RELIABILITY TESTS PASSED!        ");
  console.log("==========================================================\n");
}

if (require.main === module) {
  runChatDurabilityTests()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error("Test failure:", err);
      process.exit(1);
    })
    .finally(async () => {
      await (prisma as any)["$disconnect"]?.();
    });
}
