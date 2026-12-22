import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { authorizeSend, evaluateRules } from "../lib/authorization.js";
import { DEFAULTS } from "../lib/config.js";
import { mockApproval, consentFor } from "./helpers.js";

async function tempConfig(t, overrides = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "dsh-progress-mail-auth-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config = {
    ...DEFAULTS,
    enabled: true, ownerConfirmed:true, authorizationMode:"rules",
    ownerAddress: "owner@example.invalid",
    fromAddress: "progress@example.invalid",
    smtpHost: "smtp.example.invalid",
    smtpPort: 465,
    smtpSecurity: "implicit",
    smtpUsername: "progress@example.invalid",
    passwordEnv: "DSH_TEST_MAIL_PASSWORD",
    ledgerDir: dir,
    sendRules: [],
    ...overrides,
  };
  if (!Object.hasOwn(overrides,"sendRules")) config.sendRules = [consentFor(config,value())];
  return config;
}

function value(overrides = {}) {
  return {
    jobId: "job-1",
    eventId: "event-1",
    status: "milestone",
    ...overrides,
  };
}

const agent = { id: "agent-test" };

test("every consent is explicit and specific to one complete event",async t => {
  const settings = await tempConfig(t);
  for(const key of ["consent","binding","jobId","status","eventId"]) {
    const rule={...settings.sendRules[0]};
    delete rule[key];
    assert.equal(evaluateRules({...settings,sendRules:[rule]},value()).status,"invalid");
  }
});
test("owner, sender, route, event and rendered content are bound",async t => {
  const settings = await tempConfig(t);
  assert.equal(evaluateRules(settings,value()).status,"matched");
  for(const diff of [{jobId:"other"},{eventId:"other"},{status:"completed"},{taskName:"changed"},{progressPercent:95}])
    assert.equal(evaluateRules(settings,value(diff)).status,"no_match");
  for(const diff of [{ownerAddress:"other@example.invalid"},{fromAddress:"bot@example.invalid"},{smtpHost:"other.example.invalid"}])
    assert.equal(evaluateRules({...settings,...diff},value()).status,"no_match");
});

test("wildcards and invalid rules close the entire rule set", async (t) => {
  for (const sendRules of [
    [{ jobId: "*", status: "milestone" }],
    [{ jobId: "job-1", status: "*" }],
    [{ jobId: "job-1", status: "milestone", eventId: "*" }],
    [{ jobId: "job-1", status: "milestone", to: "owner@example.invalid" }],
    "all",
  ]) {
    const settings = await tempConfig(t, { sendRules });
    assert.equal(evaluateRules(settings, value()).status, "invalid");
  }
});

test("a matched rule authorizes without asking for approval", async (t) => {
  const settings = await tempConfig(t);
  const approval = mockApproval("rejected");
  const result = await authorizeSend({
    settings,
    value: value(),
    approval,
    agent,
    callId: "call-1",
  });
  assert.deepEqual(result, { ok: true, method: "rule" });
  assert.equal(approval.requests.length, 0);
});

test("no rule and approval disabled fails closed", async (t) => {
  const settings = await tempConfig(t, { sendRules: [] });
  const approval = mockApproval("allowed-once");
  const result = await authorizeSend({
    settings,
    value: value(),
    approval,
    agent,
    callId: "call-1",
  });
  assert.deepEqual(result, { ok: false, reason: "authorization_required" });
  assert.equal(approval.requests.length, 0);
});

test("approval is used only when explicitly enabled and a real service exists", async (t) => {
  const settings = await tempConfig(t, { sendRules: [], authorizationMode: "approval" });
  const approval = mockApproval("allowed-once");
  const result = await authorizeSend({
    settings,
    value: value(),
    approval,
    agent,
    callId: "call-1",
  });
  assert.deepEqual(result, { ok: true, method: "approval" });
  assert.equal(approval.requests.length, 1);
  assert.equal(approval.requests[0].agent, agent);
  assert.equal(approval.requests[0].toolName, "progress_mail");
  assert.equal(approval.requests[0].callId, "call-1");
  assert.match(approval.requests[0].reason, /To: owner@example\.invalid/);

  const unavailable = await authorizeSend({
    settings,
    value: value(),
    approval: undefined,
    agent,
    callId: "call-2",
  });
  assert.deepEqual(unavailable, { ok: false, reason: "approval_unavailable" });
});

test("every approval outcome maps to one safe reason", async (t) => {
  const settings = await tempConfig(t, { sendRules: [], authorizationMode: "approval" });
  const expected = [
    ["rejected", "approval_rejected"],
    ["cancelled", "approval_cancelled"],
    ["unavailable", "approval_unavailable"],
    ["not-an-outcome", "approval_unavailable"],
  ];
  for (const [outcome, reason] of expected) {
    const result = await authorizeSend({
      settings,
      value: value(),
      approval: mockApproval(outcome),
      agent,
      callId: "call-1",
    });
    assert.deepEqual(result, { ok: false, reason });
  }
});

test("missing agent, thrown approval, and aborted signal fail closed", async (t) => {
  const settings = await tempConfig(t, { sendRules: [], authorizationMode: "approval" });
  assert.deepEqual(
    await authorizeSend({
      settings,
      value: value(),
      approval: mockApproval("allowed-once"),
      callId: "call-1",
    }),
    { ok: false, reason: "approval_unavailable" },
  );

  const throwing = {
    async request() {
      throw new Error("synthetic approval transport failure");
    },
  };
  assert.deepEqual(
    await authorizeSend({
      settings,
      value: value(),
      approval: throwing,
      agent,
      callId: "call-1",
    }),
    { ok: false, reason: "approval_unavailable" },
  );

  const controller = new AbortController();
  controller.abort();
  assert.deepEqual(
    await authorizeSend({
      settings,
      value: value(),
      approval: mockApproval("allowed-once"),
      agent,
      callId: "call-1",
      signal: controller.signal,
    }),
    { ok: false, reason: "cancelled" },
  );
});
