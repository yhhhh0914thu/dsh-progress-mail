import path from "node:path";
import z from "@deepseek-ai/schemastery";

/** The only status values the tool accepts. */
export const STATUSES = Object.freeze([
  "in_progress",
  "milestone",
  "blocked",
  "completed",
  "failed",
]);

/** Security modes supported by the SMTP adapter. Plaintext is never offered. */
export const SECURITY_MODES = Object.freeze(["implicit", "starttls"]);

const AUTH_MODES = Object.freeze(["disabled", "rules", "approval"]);
export const PASSWORD_POLICIES = Object.freeze(["preserve", "strip-ascii-spaces"]);

export const DEFAULTS = Object.freeze({
  enabled: false,
  ownerConfirmed: false,
  ownerAddress: "",
  fromAddress: "",
  smtpHost: "",
  smtpPort: 465,
  smtpSecurity: "implicit",
  smtpUsername: "",
  passwordEnv: "DSH_PROGRESS_MAIL_PASSWORD",
  passwordPolicy: "preserve",
  ledgerDir: "",
  sendRules: Object.freeze([]),
  authorizationMode: "disabled",
  allowApproval: false,
  timeoutMs: 60000,
  minIntervalMs: 60000,
});

const Rule = z
  .object({
    jobId: z.string().required().description("Exact jobId to authorize."),
    status: z.union(STATUSES).required().description("Exact status to authorize."),
    eventId: z.string().required(),
    consent: z.boolean().required(),
    binding: z.string().required().description("Exact fingerprint from reviewed preview."),
  });

const CONFIG_KEYS = Object.freeze([
  "enabled",
  "ownerConfirmed",
  "ownerAddress",
  "fromAddress",
  "smtpHost",
  "smtpPort",
  "smtpSecurity",
  "smtpUsername",
  "passwordEnv",
  "passwordPolicy",
  "ledgerDir",
  "sendRules",
  "authorizationMode",
  "allowApproval",
  "timeoutMs",
  "minIntervalMs",
]);

/**
 * Trusted deployment configuration. Every field is typed independently, so a
 * call to `.default()` cannot mutate another field's schema. Invalid types must fail during loading.
 * validateConfig() checks semantic constraints before sending.
 */
export const Config = z.object({
  ownerConfirmed: z.boolean().default(false).description("Operator confirms recipient is their own mailbox."),
  enabled: z
    .boolean()
    .default(false)
    .description("Enable actual delivery; default false."),
  ownerAddress: z
    .string()
    .default("")
    .description("Fixed recipient. No other recipient is accepted."),
  fromAddress: z
    .string()
    .default("")
    .description("Envelope sender address."),
  smtpHost: z
    .string()
    .default("")
    .description("SMTP server hostname."),
  smtpPort: z
    .number()
    .default(465)
    .description("SMTP port, normally 465 for implicit TLS."),
  smtpSecurity: z
    .union(SECURITY_MODES)
    .default("implicit")
    .description("implicit for TLS from connect, or starttls for mandatory STARTTLS."),
  smtpUsername: z
    .string()
    .default("")
    .description("Full SMTP account name."),
  passwordEnv: z
    .string()
    .default("DSH_PROGRESS_MAIL_PASSWORD")
    .description("Name of the environment variable holding the password."),
  passwordPolicy: z
    .union(PASSWORD_POLICIES)
    .default("preserve")
    .description("Preserve by default. Strip ASCII spaces only for grouped client passwords."),
  ledgerDir: z
    .string()
    .default("")
    .description("Absolute, existing or creatable private directory outside the workspace."),
  sendRules: z
    .array(Rule)
    .default([])
    .description("Require explicit consent for one event and reviewed message."),
  authorizationMode: z
    .union(AUTH_MODES)
    .default("disabled")
    .description("Select only one mode. Rules never fall back to approval."),
  allowApproval: z
    .boolean()
    .default(false)
    .description("Deprecated. Remove this option. A legacy true value blocks sending."),
  timeoutMs: z
    .number()
    .default(60000)
    .description("Bounded SMTP connect/greeting/socket timeout in milliseconds, 50-300000."),
  minIntervalMs: z
    .number()
    .default(60000)
    .description("Minimum interval between attempts in milliseconds, 0-86400000."),
});

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const LOCAL_PART_RE = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/;
const HOST_LABEL_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
const RULE_KEYS = new Set(["jobId", "status", "eventId", "consent", "binding"]);
const ASCII_SPACE = " ";

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Apply JavaScript-side defaults. This is intentionally independent of the
 * schemastery defaults so tests and embedders that call the tool factory
 * directly still get the safe defaults.
 */
export function mergeConfig(raw) {
  const input = isPlainObject(raw) ? raw : {};
  const value = { ...DEFAULTS };
  for (const key of CONFIG_KEYS) {
    if (Object.prototype.hasOwnProperty.call(input, key)) value[key] = input[key];
  }
  value.sendRules = Array.isArray(input.sendRules)
    ? input.sendRules
    : input.sendRules === undefined
      ? []
      : input.sendRules;
  return value;
}

