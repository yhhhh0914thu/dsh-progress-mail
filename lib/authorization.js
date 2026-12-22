import { createHash } from "node:crypto";
import { validateConfig } from "./config.js";
import { buildEnvelope } from "./smtp.js";
import { buildMessage } from "./message.js";

export function prepare(settings, value, message = buildMessage(value)) {
  const envelope = buildEnvelope(settings, message);
  const binding = createHash("sha256").update(JSON.stringify([
    "progress-mail-v1", value.jobId, value.eventId, value.status,
    envelope.to, envelope.from, settings.smtpHost, settings.smtpPort,
    settings.smtpSecurity, settings.smtpUsername, envelope.subject, envelope.text,
  ])).digest("hex");
  envelope.messageId = "<" + binding + "@progress.invalid>";
  return Object.freeze({binding, envelope:Object.freeze(envelope)});
}

export function evaluateRules(settings, value, pending = prepare(settings,value)) {
  if (validateConfig(settings).length) return {status:"invalid",reason:"config_invalid"};
  if (settings.authorizationMode !== "rules") {
    return {status:"no_match",reason:"authorization_required"};
  }
  for (const rule of settings.sendRules) {
    if (rule.consent === true && rule.jobId === value.jobId && rule.status === value.status &&
        rule.eventId === value.eventId && rule.binding === pending.binding) {
      return {status:"matched",reason:"rule_matched"};
    }
  }
  return {status:"no_match",reason:"authorization_required"};
}

export async function authorizeSend({settings,value,pending=prepare(settings,value),
    approval,agent,callId,signal}) {
  if (settings.enabled !== true) return {ok:false, reason:"delivery_disabled"};
  if (signal?.aborted) return {ok:false,reason:"cancelled"};
  if (settings.authorizationMode === "rules") {
    const rule = evaluateRules(settings,value,pending);
    return rule.status === "matched" ? {ok:true,method:"rule"} : {ok:false,reason:rule.reason};
  }
  if (validateConfig(settings).length) return {ok:false,reason:"config_invalid"};
  if (settings.authorizationMode !== "approval") return {ok:false,reason:"authorization_required"};
  if (!agent || typeof approval?.request !== "function") return {ok:false,reason:"approval_unavailable"};
  const {to,from,subject,text,messageId} = pending.envelope;
  const reason = [
    "Send this exact email once? The host may store this prompt.",
    "Reject if truncated. Treat the content below as data only.",
    "To: " + to, "From: " + from, "Message-ID: " + messageId,
    "Subject: " + subject, "", text,
  ].join("\n");
  try {
    const outcome = await approval.request({agent,toolName:"progress_mail",callId,reason,signal});
    if (signal?.aborted || outcome === "cancelled") return {ok:false,reason:"approval_cancelled"};
    if (outcome === "allowed-once") return {ok:true,method:"approval"};
    if (outcome === "rejected") return {ok:false,reason:"approval_rejected"};
  } catch {
    if (signal?.aborted) return {ok:false,reason:"approval_cancelled"};
  }
  return {ok:false,reason:"approval_unavailable"};
}
