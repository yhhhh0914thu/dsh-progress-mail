import { createHash, randomUUID } from "node:crypto";
import {
  link,
  lstat,
  mkdir,
  open,
  readFile,
  rename,
  rm,
  stat,
  unlink,
} from "node:fs/promises";
import path from "node:path";

const RECORD_VERSION = 1;
const RENAME_RETRY_DELAYS = [5, 10, 20, 40, 80];

// Accept only the UTC millisecond form emitted by Date.toISOString().
// Round-tripping rejects normalized dates such as February 30 and 24:00.
export function isLedgerTimestamp(value) {
  if (typeof value !== "string" || value.length !== 24 ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return false;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value;
}

function isMissing(error) {
  return error && (error.code === "ENOENT" || error.code === "ENOTDIR");
}

function keyFor(jobId, eventId) {
  return createHash("sha256").update(`${jobId}\u0000${eventId}`, "utf8").digest("hex");
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function writeJsonAtomic(file, value) {
  const temp = path.join(path.dirname(file), `.${path.basename(file)}.${randomUUID()}.tmp`);
  let handle;
  try {
    handle = await open(temp, "wx", 0o600);
    await handle.writeFile(JSON.stringify(value), "utf8");
    await handle.sync();
    await handle.close();
    handle = undefined;
    for (let attempt = 0; ; attempt += 1) {
      try {
        await rename(temp, file);
        break;
      } catch (error) {
        if (
          !["EPERM", "EBUSY", "EACCES"].includes(error?.code) ||
          attempt >= RENAME_RETRY_DELAYS.length
        ) {
          throw error;
        }
        await sleep(RENAME_RETRY_DELAYS[attempt]);
      }
    }
  } finally {
    if (handle) await handle.close().catch(() => {});
    await unlink(temp).catch(() => {});
  }
}

/**
 * Event claims and the rate state live outside the workspace in a
 * host-private directory. Only opaque hashes, timestamps, and state codes are
 * persisted; message text, addresses, credentials, and raw errors are not.
 */
export class DeliveryLedger {
  constructor(directory) {
    this.directory = path.resolve(directory);
    this.rateFile = path.join(this.directory, "rate.json");
    this.rateLock = path.join(this.directory, ".rate.lock");
  }

  async ensure() {
    let info;
    try {
      info = await lstat(this.directory);
    } catch (error) {
      if (!isMissing(error)) throw error;
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      info = await lstat(this.directory);
    }
    if (info.isSymbolicLink()) throw new Error("ledger directory is a symbolic link");
    if (!info.isDirectory()) throw new Error("ledger path is not a directory");
  }

  recordFile(jobId, eventId) {
    return path.join(this.directory, `event-${keyFor(jobId, eventId)}.json`);
  }

  async readRecord(jobId, eventId) {
    const file = this.recordFile(jobId, eventId);
    try {
      const parsed = JSON.parse(await readFile(file, "utf8"));
      if (
        parsed === null ||
        typeof parsed !== "object" ||
        typeof parsed.state !== "string"
      ) {
        throw new Error("invalid ledger record");
      }
      // An invalid optional timestamp must never discard a durable claim.
      for (const key of ["reservedAt", "attemptedAt", "acceptedAt", "endedAt"]) {
        if (!isLedgerTimestamp(parsed[key])) delete parsed[key];
      }
      return parsed;
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  }

  async writeRecord(jobId, eventId, record) {
    await writeJsonAtomic(this.recordFile(jobId, eventId), {
      ...record,
      version: RECORD_VERSION,
    });
  }

  async mark(jobId, eventId, patch) {
    const current = await this.readRecord(jobId, eventId);
    if (!current) throw new Error("ledger claim is missing");
    await this.writeRecord(jobId, eventId, { ...current, ...patch });
  }

  /**
   * Create a complete claim with an atomic hard link. Readers therefore never
   * observe a half-written claim. EEXIST means another invocation owns it.
   */
  async reserve(jobId, eventId, nowIso, binding) {
    const target = this.recordFile(jobId, eventId);
    const temp = path.join(this.directory, `.reserve-${keyFor(jobId, eventId)}-${randomUUID()}.tmp`);
    let handle;
    try {
      handle = await open(temp, "wx", 0o600);
      await handle.writeFile(
        JSON.stringify({
          version: RECORD_VERSION,
          state: "reserved",
          binding,
          reservedAt: nowIso,
        }),
        "utf8",
      );
      await handle.sync();
      await handle.close();
      handle = undefined;
      try {
        await link(temp, target);
        return { created: true, record: await this.readRecord(jobId, eventId) };
      } catch (error) {
        if (error?.code !== "EEXIST") throw error;
        return { created: false, record: await this.readRecord(jobId, eventId) };
      }
    } finally {
      if (handle) await handle.close().catch(() => {});
      await unlink(temp).catch(() => {});
    }
  }

  async readRate() {
    try {
      const parsed = JSON.parse(await readFile(this.rateFile, "utf8"));
      if (parsed === null || typeof parsed !== "object") {
        throw new Error("invalid rate state");
      }
      if (!Number.isSafeInteger(parsed.lastAttemptAt) || parsed.lastAttemptAt < 0 ||
          parsed.lastAttemptAt > 8640000000000000) {
        throw new Error("invalid rate timestamp");
      }
      return parsed;
    } catch (error) {
      if (isMissing(error)) return {};
      throw error;
    }
  }

  async acquireRateLock(staleMs) {
    const deadline = Date.now() + 1000;
    for (;;) {
      let handle;
      const token = randomUUID();
      try {
        handle = await open(this.rateLock, "wx", 0o600);
        try {
          await handle.writeFile(token, "utf8");
          await handle.sync();
        } catch (writeError) {
          await handle.close().catch(() => {});
          handle = undefined;
          await rm(this.rateLock, { force: true }).catch(() => {});
          throw writeError;
        }
        return { handle, token };
      } catch (error) {
        if (handle) await handle.close().catch(() => {});
        if (process.platform === "win32" && ["EPERM", "EBUSY", "EACCES"].includes(error?.code)
            && Date.now() < deadline) {
          await sleep(5);
          continue;
        }
        if (error?.code !== "EEXIST") throw error;

        let info;
        try {
          info = await stat(this.rateLock);
        } catch (statError) {
          if (isMissing(statError)) continue;
          throw statError;
        }
        if (Date.now() - info.mtimeMs > staleMs) {
          await rm(this.rateLock, { force: true });
          await sleep(5);
          continue;
        }
        // The lock only guards short local bookkeeping. Wait briefly so a
        // concurrent duplicate can be observed instead of being mislabeled as
        // a rate-lock failure; a genuinely stuck lock still fails closed.
        if (Date.now() >= deadline) return null;
        await sleep(5);
      }
    }
  }

  async releaseRateLock(lock) {
    if (!lock) return;
    // On Windows an unlinked open file can keep its name pending deletion.
    await lock.handle.close();
    try {
      const current = await readFile(this.rateLock, "utf8");
      if (current === lock.token) await rm(this.rateLock, { force: true });
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  }

  /**
   * Atomically check the rate limit, claim the event, and advance the rate
   * clock before any SMTP work starts. A duplicate does not consume a slot.
   */
  async beginAttempt({ jobId, eventId, binding, minimumIntervalMs, staleMs, now = Date.now() }) {
    await this.ensure();
    const lock = await this.acquireRateLock(staleMs);
    if (!lock) return { kind: "rate_locked" };

    try {
      // A duplicate is a read-only outcome and must not be hidden by a rate
      // window that another event consumed.
      const existing = await this.readRecord(jobId, eventId);
      if (existing) return { kind: "duplicate", record: existing };

      const rate = await this.readRate();
      if (
        Number.isFinite(rate.lastAttemptAt) &&
        now - rate.lastAttemptAt < minimumIntervalMs
      ) {
        return { kind: "rate_limited" };
      }

      const reserved = await this.reserve(jobId, eventId, new Date(now).toISOString(), binding);
      if (!reserved.created) {
        return { kind: "duplicate", record: reserved.record };
      }

      await writeJsonAtomic(this.rateFile, { version: RECORD_VERSION, lastAttemptAt: now });
      return { kind: "reserved", record: reserved.record };
    } finally {
      await this.releaseRateLock(lock);
    }
  }
}
