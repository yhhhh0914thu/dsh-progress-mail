import assert from "node:assert/strict";
import test from "node:test";
import { buildMessage, validateInvocation } from "../lib/message.js";

function args(overrides = {}) {
  return {
    jobId: "job-1",
    eventId: "event-1",
    status: "in_progress",
    taskName: "Review sample",
    progressPercent: 42,
    share:["keyResult","nextStep"],
    keyResult: "Draft ready",
    nextStep: "Review",
    ...overrides,
  };
}

test("omitting mode defaults to check", () => {
  const result = validateInvocation(args());
  assert.equal(result.ok, true);
  assert.equal(result.value.mode, "check");
});

test("an explicit supported mode is preserved", () => {
  for (const mode of ["preview", "draft", "send"]) {
    const result = validateInvocation(args({ mode }));
    assert.equal(result.ok, true);
    assert.equal(result.value.mode, mode);
  }
});

test("the near-finish 95 percent milestone is rendered in subject and body", () => {
  const result = validateInvocation(
    args({
      status: "milestone", reportedAt:"2026-01-02T03:04:05Z",
      progressPercent: 95,
      taskName: "Offline package review",
      keyResult: "Only the final manifest check remains",
    }),
  );
  assert.equal(result.ok, true);
  const message = buildMessage(result.value, new Date("2026-01-02T03:04:05.000Z"));
  assert.match(message.subject, /95%/);
  assert.match(message.subject, /阶段完成/);
  assert.match(message.text, /进度 \/ Progress: 95%/);
  assert.match(message.text, /2026-01-02T03:04:05Z/);
  assert.doesNotMatch(message.text, /job-1|event-1/);
});

test("route, credential, and unknown fields are rejected", () => {
  for (const extra of [
    { to: "other@example.invalid" },
    { ownerAddress: "other@example.invalid" },
    { smtpHost: "smtp.example.invalid" },
    { password: "not-a-real-password" },
    { mode: "send-all" },
  ]) {
    const result = validateInvocation(args(extra));
    assert.equal(result.ok, false);
  }
});

test("CRLF and C1 controls cannot enter a single-line or body field", () => {
  for (const value of [
    { taskName: "Safe\r\nBcc: other@example.invalid" },
    { taskName: "Safe\nBcc: other@example.invalid" },
    { taskName: "Safe\u2028Bcc: other@example.invalid" },
    { taskName: "Safe\u0085Bcc: other@example.invalid" },
    { keyResult: "Line\u0000Break" },
    { message: "Line\u009fBreak" },
  ]) {
    const result = validateInvocation(args(value));
    assert.equal(result.ok, false, JSON.stringify(value));
  }
});

test("multiline and unselected fields fail closed",()=>{
  for(const overrides of [{keyResult:"first\\nsecond"},{message:"not selected"},{share:[]},{share:["unknown"]}])
    assert.equal(validateInvocation(args(overrides)).ok,false);
});

test("IDs, status, progress, and field lengths fail closed", () => {
  const cases = [
    { jobId: "" },
    { jobId: " job" },
    { jobId: "job/1" },
    { eventId: "x".repeat(129) },
    { status: "done" },
    { progressPercent: -1 },
    { progressPercent: 101 },
    { progressPercent: 4.2 },
    { taskName: "x".repeat(161) },
    { keyResult: "x".repeat(1201) },
    { blocker: "x".repeat(1201) },
    { nextStep: "x".repeat(1201) },
    { message: "x".repeat(501) },
    { taskName: "   " },
  ];
  for (const value of cases) {
    const result = validateInvocation(args(value));
    assert.equal(result.ok, false, JSON.stringify(value));
  }
  assert.equal(validateInvocation(args({ taskName: "A short alias" })).ok, true);
  assert.equal(validateInvocation(args({ progressPercent: 0 })).ok, true);
  assert.equal(validateInvocation(args({ progressPercent: 100 })).ok, true);
});

test("arguments must be a plain object", () => {
  for (const value of [null, [], "text", 1, true]) {
    const result = validateInvocation(value);
    assert.equal(result.ok, false);
    assert.deepEqual(result.errors, ["arguments_type"]);
  }
});
