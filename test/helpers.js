import { Context } from "@deepseek-ai/cordis";
import SystemPrompt from "@deepseek-ai/dsh-system-prompt";
import { ToolRuntime } from "@deepseek-ai/dsh-tools";
import nodemailer from "nodemailer";
import * as plugin from "../lib/index.js";

export function mockTransport({ error, hang = false, accepted } = {}) {
  const calls = [];
  let closed = 0;
  const transport = {
    calls,
    get closed() {
      return closed;
    },
    async sendMail(message) {
      calls.push(message);
      if (error) throw error;
      if (hang) return new Promise(() => {});
      return {
        accepted: accepted === undefined ? [message.to] : accepted,
        rejected: [],
      };
    },
    async close() {
      closed += 1;
    },
  };
  return transport;
}

/**
 * Replace nodemailer's factory only for this test. Production code has no
 * transport injection seam; the module is restored from t.after().
 */
export function installMockTransport(t, transport) {
  const original = nodemailer.createTransport;
  const creations = [];
  nodemailer.createTransport = (options) => {
    creations.push(options);
    return transport;
  };
  t.after(() => {
    nodemailer.createTransport = original;
  });
  return creations;
}

export function mockApproval(outcome) {
  const requests = [];
  return {
    requests,
    async request(request) {
      requests.push(request);
      return outcome;
    },
  };
}

export async function createHarness({ config = {}, approval } = {}) {
  const ctx = new Context();
  if (approval) ctx.provide("approval", approval);

  const system = ctx.plugin(SystemPrompt, {
    includeHarnessIdentity: false,
    includeRuntimeContext: false,
  });
  await system;
  const tools = ctx.plugin(ToolRuntime);
  await tools;
  const progress = ctx.plugin(plugin, config);
  await progress;

  const definition = ctx.tools.get("progress_mail");
  if (!definition) throw new Error("progress_mail was not registered");
  let disposed = false;

  return {
    ctx,
    definition,
    async invoke(args, { agent, signal } = {}) {
      const callId = `call-${Math.random().toString(16).slice(2)}`;
      return definition.execute(args, {
        callId,
        rootCallId: callId,
        name: "progress_mail",
        arguments: args,
        signal: signal ?? new AbortController().signal,
        agent,
      });
    },
    async dispose() {
      if (disposed) return;
      disposed = true;
      await progress.dispose();
      await tools.dispose();
      await system.dispose();
    },
  };
}

export function baseArgs(overrides = {}) {
  return {
    mode: "send",
    jobId: "job-1",
    eventId: "event-1",
    status: "in_progress",
    taskName: "Review sample",
    progressPercent: 42,
    ...overrides,
  };
}

import { prepare } from "../lib/authorization.js";
import { validateInvocation } from "../lib/message.js";
export function consentFor(settings,args) {
  const checked = validateInvocation(args);
  if (!checked.ok) throw new Error("Invalid test inputs");
  const {jobId,eventId,status} = args;
  return {jobId,eventId,status,consent:true,binding:prepare(settings,checked.value).binding};
}
