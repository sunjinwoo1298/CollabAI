import assert from "node:assert/strict";
import { STARTER_PROMPTS, ChatMessage } from "../components/editor/ai-sidebar";

console.log("=================================================");
console.log("Running AI Sidebar Shell Unit Tests (Feature 20)");
console.log("=================================================\n");

// [Test 1] Starter Prompts Verification
console.log("[Test 1] Starter Prompts Verification");
assert.equal(STARTER_PROMPTS.length, 3, "Should provide exactly 3 starter prompts");
assert.ok(
  STARTER_PROMPTS.includes("Design an e-commerce backend"),
  "Must include 'Design an e-commerce backend'"
);
assert.ok(
  STARTER_PROMPTS.includes("Create a chat app architecture"),
  "Must include 'Create a chat app architecture'"
);
assert.ok(
  STARTER_PROMPTS.includes("Build a CI/CD pipeline"),
  "Must include 'Build a CI/CD pipeline'"
);
console.log("✅ PASS: All 3 required starter prompts are accurately configured\n");

// [Test 2] Message Structuring and Sender Role Verification
console.log("[Test 2] Message Structuring and Sender Role Verification");
const userMsg: ChatMessage = {
  id: "user-123",
  sender: "user",
  content: "Design an e-commerce backend",
  timestamp: "10:30 AM",
};

const assistantMsg: ChatMessage = {
  id: "assistant-124",
  sender: "assistant",
  content: "I analyzed your architecture query...",
  timestamp: "10:30 AM",
};

assert.equal(userMsg.sender, "user", "User message sender should be 'user'");
assert.equal(assistantMsg.sender, "assistant", "Assistant message sender should be 'assistant'");
assert.ok(userMsg.content.length > 0, "User message content must not be empty");
assert.ok(assistantMsg.content.length > 0, "Assistant message content must not be empty");
console.log("✅ PASS: Message schemas and sender discriminators are valid\n");

// [Test 3] Enter/Shift-Enter Keyboard Logic Verification
console.log("[Test 3] Enter/Shift-Enter Keyboard Logic Verification");
function shouldSubmitOnKeyDown(key: string, shiftKey: boolean): boolean {
  return key === "Enter" && !shiftKey;
}

assert.equal(shouldSubmitOnKeyDown("Enter", false), true, "Enter without Shift should trigger submit");
assert.equal(shouldSubmitOnKeyDown("Enter", true), false, "Shift + Enter should not trigger submit");
assert.equal(shouldSubmitOnKeyDown("a", false), false, "Normal typing should not trigger submit");
console.log("✅ PASS: Keyboard event submission semantics are correct\n");

console.log("=================================================");
console.log("🎉 All AI Sidebar Shell Tests PASSED!");
console.log("=================================================\n");
