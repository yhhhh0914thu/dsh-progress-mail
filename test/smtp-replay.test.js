import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, existsSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const child = fileURLToPath(new URL("./smtp-child.mjs", import.meta.url));
for (const [reply, delivery, reason, count] of [
  ["drop", "unknown", "smtp_error", 1],
  ["550", "rejected", "smtp_rejected", 0],
  ["250", "accepted", "smtp_accepted", 1],
]) {
  test("SMTP DATA " + reply + " then fresh-process replay returns " + delivery, t => {
    const dir = mkdtempSync(join(tmpdir(), "smtp-replay-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const mailbox = join(dir,"mailbox.jsonl");
    const result = join(dir,"outcome.json");
    const stored = () => existsSync(mailbox)
      ? readFileSync(mailbox,"utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
    function run() {
      const proc = spawnSync(process.execPath, [child, dir, reply], {
        timeout: 15000, encoding: "utf8", windowsHide: true,
        env: { ...process.env.SystemRoot && {SystemRoot: process.env.SystemRoot}, NO_COLOR: "1" },
      });
      assert.equal(proc.status, 0, proc.stderr || proc.error?.message);
      const value = JSON.parse(readFileSync(result, "utf8"));
      unlinkSync(result);
      return value;
    }
    const first = run();
    assert.equal(first.connections, 1);
    assert.equal(first.submissions, 1);
    assert.equal(first.outcome.delivery, delivery);
    assert.equal(first.outcome.reason, reason);
    assert.equal(first.outcome.duplicate, false);
    const before = stored();
    assert.equal(before.length, count);
    const replay = run();
    assert.equal(replay.connections, 0);
    assert.equal(replay.submissions, 0);
    assert.equal(replay.outcome.delivery, delivery);
    assert.equal(replay.outcome.duplicate, true);
    assert.equal(replay.outcome.reason, "duplicate_" + delivery);
    assert.deepEqual(stored(), before);
    t.diagnostic(JSON.stringify({reply,stored:before.length,first,replay}));
  });
}
