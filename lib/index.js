import { defineTool } from "@deepseek-ai/dsh-tools";
import { prepare, authorizeSend } from "./authorization.js";
import {
  Config,
  DEFAULTS,
  mergeConfig,
  readPassword,
  validateConfig,
} from "./config.js";
import { DeliveryLedger, isLedgerTimestamp } from "./ledger.js";
import { buildMessage, MODES, validateInvocation } from "./message.js";
import {
  classifyResult,
  createSmtpTransport,
} from "./smtp.js";

const TOOL_NAME = "progress_mail";

const REASONS = [
  "checked",
  "privacy_blocked",
  "event_conflict",
  "preview_only",
  "draft_only",
  "delivery_disabled",
  "config_invalid",
  "credentials_unavailable",
  "authorization_required",
  "approval_rejected",
  "approval_cancelled",
  "approval_unavailable",
  "rate_limited",
  "rate_locked",
  "duplicate_reserved",
  "duplicate_unknown",
  "duplicate_rejected",
  "duplicate_accepted",
  "ledger_unavailable",
  "smtp_accepted",
  "smtp_error",
  "smtp_rejected",
  "smtp_timeout",
  "smtp_not_accepted",
  "cancelled",
];

const OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    mode: { type: "string", enum: [...MODES], required: true },
    delivery: {
      type: "string",
      enum: ["accepted", "rejected", "not_attempted", "unknown"],
      required: true,
    },
    duplicate: { type: "boolean", required: true },
    reason: { type: "string", enum: REASONS },
    binding: { type: "string" },
    warning: { type: "string" },
    subject: { type: "string" },
    text: { type: "string" },
    acceptedAt: { type: "string" },
  },
};

function result(mode, delivery, reason, extra = {}) {
  return {
    mode,
    delivery,
    duplicate: Boolean(extra.duplicate),
    reason,
    ...(extra.binding ? {binding:extra.binding} : {}),
    ...(extra.warning ? {warning:extra.warning} : {}),
    ...(extra.subject === undefined ? {} : { subject: extra.subject }),
    ...(extra.text === undefined ? {} : { text: extra.text }),
    ...(isLedgerTimestamp(extra.acceptedAt) ? { acceptedAt: extra.acceptedAt } : {}),
  };
}

function notAttempted(mode, reason, extra = {}) {
  return result(mode, "not_attempted", reason, extra);
}

function service(ctx, name) {
  try {
    return typeof ctx.get === "function" ? ctx.get(name) : undefined;
  } catch {
    return undefined;
  }
}

function closeTransport(transport) {
  if (!transport || typeof transport.close !== "function") return Promise.resolve();
  const closing = Promise.resolve()
    .then(() => transport.close())
    .catch(() => {});
  return Promise.race([
    closing,
    new Promise((resolve) => setTimeout(resolve, 1000)),
  ]);
}

async function sendWithTimeout(transport, envelope, timeoutMs, signal) {
  if (signal?.aborted) {
    const error = new Error("SMTP operation aborted before send");
    error.code = "DSH_SMTP_ABORTED";
    throw error;
  }

  let timer;
  let removeAbort = () => {};
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error("SMTP operation timed out");
      error.code = "DSH_SMTP_TIMEOUT";
      reject(error);
    }, timeoutMs);
  });
  const aborted = new Promise((_, reject) => {
    if (!signal || typeof signal.addEventListener !== "function") return;
    const onAbort = () => {
      const error = new Error("SMTP operation aborted");
      error.code = "DSH_SMTP_ABORTED";
      reject(error);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    removeAbort = () => signal.removeEventListener("abort", onAbort);
    if (signal.aborted) onAbort();
  });

  const sending = Promise.resolve().then(() => transport.sendMail(envelope));
  // The race owns the result; this branch only prevents an unhandled rejection
  // if the transport settles after a timeout or cancellation wins.
  sending.catch(() => {});

  try {
    return await Promise.race([sending, timeout, aborted]);
  } finally {
    clearTimeout(timer);
    removeAbort();
  }
}

function duplicateResult(mode, record) {
  const state = record?.state;
  if (state === "rejected") {
    return result(mode, "rejected", "duplicate_rejected", { duplicate: true });
  }
  if (state === "accepted") {
    return result(mode, "accepted", "duplicate_accepted", {
      duplicate: true,
      acceptedAt: record.acceptedAt,
    });
  }
  if (state === "attempting" || state === "unknown") {
    return result(mode, "unknown", "duplicate_unknown", { duplicate: true });
  }
  return notAttempted(mode, "duplicate_reserved", { duplicate: true });
}

