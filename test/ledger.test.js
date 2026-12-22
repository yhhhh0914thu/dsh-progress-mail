import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DeliveryLedger } from "../lib/ledger.js";

async function tempLedger(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "dsh-progress-mail-ledger-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, ledger: new DeliveryLedger(dir) };
}

test("a reserved claim becomes a duplicate and never consumes a second slot", async (t) => {
  const { ledger } = await tempLedger(t);
  const first = await ledger.beginAttempt({
    jobId: "job-1",
    eventId: "event-1",
    minimumIntervalMs: 0,
    staleMs: 60000,
  });
  assert.equal(first.kind, "reserved");
  assert.equal(first.record.state, "reserved");

  const second = await ledger.beginAttempt({
    jobId: "job-1",
    eventId: "event-1",
    minimumIntervalMs: 0,
    staleMs: 60000,
  });
  assert.equal(second.kind, "duplicate");
  assert.equal(second.record.state, "reserved");
});

test("accepted and unknown duplicates are distinct and safe", async (t) => {
  const { ledger } = await tempLedger(t);
  await ledger.beginAttempt({
    jobId: "job-1",
    eventId: "event-accepted",
    minimumIntervalMs: 0,
    staleMs: 60000,
  });
  await ledger.mark("job-1", "event-accepted", {
    state: "accepted",
    acceptedAt: "2026-01-02T03:04:05.000Z",
  });
  const accepted = await ledger.beginAttempt({
    jobId: "job-1",
    eventId: "event-accepted",
    minimumIntervalMs: 999999,
    staleMs: 60000,
  });
  assert.equal(accepted.kind, "duplicate");
  assert.equal(accepted.record.state, "accepted");
  assert.equal(accepted.record.acceptedAt, "2026-01-02T03:04:05.000Z");

  await ledger.beginAttempt({
    jobId: "job-1",
    eventId: "event-unknown",
    minimumIntervalMs: 0,
    staleMs: 60000,
  });
  await ledger.mark("job-1", "event-unknown", { state: "unknown", reason: "smtp_error" });
  const unknown = await ledger.beginAttempt({
    jobId: "job-1",
    eventId: "event-unknown",
    minimumIntervalMs: 999999,
    staleMs: 60000,
  });
  assert.equal(unknown.kind, "duplicate");
  assert.equal(unknown.record.state, "unknown");
});

test("a same-event duplicate takes priority over another event's rate slot", async (t) => {
  const { ledger } = await tempLedger(t);
  await ledger.beginAttempt({
    jobId: "job-1",
    eventId: "event-1",
    minimumIntervalMs: 60000,
    staleMs: 60000,
  });
  await ledger.mark("job-1", "event-1", { state: "accepted" });

  const same = await ledger.beginAttempt({
    jobId: "job-1",
    eventId: "event-1",
    minimumIntervalMs: 60000,
    staleMs: 60000,
  });
  assert.equal(same.kind, "duplicate");
  assert.equal(same.record.state, "accepted");

  const other = await ledger.beginAttempt({
    jobId: "job-1",
    eventId: "event-2",
    minimumIntervalMs: 60000,
    staleMs: 60000,
  });
  assert.equal(other.kind, "rate_limited");
});

test("the rate clock advances only for a newly reserved event", async (t) => {
  const { ledger } = await tempLedger(t);
  const now = Date.now();
  const first = await ledger.beginAttempt({
    jobId: "job-1",
    eventId: "event-1",
    minimumIntervalMs: 0,
    staleMs: 60000,
    now,
  });
  assert.equal(first.kind, "reserved");

  const tooSoon = await ledger.beginAttempt({
    jobId: "job-1",
    eventId: "event-2",
    minimumIntervalMs: 60000,
    staleMs: 60000,
    now: now + 1000,
  });
  assert.equal(tooSoon.kind, "rate_limited");

  const later = await ledger.beginAttempt({
    jobId: "job-1",
    eventId: "event-3",
    minimumIntervalMs: 60000,
    staleMs: 60000,
    now: now + 60000,
  });
  assert.equal(later.kind, "reserved");
});

test("concurrent calls produce one owner and one duplicate", async (t) => {
  const { ledger } = await tempLedger(t);
  const results = await Promise.all([
    ledger.beginAttempt({
      jobId: "job-concurrent",
      eventId: "event-1",
      minimumIntervalMs: 0,
      staleMs: 60000,
    }),
    ledger.beginAttempt({
      jobId: "job-concurrent",
      eventId: "event-1",
      minimumIntervalMs: 0,
      staleMs: 60000,
    }),
  ]);
  assert.deepEqual(results.map((entry) => entry.kind).sort(), ["duplicate", "reserved"]);
});