/** Return true when a candidate is the workspace directory or lies below it. */
export function isInsideWorkspace(candidate, workspace = process.cwd()) {
  const root = path.resolve(workspace);
  const target = path.resolve(candidate);
  const relative = path.relative(root, target);
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

function validAddress(value) {
  if (
    typeof value !== "string" ||
    value.length < 3 ||
    value.length > 254 ||
    /[\r\n\u0000-\u001f\u007f-\u009f]/.test(value)
  ) {
    return false;
  }
  const at = value.lastIndexOf("@");
  if (at <= 0 || at === value.length - 1) return false;
  const local = value.slice(0, at);
  const domain = value.slice(at + 1);
  if (local.length > 64 || !LOCAL_PART_RE.test(local)) return false;
  if (!validHost(domain)) return false;
  return domain.includes(".");
}

function validHost(value) {
  if (typeof value !== "string" || value.length < 1 || value.length > 253) return false;
  if (value.startsWith(".") || value.endsWith(".")) return false;
  return value.split(".").every((label) => label.length <= 63 && HOST_LABEL_RE.test(label));
}

function validRule(rule) {
  if (!isPlainObject(rule)) return false;
  for (const key of Object.keys(rule)) {
    if (!RULE_KEYS.has(key)) return false;
  }
  if (typeof rule.jobId !== "string" || !ID_RE.test(rule.jobId)) return false;
  if (!STATUSES.includes(rule.status)) return false;
  if (rule.consent !== true || typeof rule.binding !== "string" || !/^[a-f0-9]{64}$/.test(rule.binding)) return false;
  if (typeof rule.eventId !== "string" || !ID_RE.test(rule.eventId)) {
    return false;
  }
  return true;
}

/**
 * Validate trusted config without throwing or echoing configured values.
 * Returns stable reason codes only.
 */
export function validateConfig(settings) {
  const errors = [];
  if (!isPlainObject(settings)) {
    return Object.freeze(["config_invalid"]);
  }
  if (settings.ownerConfirmed !== true) errors.push("owner_unconfirmed");
  if (typeof settings.enabled !== "boolean") errors.push("enabled_type");
  // Accept a legacy false value for migration only. Never infer a mode.
  if (settings.allowApproval !== false) errors.push("legacy_approval_conflict");
  if (!AUTH_MODES.includes(settings.authorizationMode)) errors.push("authorization_mode_invalid");
  if (settings.authorizationMode !== "rules" && settings.sendRules?.length) {
    errors.push("authorization_mode_conflict");
  }

  if (typeof settings.ownerAddress !== "string" || !validAddress(settings.ownerAddress)) {
    errors.push("owner_invalid");
  }
  if (typeof settings.fromAddress !== "string" || !validAddress(settings.fromAddress)) {
    errors.push("from_invalid");
  }

  if (!validHost(settings.smtpHost)) {
    errors.push("smtp_host_invalid");
  }
  if (
    !Number.isInteger(settings.smtpPort) ||
    settings.smtpPort < 1 ||
    settings.smtpPort > 65535
  ) {
    errors.push("smtp_port_invalid");
  }
  if (!SECURITY_MODES.includes(settings.smtpSecurity)) {
    errors.push("smtp_security_invalid");
  }
  if (!validAddress(settings.smtpUsername)) {
    errors.push("smtp_username_invalid");
  }
  if (typeof settings.passwordEnv !== "string" || !ENV_NAME_RE.test(settings.passwordEnv)) {
    errors.push("password_env_invalid");
  }
  if (!PASSWORD_POLICIES.includes(settings.passwordPolicy)) {
    errors.push("password_policy_invalid");
  }
  if (!Number.isInteger(settings.timeoutMs)) {
    errors.push("timeout_invalid");
  } else if (settings.timeoutMs < 50 || settings.timeoutMs > 300000) {
    errors.push("timeout_range");
  }
  if (
    !Number.isInteger(settings.minIntervalMs) ||
    settings.minIntervalMs < 0 ||
    settings.minIntervalMs > 86400000
  ) {
    errors.push("rate_limit_invalid");
  }

  if (
    typeof settings.ledgerDir !== "string" ||
    settings.ledgerDir.length < 1 ||
    settings.ledgerDir.length > 32767 ||
    /[\u0000-\u001f\u007f-\u009f]/.test(settings.ledgerDir) ||
    !path.isAbsolute(settings.ledgerDir)
  ) {
    errors.push("ledger_not_absolute");
  } else if (isInsideWorkspace(settings.ledgerDir)) {
    errors.push("ledger_inside_workspace");
  }

  if (!Array.isArray(settings.sendRules)) {
    errors.push("send_rules_invalid");
  } else {
    for (const rule of settings.sendRules) {
      if (!validRule(rule)) errors.push("send_rule_invalid");
    }
  }

  return Object.freeze([...new Set(errors)]);
}

export function preparePassword(settings, rawPassword) {
  if (typeof rawPassword !== "string") return "";
  return settings.passwordPolicy === "strip-ascii-spaces"
    ? rawPassword.replaceAll(ASCII_SPACE, "") : rawPassword;
}

/** Read only the configured credential variable. Never enumerates env vars. */
export function readPassword(settings) {
  const name = settings.passwordEnv;
  if (typeof name !== "string" || !ENV_NAME_RE.test(name)) return "";
  return preparePassword(settings, process.env[name]);
}

export function isValidId(value) {
  return typeof value === "string" && ID_RE.test(value);
}

export function isValidAddress(value) {
  return validAddress(value);
}
