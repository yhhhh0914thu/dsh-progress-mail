import nodemailer from "nodemailer";

/**
 * Create a nodemailer SMTP transport with mandatory TLS and bounded timeouts.
 * The configured password is passed by reference and never logged.
 */
export function createSmtpTransport(settings, credentials) {
  const secure = settings.smtpSecurity === "implicit";
  return nodemailer.createTransport({
    host: settings.smtpHost,
    port: settings.smtpPort,
    secure,
    requireTLS: !secure,
    ignoreTLS: false,
    auth: {
      user: credentials.user,
      pass: credentials.pass,
    },
    tls: {
      rejectUnauthorized: true,
      servername: settings.smtpHost,
      minVersion: "TLSv1.2",
    },
    connectionTimeout: settings.timeoutMs,
    greetingTimeout: settings.timeoutMs,
    socketTimeout: settings.timeoutMs,
    name: "localhost",
    pool: false,
    logger: false,
    debug: false,
  });
}

/** Shape the only fields this plugin ever sends. */
export function buildEnvelope(settings, message) {
  return {
    from: settings.fromAddress,
    to: settings.ownerAddress,
    subject: message.subject,
    text: message.text,
    // These are mail options in nodemailer, not transport options.
    disableFileAccess: true,
    disableUrlAccess: true,
  };
}

function sameAddress(left, right) {
  return (
    typeof left === "string" &&
    typeof right === "string" &&
    left.trim().toLowerCase() === right.trim().toLowerCase()
  );
}

/**
 * Classify a nodemailer result. Acceptance must explicitly name the fixed
 * owner and must not list the owner as rejected.
 */
export function classifyResult(info, ownerAddress) {
  if (!info || typeof info !== "object") return "not_accepted";
  if (Object.hasOwn(info, "accepted") && !Array.isArray(info.accepted)) return "not_accepted";
  if (Object.hasOwn(info, "rejected") && !Array.isArray(info.rejected)) return "not_accepted";
  const accepted = info.accepted ?? [];
  const rejected = info.rejected ?? [];
  if (rejected.some((address) => sameAddress(address, ownerAddress))) return "not_accepted";
  if (!accepted.some((address) => sameAddress(address, ownerAddress))) return "not_accepted";
  return "accepted";
}