test("concurrent claims survive transient Windows rename contention across repeated rounds", async (t) => {
  const { dir } = await tempLedger(t);
  const first = new DeliveryLedger(dir);
  const second = new DeliveryLedger(dir);
  const jobId = "job-rename-retry";

  for (let round = 0; round < 8; round += 1) {
    const eventId = `event-${round}`;
    const results = await Promise.all([
      first.beginAttempt({
        jobId,
        eventId,
        minimumIntervalMs: 0,
        staleMs: 60000,
      }),
      second.beginAttempt({
        jobId,
        eventId,
        minimumIntervalMs: 0,
        staleMs: 60000,
      }),
    ]);

    assert.equal(results.filter((entry) => entry.kind === "reserved").length, 1);
    assert.equal(results.filter((entry) => entry.kind === "duplicate").length, 1);

    const winner = results[0].kind === "reserved" ? first : second;
    await winner.mark(jobId, eventId, { state: "attempting" });
    await winner.mark(jobId, eventId, {
      state: "accepted",
      acceptedAt: new Date().toISOString(),
    });

    const final = await winner.readRecord(jobId, eventId);
    assert.equal(final.state, "accepted");
  }
});

test("a fresh ledger instance observes an accepted claim", async (t) => {
  const { dir, ledger } = await tempLedger(t);
  await ledger.beginAttempt({
    jobId: "job-restart",
    eventId: "event-1",
    minimumIntervalMs: 0,
    staleMs: 60000,
  });
  await ledger.mark("job-restart", "event-1", { state: "accepted" });

  const restarted = new DeliveryLedger(dir);
  const result = await restarted.beginAttempt({
    jobId: "job-restart",
    eventId: "event-1",
    minimumIntervalMs: 60000,
    staleMs: 60000,
  });
  assert.equal(result.kind, "duplicate");
  assert.equal(result.record.state, "accepted");
});

test("a held rate lock fails closed, and a stale lock is recovered", async (t) => {
  const { ledger } = await tempLedger(t);
  await writeFile(ledger.rateLock, "held-by-another-process", { mode: 0o600 });

  const locked = await ledger.beginAttempt({
    jobId: "job-lock",
    eventId: "event-1",
    minimumIntervalMs: 0,
    staleMs: 60000,
  });
  assert.equal(locked.kind, "rate_locked");

  const old = new Date(Date.now() - 120000);
  await utimes(ledger.rateLock, old, old);
  const recovered = await ledger.beginAttempt({
    jobId: "job-lock",
    eventId: "event-1",
    minimumIntervalMs: 0,
    staleMs: 60000,
  });
  assert.equal(recovered.kind, "reserved");
});

test("ledger files never contain message, owner, credential, or raw error text", async (t) => {
  const { dir, ledger } = await tempLedger(t);
  const secrets = [
    "owner@example.invalid",
    "not-a-real-password",
    "Private task name",
    "private body text",
    "synthetic raw SMTP error",
  ];
  await ledger.beginAttempt({
    jobId: "job-secret",
    eventId: "event-secret",
    minimumIntervalMs: 0,
    staleMs: 60000,
  });
  await ledger.mark("job-secret", "event-secret", {
    state: "unknown",
    reason: "smtp_error",
    endedAt: new Date().toISOString(),
  });

  const names = await readdir(dir);
  for (const name of names) {
    const contents = await readFile(path.join(dir, name), "utf8");
    for (const secret of secrets) {
      assert.doesNotMatch(contents, new RegExp(secret.replaceAll(".", "\\.")));
    }
    assert.match(contents, /"state":"(?:reserved|unknown|accepted)"|"lastAttemptAt"/);
  }
});

test("a malformed numeric rate clock blocks a new claim",async t=>{
  const {ledger}=await tempLedger(t);
  for(const lastAttemptAt of [null,-1,0.5,"sample",8640000000000001,undefined]) {
    await writeFile(ledger.rateFile,JSON.stringify({lastAttemptAt}));
    await assert.rejects(ledger.beginAttempt({
      jobId:"demo",eventId:"test",minimumIntervalMs:0,staleMs:60000
    }), /invalid rate timestamp/);
    assert.equal(await ledger.readRecord("demo","test"),null);
  }
});

