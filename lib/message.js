import { isValidId, STATUSES } from "./config.js";

export const MODES = Object.freeze(["check", "preview", "draft", "send"]);
const LABELS = Object.freeze({
  in_progress: "进行中 / In progress", milestone: "阶段完成 / Milestone",
  blocked: "受阻 / Blocked", completed: "已完成 / Completed", failed: "失败 / Failed",
});
const DETAILS = Object.freeze({
  keyResult: "关键结果 / Key result", blocker: "阻塞 / Blocker",
  nextStep: "下一步 / Next step", message: "备注 / Note",
});
const KEYS = new Set(["mode","jobId","eventId","status","taskName","progressPercent",
  "reportedAt","share",...Object.keys(DETAILS)]);

// Deliberately conservative. These checks are a backstop, not a secret detector.
const BLOCK = [
  /(?:^|[^a-z])(?:auth|pass|key|sid|jwt|csrf|pin|otp|pat|session|user(?:name)?)\s*[:=]|(?:ssh-|x-api|client[_ -]?secret|refresh[_ -]?token|登录名|验证码|私钥|会话标识)/i,
  /(?:\b(?:gho|ghs|glpat|npm|pypi|hf)[-_]|\b(?:rk|pk)[-_](?:live|test)[-_])[A-Za-z0-9_-]{5,}/i,
  /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u,
  /[@\\\/]|(?:file|https?|ftp|mailto|data):|www\.|%2[fF]|%5[cC]|%40/i,
  /(?:api[\s_-]*key|secret|pass(?:word|wd|phrase)|pwd|credential|private[\s_-]*key|access[\s_-]*key|token|cookie|bearer|authorization|session[\s_-]*(?:id|key)|(?:^|[^a-z])key\s*[:=]|密码|密钥|口令|令牌|凭据|授权码|会话记录|聊天记录)/i,
  /(?:^|[^a-z0-9])(?:sk[-_]|gh[pousr]_|github_pat_|AKIA|ASIA|xox[baprs]-|eyJ)[A-Za-z0-9._-]{4,}/i,
  /[A-Za-z0-9_+=-]{32,}|\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\b/i,
  /(?:\b(?:assistant|user|system|developer|tool|debug|info|warn|trace|error)\s*:|\[(?:debug|info|warn|error)\]|traceback|stack trace|-----BEGIN|<[^>]+>)/i,
  /(?:\d[ .()-]?){10,}/,
];
function sensitive(text) {
  const normalized = text.normalize("NFKC");
  return BLOCK.some(pattern => pattern.test(normalized));
}

export function validateInvocation(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {ok:false, errors:["arguments_type"]};
  }
  const errors = [];
  if (Object.keys(raw).some(k => !KEYS.has(k))) errors.push("unknown_argument");
  const mode = raw.mode === undefined ? "check" : raw.mode;
  if (!MODES.includes(mode)) errors.push("mode_invalid");
  for (const id of [raw.jobId,raw.eventId]) {
    if (!isValidId(id)) errors.push("id_invalid");
    else if (sensitive(id)) errors.push("privacy_blocked");
  }
  if (!STATUSES.includes(raw.status)) errors.push("status_invalid");
  const { progressPercent, reportedAt } = raw;
  if (progressPercent !== undefined && (!Number.isInteger(progressPercent) ||
      progressPercent < 0 || progressPercent > 100)) errors.push("progress_invalid");
  if (reportedAt !== undefined && (typeof reportedAt !== "string" ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(reportedAt) ||
      !Number.isFinite(Date.parse(reportedAt)) ||
      new Date(reportedAt).toISOString() !== reportedAt.replace("Z",".000Z"))) errors.push("time_invalid");
  const fields = raw.share === undefined ? [] : raw.share;
  if (!Array.isArray(fields) || fields.length > 4 || new Set(fields).size !== fields.length ||
      fields.some(k => typeof k !== "string" || !Object.hasOwn(DETAILS,k) || raw[k] === undefined)) {
    return {ok:false,errors:["share_invalid"]};
  }
  const value = { mode, jobId:raw.jobId, eventId:raw.eventId, status:raw.status,
    progressPercent, reportedAt };
  for (const key of ["taskName",...Object.keys(DETAILS)]) {
    const text = raw[key];
    if (text === undefined) continue;
    if (key !== "taskName" && !fields.includes(key)) errors.push("unselected_detail");
    if (typeof text !== "string" || !text.trim() || text.length > (key==="taskName" ? 64 : 160)) {
      errors.push("field_invalid");
      continue;
    }
    if (sensitive(text)) errors.push("privacy_blocked");
    value[key] = text.trim();
  }
  return errors.length ? {ok:false,errors:[...new Set(errors)]}
    : {ok:true,value:Object.freeze(value)};
}

// No wall clock or ambient context. Identical inputs always yield identical text.
export function buildMessage(value) {
  const status = LABELS[value.status];
  const progress = value.progressPercent === undefined ? "" : " (" + value.progressPercent + "%)";
  const subject = "[任务进度] " + (value.taskName ? value.taskName+" | " : "") + status + progress;
  const lines = ["进度通知 / Progress update","状态 / Status: " + status];
  if (value.taskName) lines.push("任务 / Task: " + value.taskName);
  if (progress) lines.push("进度 / Progress: " + value.progressPercent + "%");
  if (value.reportedAt) lines.push("时间 / Time: " + value.reportedAt);
  for (const [field,label] of Object.entries(DETAILS)) {
    if (value[field]) lines.push(label + ": " + value[field]);
  }
  return Object.freeze({subject, text:lines.join("\n")});
}
