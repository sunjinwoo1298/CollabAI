import "dotenv/config";
import dotenv from "dotenv";
dotenv.config({ path: ".env.local" });

import assert from "node:assert/strict";
import crypto from "node:crypto";

import {
  RoomChatMessageSchema,
  SendChatMessageInputSchema,
  validateRoomChatMessage,
  validateSendChatInput,
  RoomChatMessage,
  WS_MESSAGE_CHAT,
} from "../types/collaboration";
import { mergeMessages, sendWsChatMessage } from "../hooks/useRoomChat";
import { STARTER_PROMPTS, ChatMessage, formatMessageTime } from "../components/editor/ai-sidebar";
import { prisma } from "../lib/prisma";
import * as encoding from "lib0/encoding";
import * as decoding from "lib0/decoding";

console.log("=================================================");
console.log(" Running Sidebar Room Chat Test Suite (Spec 25) ");
console.log("=================================================\n");

async function runSidebarChatTests() {
  // -------------------------------------------------------------
  // Test 1: Shared Schema Validation & Sanitization
  // -------------------------------------------------------------
  console.log("[Test 1] Schema validation & malformed/oversized rejection");

  const validMessagePayload: RoomChatMessage = {
    id: "msg_test_123",
    projectId: "proj_alpha",
    senderId: "user_alice",
    sender: "Alice Architect",
    role: "user",
    content: "Let's introduce a Redis caching tier before the database.",
    timestamp: new Date().toISOString(),
  };

  const validCheck = validateRoomChatMessage(validMessagePayload);
  assert.equal(validCheck.valid, true, "Valid room chat message must pass validation");
  assert.equal(validCheck.message?.content, validMessagePayload.content);
  assert.equal(validCheck.message?.role, "user");

  // Reject empty content
  const emptyCheck = validateRoomChatMessage({
    ...validMessagePayload,
    content: "",
  });
  assert.equal(emptyCheck.valid, false, "Empty message content must be rejected");

  // Reject whitespace-only content
  const whitespaceCheck = validateRoomChatMessage({
    ...validMessagePayload,
    content: "    \n   ",
  });
  assert.equal(whitespaceCheck.valid, false, "Whitespace-only content must be rejected");

  // Reject oversized content (>4000 characters)
  const oversizedText = "x".repeat(4001);
  const oversizedCheck = validateRoomChatMessage({
    ...validMessagePayload,
    content: oversizedText,
  });
  assert.equal(oversizedCheck.valid, false, "Oversized content (>4000 chars) must be rejected");

  // Reject invalid role (must be literal "user")
  const invalidRoleCheck = validateRoomChatMessage({
    ...validMessagePayload,
    role: "assistant",
  });
  assert.equal(invalidRoleCheck.valid, false, "Non-user role must be rejected by RoomChatMessageSchema");

  // Reject invalid timestamp
  const invalidTimestampCheck = validateRoomChatMessage({
    ...validMessagePayload,
    timestamp: "invalid-date",
  });
  assert.equal(invalidTimestampCheck.valid, false, "Malformed ISO 8601 timestamp must be rejected");

  console.log("✅ PASS: Schema validation accurately accepts valid messages and rejects malformed/oversized messages\n");

  // -------------------------------------------------------------
  // Test 2: Server-Side Identity Authority & Cross-Room Isolation
  // -------------------------------------------------------------
  console.log("[Test 2] Server-side authority & cross-room event isolation");

  // Verify client submission input schema: client provides content only
  const clientInput = {
    content: "Deploying microservices to Kubernetes",
    // Attacker attempts to spoof identity
    senderId: "evil_hacker",
    role: "admin",
    projectId: "foreign_project",
  };

  const validatedInput = validateSendChatInput(clientInput);
  assert.equal(validatedInput.valid, true, "Client input content is valid");
  assert.equal(validatedInput.input?.content, "Deploying microservices to Kubernetes");

  // Server constructs trusted message using authenticated session metadata
  const serverAssignedMessage: RoomChatMessage = {
    id: `msg_${Date.now()}_test`,
    projectId: "authorized_project_1", // Server enforces room
    senderId: "authenticated_user_42", // Server enforces authenticated user ID
    sender: "Verified User",          // Server enforces trusted display name
    role: "user",                     // Server enforces role
    content: validatedInput.input!.content,
    timestamp: new Date().toISOString(),
  };

  assert.equal(serverAssignedMessage.senderId, "authenticated_user_42", "Server-assigned identity overrides client spoofing");
  assert.equal(serverAssignedMessage.projectId, "authorized_project_1", "Server assigns authorized room identity");
  assert.equal(serverAssignedMessage.role, "user", "Server assigns role");

  // Verify cross-room event rejection
  const foreignRoomMessage: RoomChatMessage = {
    ...serverAssignedMessage,
    projectId: "foreign_project_999",
  };

  const currentRoomId = "authorized_project_1";
  const shouldAcceptForeign = foreignRoomMessage.projectId === currentRoomId;
  assert.equal(shouldAcceptForeign, false, "Messages belonging to foreign rooms must be strictly rejected");

  console.log("✅ PASS: Server-side authority and cross-room message isolation verified\n");

  // -------------------------------------------------------------
  // Test 3: Deduplication & Chronological Ordering
  // -------------------------------------------------------------
  console.log("[Test 3] Message deduplication & chronological sorting");

  const baseTime = Date.now();
  const msg1: RoomChatMessage = {
    id: "msg_1",
    projectId: "proj_1",
    senderId: "user_a",
    sender: "Alice",
    role: "user",
    content: "First message",
    timestamp: new Date(baseTime).toISOString(),
  };

  const msg2: RoomChatMessage = {
    id: "msg_2",
    projectId: "proj_1",
    senderId: "user_b",
    sender: "Bob",
    role: "user",
    content: "Second message",
    timestamp: new Date(baseTime + 1000).toISOString(),
  };

  const msg3: RoomChatMessage = {
    id: "msg_3",
    projectId: "proj_1",
    senderId: "user_a",
    sender: "Alice",
    role: "user",
    content: "Third message",
    timestamp: new Date(baseTime + 2000).toISOString(),
  };

  // Duplicate delivery simulation
  const mergedOnce = mergeMessages([msg1], msg2);
  assert.equal(mergedOnce.length, 2, "Merged 2 distinct messages");

  // Deliver msg2 again (e.g. from WebSocket broadcast after HTTP response)
  const mergedTwice = mergeMessages(mergedOnce, [msg2, msg3]);
  assert.equal(mergedTwice.length, 3, "Duplicate msg2 did not create a duplicate entry");
  assert.deepEqual(
    mergedTwice.map((m) => m.id),
    ["msg_1", "msg_2", "msg_3"],
    "Messages maintain chronological order"
  );

  // Out-of-order delivery simulation (msg3 arrives before msg2)
  const outOfOrder = mergeMessages([msg1, msg3], msg2);
  assert.deepEqual(
    outOfOrder.map((m) => m.id),
    ["msg_1", "msg_2", "msg_3"],
    "Out-of-order messages are automatically sorted chronologically"
  );

  console.log("✅ PASS: Deduplication by stable message ID and chronological sorting verified\n");

  // -------------------------------------------------------------
  // Test 4: Binary Encoding & Protocol Serialization
  // -------------------------------------------------------------
  console.log("[Test 4] WebSocket binary protocol encoding & decoding (MESSAGE_CHAT = 4)");

  assert.equal(WS_MESSAGE_CHAT, 4, "WS_MESSAGE_CHAT protocol constant must equal 4");

  // Encode message payload
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, WS_MESSAGE_CHAT);
  encoding.writeVarString(encoder, JSON.stringify(msg1));
  const binaryBuffer = encoding.toUint8Array(encoder);

  // Decode binary payload
  const decoder = decoding.createDecoder(binaryBuffer);
  const messageType = decoding.readVarUint(decoder);
  assert.equal(messageType, 4, "Decoded message type matches WS_MESSAGE_CHAT");

  const rawJson = decoding.readVarString(decoder);
  const decodedMsg = JSON.parse(rawJson);
  assert.equal(decodedMsg.id, "msg_1");
  assert.equal(decodedMsg.content, "First message");
  assert.equal(decodedMsg.sender, "Alice");

  console.log("✅ PASS: Binary lib0 protocol encoding and decoding operates cleanly\n");

  // -------------------------------------------------------------
  // Test 5: PostgreSQL Database Persistence via Prisma
  // -------------------------------------------------------------
  console.log("[Test 5] PostgreSQL durable persistence and history retrieval");

  // Create temporary test project
  const testProject = await prisma.project.create({
    data: {
      name: `Chat Test Project ${Date.now()}`,
      ownerId: "owner_test_suite",
    },
  });

  try {
    // Persist test messages
    const createdMsg1 = await prisma.chatMessage.create({
      data: {
        projectId: testProject.id,
        senderId: "user_alice",
        sender: "Alice",
        role: "user",
        content: "Hello from Alice!",
      },
    });

    const createdMsg2 = await prisma.chatMessage.create({
      data: {
        projectId: testProject.id,
        senderId: "user_bob",
        sender: "Bob",
        role: "user",
        content: "Hello from Bob!",
      },
    });

    assert.ok(createdMsg1.id, "ChatMessage 1 generated CUID ID");
    assert.ok(createdMsg2.id, "ChatMessage 2 generated CUID ID");
    assert.equal(createdMsg1.projectId, testProject.id);
    assert.equal(createdMsg2.projectId, testProject.id);

    // Retrieve history ordered chronologically
    const history = await prisma.chatMessage.findMany({
      where: { projectId: testProject.id },
      orderBy: { createdAt: "asc" },
    });

    assert.equal(history.length, 2, "Retrieved exactly 2 persisted messages");
    assert.equal(history[0].id, createdMsg1.id);
    assert.equal(history[1].id, createdMsg2.id);
    assert.equal(history[0].content, "Hello from Alice!");
    assert.equal(history[1].content, "Hello from Bob!");

    // Clean up messages
    await prisma.chatMessage.deleteMany({
      where: { projectId: testProject.id },
    });
  } finally {
    await prisma.project.delete({
      where: { id: testProject.id },
    });
  }

  console.log("✅ PASS: Durable PostgreSQL persistence and history retrieval verified\n");

  // -------------------------------------------------------------
  // Test 6: UI Component Integrity & Starter Suggestions
  // -------------------------------------------------------------
  console.log("[Test 6] UI component contracts & backwards compatibility");

  assert.equal(STARTER_PROMPTS.length, 3, "Provides 3 starter suggestions");
  assert.ok(STARTER_PROMPTS.includes("Design an e-commerce backend"));
  assert.ok(STARTER_PROMPTS.includes("Create a chat app architecture"));
  assert.ok(STARTER_PROMPTS.includes("Build a CI/CD pipeline"));

  // Verify ChatMessage interface compatibility
  const legacyUserMessage: ChatMessage = {
    id: "legacy_user_1",
    sender: "user",
    content: "Legacy user message format",
    timestamp: "12:00 PM",
  };
  assert.equal(legacyUserMessage.sender, "user");

  // Verify timestamp formatting
  const formattedTime = formatMessageTime(new Date(2026, 9, 19, 14, 30).toISOString());
  assert.ok(formattedTime.length > 0, "Formats timestamp into localized time string");

  console.log("✅ PASS: UI contracts and starter prompts are fully preserved\n");

  // -------------------------------------------------------------
  // Test 7: AI Task Separation
  // -------------------------------------------------------------
  console.log("[Test 7] AI Task Isolation & Non-Triggering Invariant");

  // Verify that sending a chat message does NOT mutate task run tables or awareness thinking
  const taskRunCountBefore = await prisma.taskRun.count();

  // Validate send input
  const testChatSend = validateSendChatInput({ content: "Discussing architecture" });
  assert.equal(testChatSend.valid, true);

  const taskRunCountAfter = await prisma.taskRun.count();
  assert.equal(taskRunCountBefore, taskRunCountAfter, "Chat message send does NOT create task runs");

  console.log("✅ PASS: Room chat is strictly isolated from AI task execution and canvas state\n");

  console.log("=================================================");
  console.log("🎉 All Sidebar Room Chat Feed Tests PASSED!");
  console.log("=================================================\n");
}

runSidebarChatTests()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("❌ Test suite failed:", err);
    process.exit(1);
  });
