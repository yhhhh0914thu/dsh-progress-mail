import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DEFAULTS } from "../lib/config.js";
import {
  baseArgs, consentFor,
  createHarness,
  installMockTransport,
  mockApproval,
  mockTransport,
} from "./helpers.js";

const PASSWORD_ENV = "DSH_PROGRESS_MAIL_TEST_ONLY_PASSWORD";
const PASSWORD = "synthetic-not-a-real-password";
const AGENT = { id: "agent-test" };

async function tempLedger(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "dsh-progress-mail-e2e-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function configFor(ledgerDir, overrides = {}) {
  const config = {
    ...DEFAULTS,
    enabled: true, ownerConfirmed:true, authorizationMode:"rules",
    ownerAddress: "owner@example.invalid",
    fromAddress: "progress@example.invalid",
    smtpHost: "smtp.example.invalid",
    smtpPort: 465,
    smtpSecurity: "implicit",
    smtpUsername: "progress@example.invalid",
    passwordEnv: PASSWORD_ENV,
    ledgerDir,
    sendRules: [],
    minIntervalMs: 0,
    timeoutMs: 1000,
    ...overrides,
  };
  if (!Object.hasOwn(overrides,"sendRules")) {
    config.sendRules = ["event-1","event-starttls","event-2"].map(eventId =>
      consentFor(config,baseArgs({eventId})));
  }
  return config;
}

function setPassword(t) {
  const previous = process.env[PASSWORD_ENV];
  process.env[PASSWORD_ENV] = PASSWORD;
  t.after(() => {
    if (previous === undefined) delete process.env[PASSWORD_ENV];
    else process.env[PASSWORD_ENV] = previous;
  });
}

function clearPassword(t) {
  const previous = process.env[PASSWORD_ENV];
  delete process.env[PASSWORD_ENV];
  t.after(() => {
    if (previous !== undefined) process.env[PASSWORD_ENV] = previous;
  });
}

function withoutMode(args) {
  const copy = { ...args };
  delete copy.mode;
  return copy;
}

async function sendHarness(t, options = {}) {
  const dir = await tempLedger(t);
  setPassword(t);
  const transport = options.transport ?? mockTransport(options.transportOptions);
  const creations = installMockTransport(t, transport);
  const harness = await createHarness({
    config: configFor(dir, options.config),
    approval: options.approval,
  });
  t.after(() => harness.dispose());
  return { dir, transport, creations, harness };
}

test("a misspelled rule key cannot silently broaden authorization", async (t) => {
  const dir = await tempLedger(t);
  const transport = mockTransport();
  const creations = installMockTransport(t, transport);
  const harness = await createHarness({
    config: configFor(dir, {
      sendRules: [{ jobId: "job-1", status: "in_progress", eventId: "event-1", eventID: "event-1", consent:true,binding:"a".repeat(64) }],
    }),
  });
  t.after(() => harness.dispose());

  const result = await harness.invoke(baseArgs(), { agent: AGENT });
  assert.equal(result.delivery, "not_attempted");
  assert.equal(result.reason, "config_invalid");
  assert.equal(creations.length, 0);
  assert.equal(transport.calls.length, 0);
});

test("the real SDK registration exposes the tool and safe defaults send nothing", async (t) => {
  const transport = mockTransport();
  const creations = installMockTransport(t, transport);
  const harness = await createHarness({ config: {} });
  t.after(() => harness.dispose());

  assert.equal(harness.definition.name, "progress_mail");
  const result = await harness.invoke(baseArgs(), { agent: AGENT });
  assert.equal(result.mode, "send");
  assert.equal(result.delivery, "not_attempted");
  assert.equal(result.reason, "delivery_disabled");
  assert.equal(creations.length, 0);
  assert.equal(transport.calls.length, 0);
});