function render(value) {
  if (
    (value.mode === "preview" || value.mode === "draft") &&
    typeof value.subject === "string" &&
    typeof value.text === "string"
  ) {
    const head =
      value.mode === "preview"
        ? "Preview only. Nothing was sent and no recipient or SMTP setting was checked."
        : "Draft only. Nothing was sent.";
    return [
      {
        type: "text",
        text: `${head}\n${value.warning}\nBinding: ${value.binding ?? 'unconfigured'}\n\nSubject: ${value.subject}\n\n${value.text}`,
      },
    ];
  }

  if (value.delivery === "rejected") {
    return [{ type: "text", text: value.duplicate
      ? "Previously rejected by SMTP. No new attempt was made."
      : "The SMTP server rejected this submission. Do not retry automatically." }];
  }
  const head =
    value.delivery === "accepted"
      ? value.duplicate
        ? "No new message was sent. This event is already recorded as accepted."
        : "The SMTP server accepted one message for this event."
      : value.delivery === "unknown"
        ? "Delivery outcome is unknown. Do not retry this event automatically; check the owner mailbox first."
        : "No message was sent.";
  return [
    {
      type: "text",
      text: `${head}${value.reason ? ` Reason: ${value.reason}.` : ""}`,
    },
  ];
}

function makeDescription() {
  return [
    "Send an explicit task progress email to the fixed owner configured by the deployment.",
    "Default check returns no text. Preview and draft show content that the host may store. Supply only approved short public fields. No secrets, paths, email addresses, logs, chat or private data.",
    "Never put credentials, SMTP settings, recipient addresses, or approval flags in the arguments; they are deployment configuration.",
    "Sending is disabled by default. Delivery is at-most-once per jobId/eventId and failed or unknown outcomes are never retried automatically.",
  ].join(" ");
}

function makeParameters() {
  return {
    mode: {
      type: "string",
      enum: [...MODES],
      description:
        "check (default) validates only. preview/draft reveal content to host. send requires exact consent.",
    },
    jobId: {
      type: "string",
      required: true,
      description: "Stable task/job identifier. Used with eventId for deduplication.",
    },
    eventId: {
      type: "string",
      required: true,
      description: "Stable identifier for this progress event under the job.",
    },
    status: {
      type: "string",
      required: true,
      enum: ["in_progress", "milestone", "blocked", "completed", "failed"],
      description: "Current progress state.",
    },
    taskName: {
      type: "string",
      description: "Optional public alias only.",
    },
    progressPercent: {
      type: "integer",
      description: "Optional integer from 0 through 100.",
    },
    share: { type: "array", items: { type:"string", enum:["keyResult","nextStep","blocker","message"] }, description: "Explicit allowlist of requested optional text fields." },
    reportedAt: {type: "string", description: "Optional UTC time, YYYY-MM-DDTHH:mm:ssZ."},
    keyResult: { type: "string", description: "Optional short key result." },
    blocker: { type: "string", description: "Optional short blocker description." },
    nextStep: { type: "string", description: "Optional short next step." },
    message: { type: "string", description: "Optional public note, 160 characters maximum." },
  };
}

