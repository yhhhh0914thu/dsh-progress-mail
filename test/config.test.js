import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  DEFAULTS,
  mergeConfig,
  preparePassword,
  validateConfig,
} from "../lib/config.js";

async function tempDir(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "dsh-progress-mail-config-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function valid(ledgerDir) {
  return {
    ...DEFAULTS,
    enabled: true, ownerConfirmed:true, authorizationMode:"rules",
    ownerAddress: "owner@example.invalid",
    fromAddress: "progress@example.invalid",
    smtpHost: "smtp.example.invalid",
    smtpPort: 465,
    smtpSecurity: "implicit",
    smtpUsername: "progress@example.invalid",
    passwordEnv: "DSH_TEST_MAIL_PASSWORD",
    ledgerDir,
    sendRules: [{ jobId: "job-1", status: "milestone", eventId: "event-1",consent:true,binding:"a".repeat(64) }],
  };
}

test("safe defaults are disabled and do not contain an identity", () => {
  const config = mergeConfig({});
  assert.equal(config.enabled, false);
  assert.equal(config.allowApproval, false);
  assert.equal(config.ownerAddress, "");
  assert.equal(config.smtpSecurity, "implicit");
  assert.equal(config.passwordPolicy, "preserve");
  assert.deepEqual(config.sendRules, []);
  assert.ok(config.timeoutMs >= 1000);
});

test("valid config uses only the exact statuses and absolute external ledger", async (t) => {
  const dir = await tempDir(t);
  assert.deepEqual(validateConfig(valid(dir)), []);
  assert.deepEqual(validateConfig({ ...valid(dir), minIntervalMs: 0 }), []);
});

test("workspace and relative ledger paths are rejected", async (t) => {
  const dir = await tempDir(t);
  assert.ok(validateConfig({ ...valid(path.join(process.cwd(), "state")) }).includes("ledger_inside_workspace"));
  assert.ok(validateConfig({ ...valid("relative/state") }).includes("ledger_not_absolute"));
  assert.ok(validateConfig({ ...valid(dir), smtpPort: 0 }).includes("smtp_port_invalid"));
});

test("transport, identity, and timeout values fail closed", async (t) => {
  const dir = await tempDir(t);
  assert.ok(validateConfig({ ...valid(dir), ownerAddress: "owner@example.invalid\r\nBcc: x@example.invalid" }).includes("owner_invalid"));
  assert.ok(validateConfig({ ...valid(dir), smtpHost: "bad host" }).includes("smtp_host_invalid"));
  assert.ok(validateConfig({ ...valid(dir), smtpSecurity: "plain" }).includes("smtp_security_invalid"));
  assert.ok(validateConfig({ ...valid(dir), timeoutMs: 0 }).includes("timeout_range"));
  assert.ok(validateConfig({ ...valid(dir), passwordEnv: "BAD-NAME" }).includes("password_env_invalid"));
});

test("password normalization is an explicit deployment policy on any host", async (t) => {
  const dir = await tempDir(t);
  const options = {...valid(dir),passwordPolicy:"strip-ascii-spaces"};
  assert.deepEqual(validateConfig(options), []);
  assert.equal(preparePassword(options," ab cd "), "abcd");
  assert.equal(preparePassword(valid(dir)," ab cd "), " ab cd ");
  assert.ok(validateConfig({...options,ownerConfirmed:false}).includes("owner_unconfirmed"));
  assert.ok(validateConfig({...options,passwordPolicy:"automatic"}).includes("password_policy_invalid"));
});

test("a single invalid rule closes the entire rule set", async (t) => {
  const dir = await tempDir(t);
  const config = valid(dir);
  config.sendRules = [
    { jobId: "job-1", status: "milestone" },
    { jobId: "*", status: "completed" },
  ];
  assert.ok(validateConfig(config).includes("send_rule_invalid"));
  config.sendRules = "all";
  assert.ok(validateConfig(config).includes("send_rules_invalid"));
});

test("mergeConfig does not hide a malformed sendRules value", () => {
  assert.equal(mergeConfig({ sendRules: "all" }).sendRules, "all");
});