test("explicit preview shows content and render shows the exact subject and text", async (t) => {
  const transport = mockTransport();
  const creations = installMockTransport(t, transport);
  const harness = await createHarness({ config: {} });
  t.after(() => harness.dispose());

  const result = await harness.invoke(baseArgs({mode:"preview",progressPercent:95}), {
    agent: AGENT,
  });
  assert.equal(result.mode, "preview");
  assert.equal(result.delivery, "not_attempted");
  assert.equal(result.reason, "preview_only");
  assert.match(result.subject, /95%/);
  assert.match(result.text, /进度 \/ Progress: 95%/);

  const rendered = harness.definition.output.render({}, result);
  assert.equal(rendered.length, 1);
  assert.match(rendered[0].text, /Preview only/);
  assert.match(rendered[0].text, new RegExp(result.subject.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.match(rendered[0].text, /进度 \/ Progress: 95%/);
  assert.equal(creations.length, 0);
  assert.equal(transport.calls.length, 0);
});

test("draft returns and renders the message without credentials or a socket", async (t) => {
  const transport = mockTransport();
  const creations = installMockTransport(t, transport);
  const harness = await createHarness({ config: {} });
  t.after(() => harness.dispose());

  const result = await harness.invoke(baseArgs({ mode: "draft", eventId: "event-draft" }), {
    agent: AGENT,
  });
  assert.equal(result.delivery, "not_attempted");
  assert.equal(result.reason, "draft_only");
  assert.ok(result.subject.length > 0);
  assert.ok(result.text.length > 0);
  const rendered = harness.definition.output.render({}, result);
  assert.match(rendered[0].text, /Draft only/);
  assert.match(rendered[0].text, /Subject:/);
  assert.doesNotMatch(rendered[0].text,/event-draft/);
  assert.equal(creations.length, 0);
  assert.equal(transport.calls.length, 0);
});

test("a matched rule sends one fixed-owner message and records acceptance", async (t) => {
  const { transport, creations, harness, dir } = await sendHarness(t);
  const result = await harness.invoke(baseArgs(), { agent: AGENT });

  assert.equal(result.mode, "send");
  assert.equal(result.delivery, "accepted");
  assert.equal(result.reason, "smtp_accepted");
  assert.equal(result.duplicate, false);
  assert.equal(typeof result.acceptedAt, "string");
  assert.equal(creations.length, 1);
  assert.equal(transport.calls.length, 1);
  assert.equal(transport.calls[0].to, "owner@example.invalid");
  assert.equal(transport.calls[0].from, "progress@example.invalid");
  assert.match(transport.calls[0].subject, /^\[任务进度\]/);
  assert.match(transport.calls[0].text, /进度通知 \/ Progress update/);
  assert.equal(transport.calls[0].disableFileAccess, true);
  assert.equal(transport.calls[0].disableUrlAccess, true);
  assert.equal(creations[0].secure, true);
  assert.equal(creations[0].requireTLS, false);
  assert.equal(creations[0].ignoreTLS, false);
  assert.equal(creations[0].tls.rejectUnauthorized, true);
  assert.equal(creations[0].tls.servername, "smtp.example.invalid");
  assert.equal(creations[0].tls.minVersion, "TLSv1.2");
  assert.equal(creations[0].name, "localhost");
  assert.equal(creations[0].pool, false);
  assert.equal(creations[0].auth.user, "progress@example.invalid");
  assert.equal(creations[0].auth.pass, PASSWORD);

  const serialized = JSON.stringify(result);
  assert.doesNotMatch(serialized, /owner@example\.invalid/);
  assert.doesNotMatch(serialized, /synthetic-not-a-real-password/);
  assert.doesNotMatch(serialized, /进度通知/);
  assert.ok(dir.length > 0);
});

test("a matched STARTTLS config produces secure=false and requireTLS=true", async (t) => {
  const { creations, harness } = await sendHarness(t, {
    config: {
      smtpSecurity: "starttls",
      smtpPort: 587,
    },
  });
  const result = await harness.invoke(baseArgs({ eventId: "event-starttls" }), { agent: AGENT });
  assert.equal(result.delivery, "accepted");
  assert.equal(creations.length, 1);
  assert.equal(creations[0].secure, false);
  assert.equal(creations[0].requireTLS, true);
  assert.equal(creations[0].ignoreTLS, false);
  assert.equal(creations[0].port, 587);
});

test("missing credentials, invalid config, and no matching rule never create a transport", async (t) => {
  const dir = await tempLedger(t);
  const transport = mockTransport();
  const creations = installMockTransport(t, transport);
  clearPassword(t);

  const missing = await createHarness({ config: configFor(dir) });
  t.after(() => missing.dispose());
  const missingResult = await missing.invoke(baseArgs(), { agent: AGENT });
  assert.equal(missingResult.reason, "credentials_unavailable");
  assert.equal(creations.length, 0);

  setPassword(t);
  const invalid = await createHarness({
    config: configFor(dir, { ownerAddress: "owner@example.invalid\r\nBcc: x@example.invalid" }),
  });
  t.after(() => invalid.dispose());
  const invalidResult = await invalid.invoke(baseArgs({ eventId: "event-invalid" }), {
    agent: AGENT,
  });
  assert.equal(invalidResult.reason, "config_invalid");
  assert.equal(creations.length, 0);

  const unauthorized = await createHarness({
    config: configFor(dir, { sendRules: [] }),
  });
  t.after(() => unauthorized.dispose());
  const unauthorizedResult = await unauthorized.invoke(
    baseArgs({ eventId: "event-unauthorized" }),
    { agent: AGENT },
  );
  assert.equal(unauthorizedResult.reason, "authorization_required");
  assert.equal(creations.length, 0);
  assert.equal(transport.calls.length, 0);
});

test("a real approval is required when enabled, and every denied outcome is safe", async (t) => {
  const dir = await tempLedger(t);
  setPassword(t);
  const transport = mockTransport();
  const creations = installMockTransport(t, transport);

  for (const [outcome, reason] of [
    ["rejected", "approval_rejected"],
    ["cancelled", "approval_cancelled"],
    ["unavailable", "approval_unavailable"],
  ]) {
    const approval = mockApproval(outcome);
    const harness = await createHarness({
      config: configFor(dir, { sendRules: [], authorizationMode: "approval" }),
      approval,
    });
    const result = await harness.invoke(baseArgs({ eventId: `event-${outcome}` }), {
      agent: AGENT,
    });
    assert.equal(result.delivery, "not_attempted");
    assert.equal(result.reason, reason);
    assert.equal(approval.requests.length, 1);
    assert.equal(approval.requests[0].agent, AGENT);
    assert.equal(approval.requests[0].toolName, "progress_mail");
    assert.match(approval.requests[0].reason, /To: owner@example\.invalid/);
    await harness.dispose();
  }
  assert.equal(creations.length, 0);
  assert.equal(transport.calls.length, 0);

  const approval = mockApproval("allowed-once");
  const allowed = await createHarness({
    config: configFor(dir, { sendRules: [], authorizationMode: "approval" }),
    approval,
  });
  t.after(() => allowed.dispose());
  const result = await allowed.invoke(baseArgs({ eventId: "event-allowed" }), { agent: AGENT });
  assert.equal(result.delivery, "accepted");
  assert.equal(approval.requests.length, 1);
  assert.equal(creations.length, 1);
  assert.equal(transport.calls.length, 1);
});

test("missing agent fails closed before approval and before transport creation", async (t) => {
  const dir = await tempLedger(t);
  setPassword(t);
  const transport = mockTransport();
  const creations = installMockTransport(t, transport);
  const approval = mockApproval("allowed-once");
  const harness = await createHarness({
    config: configFor(dir, { sendRules: [], authorizationMode: "approval" }),
    approval,
  });
  t.after(() => harness.dispose());

  const result = await harness.invoke(baseArgs(), {});
  assert.equal(result.reason, "approval_unavailable");
  assert.equal(approval.requests.length, 0);
  assert.equal(creations.length, 0);
  assert.equal(transport.calls.length, 0);
});

test("a pre-aborted invocation is cancelled and sends nothing", async (t) => {
  const { transport, creations, harness } = await sendHarness(t);
  const controller = new AbortController();
  controller.abort();
  const result = await harness.invoke(baseArgs(), {
    agent: AGENT,
    signal: controller.signal,
  });
  assert.equal(result.delivery, "not_attempted");
  assert.equal(result.reason, "cancelled");
  assert.equal(creations.length, 0);
  assert.equal(transport.calls.length, 0);
});

test("route changes, unknown arguments, and CRLF injection are rejected before send", async (t) => {
  const { transport, creations, harness } = await sendHarness(t);
  for (const args of [
    { ...baseArgs(), to: "other@example.invalid" },
    { ...baseArgs(), ownerAddress: "other@example.invalid" },
    { ...baseArgs(), smtpHost: "smtp.example.invalid" },

  ]) {
    await assert.rejects(() => harness.invoke(args, { agent: AGENT }), /invalid progress_mail/);
  }
  assert.equal(creations.length, 0);
  assert.equal(transport.calls.length, 0);
});

test("SMTP errors are unknown, persisted, and never retried", async (t) => {
  const failure = new Error("synthetic raw SMTP failure");
  const { transport, harness } = await sendHarness(t, {
    transport: mockTransport({ error: failure }),
  });
  const first = await harness.invoke(baseArgs(), { agent: AGENT });
  assert.equal(first.delivery, "unknown");
  assert.equal(first.reason, "smtp_error");
  assert.doesNotMatch(JSON.stringify(first), /synthetic raw SMTP failure/);
  assert.equal(transport.calls.length, 1);

  const second = await harness.invoke(baseArgs(), { agent: AGENT });
  assert.equal(second.delivery, "unknown");
  assert.equal(second.reason, "duplicate_unknown");
  assert.equal(second.duplicate, true);
  assert.equal(transport.calls.length, 1);
});

test("an SMTP result that does not name the owner as accepted is unknown", async (t) => {
  const { harness } = await sendHarness(t, {
    transport: mockTransport({ accepted: ["other@example.invalid"] }),
  });
  const result = await harness.invoke(baseArgs(), { agent: AGENT });
  assert.equal(result.delivery, "unknown");
  assert.equal(result.reason, "smtp_not_accepted");
});

test("a timeout is unknown, closes the transport, and is not retried", async (t) => {
  const { transport, harness } = await sendHarness(t, {
    transport: mockTransport({ hang: true }),
    config: { timeoutMs: 50 },
  });
  const started = Date.now();
  const result = await harness.invoke(baseArgs(), { agent: AGENT });
  assert.equal(result.delivery, "unknown");
  assert.equal(result.reason, "smtp_timeout");
  assert.ok(Date.now() - started < 3000);
  assert.ok(transport.closed >= 1);

  const duplicate = await harness.invoke(baseArgs(), { agent: AGENT });
  assert.equal(duplicate.reason, "duplicate_unknown");
  assert.equal(transport.calls.length, 1);
});

test("a same-event accepted duplicate beats the rate window", async (t) => {
  const { transport, harness } = await sendHarness(t, {
    config: { minIntervalMs: 60000 },
  });
  const first = await harness.invoke(baseArgs(), { agent: AGENT });
  assert.equal(first.delivery, "accepted");

  const second = await harness.invoke(baseArgs(), { agent: AGENT });
  assert.equal(second.delivery, "accepted");
  assert.equal(second.reason, "duplicate_accepted");
  assert.equal(second.duplicate, true);
  assert.equal(transport.calls.length, 1);
});

test("a different event for the same job obeys the rate limit", async (t) => {
  const { transport, harness } = await sendHarness(t, {
    config: {
      minIntervalMs: 60000,
    },
  });
  const first = await harness.invoke(baseArgs(), { agent: AGENT });
  assert.equal(first.delivery, "accepted");

  const second = await harness.invoke(baseArgs({ eventId: "event-2" }), { agent: AGENT });
  assert.equal(second.delivery, "not_attempted");
  assert.equal(second.reason, "rate_limited");
  assert.equal(transport.calls.length, 1);
});

test("a fresh process sees the accepted ledger claim and does not resend", async (t) => {
  const { dir, transport, harness } = await sendHarness(t);
  const first = await harness.invoke(baseArgs(), { agent: AGENT });
  assert.equal(first.delivery, "accepted");
  await harness.dispose();

  const secondHarness = await createHarness({ config: configFor(dir) });
  t.after(() => secondHarness.dispose());
  const second = await secondHarness.invoke(baseArgs(), { agent: AGENT });
  assert.equal(second.delivery, "accepted");
  assert.equal(second.reason, "duplicate_accepted");
  assert.equal(second.duplicate, true);
  assert.equal(transport.calls.length, 1);
});

test("concurrent invocations of one event never cause two sends", async (t) => {
  const { transport, harness } = await sendHarness(t, {
    config: { minIntervalMs: 0 },
  });
  const results = await Promise.all([
    harness.invoke(baseArgs(), { agent: AGENT }),
    harness.invoke(baseArgs(), { agent: AGENT }),
  ]);
  assert.equal(
    transport.calls.length,
    1,
    JSON.stringify(results.map(({ delivery, reason, duplicate }) => ({ delivery, reason, duplicate }))),
  );
  assert.equal(results.filter((entry) => entry.delivery === "accepted").length, 1);
  for (const entry of results) {
    if (entry.delivery === "accepted") continue;
    // The racing call may observe the claim while it is reserved or in flight.
    // Both are safe duplicates; the outcome must not pretend it was attempted.
    assert.equal(entry.duplicate, true);
    assert.ok(["duplicate_reserved", "duplicate_unknown"].includes(entry.reason));
  }
});

test("default check returns no content, preview or draft requires an explicit request",async t=>{
  const {harness,transport}=await sendHarness(t);
  const result=await harness.invoke(withoutMode(baseArgs()));
  assert.deepEqual(result,{mode:"check",reason:"checked",duplicate:false,delivery:"not_attempted"});
  for(const mode of ["preview","draft"]){
    const view=await harness.invoke(baseArgs({mode}));
    assert.match(view.warning,/host may retain/i);
    assert.match(view.binding,/^[0-9a-f]{64}$/);
    assert.doesNotMatch(JSON.stringify(view),/owner@example|job-1|event-1|progress@example/);
    assert.match(harness.definition.output.render({},view)[0].text,/host may retain/i);
  }
  assert.equal(transport.calls.length,0);
});

test("secrets, addresses, paths, URLs and copied logs are blocked without echo",async t=>{
  const approval=mockApproval("allowed-once");
  const {harness,creations}=await sendHarness(t,{config:{authorizationMode:"approval",sendRules:[]},approval});
  const samples=[
    "api_key=sample","Bearer sample","Cookie: sample","Authorization: sample",
    "token = sample","Password: sample","private key sample","user@example.invalid",
    "https://example.invalid/data","file:///example.invalid/item","/sample/private/report",
    "Z:\\sample\\private","\\\\example.invalid\\sample","session_id=sample",
    "[INFO] copied log","User: copied conversation","secret\u200btext","密钥示例",
    "Ｓｅｃｒｅｔ sample","safe\r\nBcc: x@example.invalid","token: short",
  ];
  for(const text of samples) for(const mode of ["check","preview","draft","send"]) {
    const result=await harness.invoke(baseArgs({mode,share:["message"],message:text}),{agent:AGENT});
    assert.equal(result.reason,"privacy_blocked");
    assert.equal(JSON.stringify(result).includes(text),false);
  }
  for(const field of ["taskName","keyResult","blocker","nextStep"]){
    const result=await harness.invoke(baseArgs({[field]:"person@example.invalid",
      share:field==="taskName"?[]:[field]}));
    assert.equal(result.reason,"privacy_blocked");
  }
  assert.equal(approval.requests.length,0);
  assert.equal(creations.length,0);
});

test("only designated details reach previews, default message excludes identifiers and context",async t=>{
  const {harness}=await sendHarness(t);
  const args={mode:"preview",jobId:"private-job",eventId:"private-event",status:"blocked"};
  const plain=await harness.invoke(args);
  assert.doesNotMatch(plain.text,/private-|Time:|Task:|Note:|Next step:|Key result:|Blocker:/);
  const selected=await harness.invoke({...args,share:["blocker"],blocker:"Awaiting review"});
  assert.match(selected.text,/Awaiting review/);
  await assert.rejects(harness.invoke({...args,message:"Hidden"}),/invalid progress_mail/);
});

test("a rule cannot authorize different content, route or owner without consent",async t=>{
  const dir=await tempLedger(t);
  setPassword(t);
  const config=configFor(dir);
  const transport=mockTransport();
  const creations=installMockTransport(t,transport);
  for(const change of [{ownerAddress:"other@example.invalid"}, {fromAddress:"other@example.invalid"},
      {smtpHost:"other.example.invalid"}, {ownerConfirmed:false}, {sendRules:[]},
      {sendRules:[{...config.sendRules[0],consent:false}]}]){
    const h=await createHarness({config:{...config,...change}});
    assert.equal((await h.invoke(baseArgs())).delivery,"not_attempted");
    await h.dispose();
  }
  const h=await createHarness({config});
  t.after(()=>h.dispose());
  for(const change of [{taskName:"Changed"},{progressPercent:1},{status:"failed"},
      {eventId:"not-consented"},{jobId:"another"},{reportedAt:"2026-01-01T12:00:00Z"},
      {message:"Different",share:["message"]}]){
    assert.equal((await h.invoke(baseArgs(change))).reason,"authorization_required");
  }
  assert.equal(creations.length,0);
});

test("one-time approval shows the immutable final envelope and binds the message ID", async t=>{
  const dir=await tempLedger(t);
  setPassword(t);
  const config=configFor(dir,{sendRules:[],authorizationMode:"approval"});
  const args=baseArgs({share:["message"],message:"Selected summary"});
  const prompts=[];
  const approval={async request({reason}){
    prompts.push(reason);
    args.message="Changed after prompt";
    config.ownerAddress="other@example.invalid";
    return "allowed-once";
  }};
  const transport=mockTransport();
  installMockTransport(t,transport);
  const h=await createHarness({config,approval});
  t.after(()=>h.dispose());
  const preview=await h.invoke({...args,mode:"preview"});
  const result=await h.invoke(args,{agent:AGENT});
  assert.equal(result.delivery,"accepted");
  const sent=transport.calls[0];
  assert.equal(sent.messageId,"<"+preview.binding+"@progress.invalid>");
  assert.equal(sent.to,"owner@example.invalid");
  assert.equal(sent.subject,preview.subject);
  assert.equal(sent.text,preview.text);
  assert.ok(prompts[0].includes("To: "+sent.to+"\nFrom: "+sent.from+"\nMessage-ID: "+sent.messageId));
  assert.ok(prompts[0].endsWith("Subject: "+sent.subject+"\n\n"+sent.text));
  assert.doesNotMatch(prompts[0],/Changed after|job-1|event-1/);
  const changed=await h.invoke({...args,mode:"preview"});
  assert.notEqual(changed.binding,preview.binding);
  assert.equal((await h.invoke(args,{agent:AGENT})).reason,"event_conflict");
  assert.equal(prompts.length,2);
  assert.equal(transport.calls.length,1);
});

test("ledger, tool receipt and rendered result omit routing, content, IDs and secrets", async t=>{
  const {readdir,readFile}=await import("node:fs/promises");
  const {dir,harness}=await sendHarness(t);
  const receipt=await harness.invoke(baseArgs());
  assert.equal(receipt.delivery,"accepted");
  const records=await Promise.all((await readdir(dir)).map(f=>readFile(path.join(dir,f),"utf8")));
  const output=JSON.stringify([records,receipt,harness.definition.output.render({},receipt)]);
  for(const hidden of ["job-1","event-1","Review sample","example.invalid",PASSWORD,"任务进度","Progress update",dir])
    assert.equal(output.includes(hidden),false);
});


test("rules never fall back to interactive approval on any mismatch", async t => {
  const approval = mockApproval("allowed-once");
  const {harness, creations, transport} = await sendHarness(t, {approval});
  for (const change of [{taskName:"Different"}, {jobId:"missing"}, {eventId:"missing"},
    {status:"completed"}, {progressPercent:7}]) {
    const result = await harness.invoke(baseArgs(change), {agent:AGENT});
    assert.equal(result.reason,"authorization_required");
    assert.equal(result.delivery,"not_attempted");
  }
  assert.equal(creations.length,0);
  assert.equal(approval.requests.length,0);
  const ok = await harness.invoke(baseArgs(), {agent:AGENT});
  assert.equal(ok.delivery,"accepted");
  assert.equal(transport.calls.length,1);
  assert.equal(approval.requests.length,0);
});

test("combined, disabled and unmigrated policies cannot reach either approval or SMTP", async t => {
  const dir = await tempLedger(t);
  setPassword(t);
  const approval = mockApproval("allowed-once");
  const transport = mockTransport();
  const creations = installMockTransport(t,transport);
  const previous = configFor(dir);
  delete previous.authorizationMode;
  const legacy = {...previous,allowApproval:true,sendRules:[]};
  for (const config of [
    previous, legacy,
    configFor(dir,{authorizationMode:"approval"}),
    configFor(dir,{authorizationMode:"disabled"}),
    configFor(dir,{authorizationMode:"disabled",sendRules:[]}),
    configFor(dir,{authorizationMode:"rules",allowApproval:true}),
    configFor(dir,{authorizationMode:"approval",allowApproval:true,sendRules:[]}),
  ]) {
    const h = await createHarness({config,approval});
    try {
      for (const args of [baseArgs(),baseArgs({taskName:"Different"})]) {
        const receipt = await h.invoke(args,{agent:AGENT});
        assert.equal(receipt.delivery,"not_attempted");
        assert.ok(["config_invalid","authorization_required"].includes(receipt.reason));
      }
    } finally {
      await h.dispose();
    }
  }
  assert.equal(creations.length,0);
  assert.equal(transport.calls.length,0);
  assert.equal(approval.requests.length,0);
});

test("tampered acceptedAt never escapes through duplicate receipts or releases a claim", async t => {
  const {readFile,writeFile} = await import("node:fs/promises");
  const {DeliveryLedger} = await import("../lib/ledger.js");
  const {dir,harness,transport} = await sendHarness(t);
  const first = await harness.invoke(baseArgs());
  assert.equal(first.delivery,"accepted");
  const ledger = new DeliveryLedger(dir);
  const file = ledger.recordFile("job-1","event-1");
  const good = JSON.parse(await readFile(file,"utf8"));
  for (const value of [
    "example@example.invalid", "2024-02-30T01:02:03.004Z", "2023-02-29T00:00:00.000Z",
    "2026-01-01T24:00:00.000Z", "2026-01-01T00:00:60.000Z", "2026-01-01",
    "2026-01-01T00:00:00Z", "2026-01-01T00:00:00.000+00:00", "2026-01-01T00:00:00.000Z\n",
    "2026-01-01T00:00:00.000Z private", null, 0, {}, [good.acceptedAt],
  ]) {
    const dirty = {...good,acceptedAt:value,reservedAt:value,attemptedAt:value,endedAt:value};
    await writeFile(file, JSON.stringify(dirty));
    const record = await ledger.readRecord("job-1","event-1");
    for(const key of ["acceptedAt","reservedAt","attemptedAt","endedAt"]) {
      assert.equal(Object.hasOwn(record,key),false);
    }
    const receipt = await harness.invoke(baseArgs());
    assert.deepEqual(receipt,{mode:"send",delivery:"accepted",reason:"duplicate_accepted",duplicate:true});
    const view = harness.definition.output.render({},receipt);
    assert.doesNotMatch(JSON.stringify(view),/example\.invalid|private|2026-/);
  }
  const leap = "2024-02-29T23:59:59.999Z";
  await writeFile(file,JSON.stringify({...good,acceptedAt:leap}));
  assert.equal((await harness.invoke(baseArgs())).acceptedAt,leap);
  assert.equal(transport.calls.length,1);
});