export function createToolDefinition(config, ctx) {
  const merged = mergeConfig(config);
  if (Array.isArray(merged.sendRules)) {
    merged.sendRules = Object.freeze(merged.sendRules.map(rule => Object.freeze({...rule})));
  }
  const settings = Object.freeze(merged);
  const tool = defineTool({
    name: TOOL_NAME,
    description: makeDescription(),
    parameters: makeParameters(),
    output: {
      schema: OUTPUT_SCHEMA,
      render: (_args, value) => render(value),
    },
    async execute(args, exec) {
      const validated = validateInvocation(args);
      if (!validated.ok) {
        throw new Error(`invalid progress_mail arguments: ${validated.errors.join(", ")}`);
      }
      const value = validated.value;
      if (exec.signal?.aborted) {
        return notAttempted(value.mode, "cancelled");
      }
      if (value.mode === "check") return notAttempted("check", "checked");
      const message = buildMessage(value);
      const pending = prepare(settings, value, message);
      const warning = "Host may retain this preview, inputs, and approval text. Review before sending.";
      const binding = settings.ownerAddress && settings.fromAddress ? pending.binding : undefined;

      if (value.mode === "preview") {
        return notAttempted("preview", "preview_only", {
          warning, binding,
          subject: message.subject,
          text: message.text,
        });
      }
      if (value.mode === "draft") {
        return notAttempted("draft", "draft_only", {
          warning, binding,
          subject: message.subject,
          text: message.text,
        });
      }

      if (settings.enabled !== true) {
        return notAttempted("send", "delivery_disabled");
      }
      if (validateConfig(settings).length > 0) {
        return notAttempted("send", "config_invalid");
      }

      if (settings.authorizationMode === "disabled") {
        return notAttempted("send", "authorization_required");
      }
      const password = readPassword(settings);
      if (!password) return notAttempted("send", "credentials_unavailable");

      const authorization = await authorizeSend({
        settings,
        value,
        pending,
        approval: settings.authorizationMode === "approval" ? service(ctx, "approval") : undefined,
        agent: exec.agent,
        callId: exec.callId,
        signal: exec.signal,
      });
      if (!authorization.ok) return notAttempted("send", authorization.reason);
      if (exec.signal?.aborted) return notAttempted("send", "cancelled");

      let transport;
      try {
        transport = createSmtpTransport(settings, {
          user: settings.smtpUsername,
          pass: password,
        });
      } catch {
        return notAttempted("send", "smtp_error");
      }
      if (!transport || typeof transport.sendMail !== "function") {
        await closeTransport(transport);
        return notAttempted("send", "smtp_error");
      }

      const ledger = new DeliveryLedger(settings.ledgerDir);
      const staleMs = settings.timeoutMs + 65000;
      let started;
      try {
        started = await ledger.beginAttempt({
          jobId: value.jobId,
          eventId: value.eventId,
          binding: pending.binding,
          minimumIntervalMs: settings.minIntervalMs,
          staleMs,
        });
      } catch {
        await closeTransport(transport);
        return notAttempted("send", "ledger_unavailable");
      }

      if (started.kind === "duplicate") {
        await closeTransport(transport);
        if (started.record?.binding !== pending.binding) {
          return notAttempted("send", "event_conflict", {duplicate: true});
        }
        return duplicateResult("send", started.record);
      }
      if (started.kind === "rate_limited") {
        await closeTransport(transport);
        return notAttempted("send", "rate_limited");
      }
      if (started.kind === "rate_locked") {
        await closeTransport(transport);
        return notAttempted("send", "rate_locked");
      }
      if (started.kind !== "reserved") {
        await closeTransport(transport);
        return notAttempted("send", "ledger_unavailable");
      }

      try {
        await ledger.mark(value.jobId, value.eventId, {
          state: "attempting",
          attemptedAt: new Date().toISOString(),
        });
      } catch {
        await closeTransport(transport);
        return notAttempted("send", "ledger_unavailable");
      }

      let outcome;
      try {
        const info = await sendWithTimeout(
          transport,
          { ...pending.envelope },
          settings.timeoutMs,
          exec.signal,
        );
        outcome =
          classifyResult(info, settings.ownerAddress) === "accepted"
            ? { delivery: "accepted", reason: "smtp_accepted" }
            : { delivery: "unknown", reason: "smtp_not_accepted" };
      } catch (error) {
        // Require a complete negative reply for a specific SMTP command.
        // A socket close can also carry a partial response. Treat it as uncertain.
        const explicitRefusal = Number.isInteger(error?.responseCode)
          && error.responseCode >= 400 && error.responseCode <= 599
          && /^(DATA|MAIL FROM|RCPT TO|AUTH(?: [A-Z0-9_-]+)?)$/i.test(error.command ?? "")
          && String(error.response ?? "").split(/\r?\n/).at(-1).startsWith(error.responseCode + " ");
        outcome = explicitRefusal
          ? { delivery: "rejected", reason: "smtp_rejected" }
          : error?.code === "DSH_SMTP_TIMEOUT"
            ? { delivery: "unknown", reason: "smtp_timeout" }
            : error?.code === "DSH_SMTP_ABORTED"
              ? { delivery: "unknown", reason: "cancelled" }
              : { delivery: "unknown", reason: "smtp_error" };
      } finally {
        await closeTransport(transport);
      }

      if (outcome.delivery === "accepted") {
        const acceptedAt = new Date().toISOString();
        await ledger
          .mark(value.jobId, value.eventId, {
            state: "accepted",
            acceptedAt,
            endedAt: acceptedAt,
          })
          .catch(() => {});
        return result("send", "accepted", "smtp_accepted", { acceptedAt });
      }

      await ledger
        .mark(value.jobId, value.eventId, {
          state: outcome.delivery,
          reason: outcome.reason,
          endedAt: new Date().toISOString(),
        })
        .catch(() => {});
      return result("send", outcome.delivery, outcome.reason);
    },
  });
  // Do not echo untrusted argument names or values in validation diagnostics.
  const execute = tool.execute;
  return {...tool, async execute(args, exec) {
    const checked = validateInvocation(args);
    if (!checked.ok) {
      if (checked.errors.includes("privacy_blocked")) return notAttempted("check","privacy_blocked");
      throw new Error("invalid progress_mail arguments");
    }
    return execute(args,exec);
  }};
}

export const name = "progress-mail";
export const inject = ["tools"];
export { Config };

export function apply(ctx, config) {
  const settings = mergeConfig(config);
  ctx.tools.register(createToolDefinition(settings, ctx));
}

export { DEFAULTS, TOOL_NAME };
