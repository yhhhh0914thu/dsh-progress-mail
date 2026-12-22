// One isolated client process per call. Only the ledger and mock mailbox persist.
import assert from "node:assert/strict";
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Duplex } from "node:stream";
import net from "node:net";
import nodemailer from "nodemailer";
import { baseArgs, createHarness, consentFor } from "./helpers.js";

const [dir, reply] = process.argv.slice(2);
assert.ok(["drop", "550", "250"].includes(reply));
const blocked = () => { throw new Error("No network allowed in SMTP fixture"); };
net.Socket.prototype.connect = blocked;
net.Server.prototype.listen = blocked;
let connections = 0;
let submissions = 0;
let inData = false;
let buffer = "";
let message = "";
const answer = (socket, line) => setImmediate(() => socket.push(line + "\r\n"));

class MockServer extends Duplex {
  setTimeout() { return this; }
  _read() {}
  _write(chunk, encoding, done) {
    buffer += chunk.toString("latin1");
    let pos;
    while ((pos = buffer.indexOf("\r\n")) >= 0) {
      const line = buffer.slice(0, pos);
      buffer = buffer.slice(pos + 2);
      if (inData) {
        if (line !== ".") {
          message += line.replace(/^\.\./, ".") + "\r\n";
          continue;
        }
        inData = false;
        submissions++;
        assert.match(message, /Subject: /i);
        assert.match(message, /\r\n\r\n[\s\S]+/);
        assert.match(message, /fixture-end-marker/);
        if (reply === "550") {
          answer(this, "550 5.7.1 policy refusal");
          continue;
        }
        // Commit before the response. A dropped connection loses the final 250.
        appendFileSync(join(dir, "mailbox.jsonl"), JSON.stringify(message) + "\n");
        if (reply === "drop") setImmediate(() => this.destroy());
        else answer(this, "250 2.0.0 queued");
      } else if (/^EHLO /.test(line)) answer(this, "250-mock.example.invalid\r\n250 AUTH PLAIN");
      else if (/^AUTH PLAIN /.test(line)) answer(this, "235 authenticated");
      else if (/^(MAIL FROM|RCPT TO):/.test(line)) answer(this, "250 OK");
      else if (line === "DATA") {
        inData = true;
        answer(this, "354 end with dot");
      } else if (line === "QUIT") answer(this, "221 bye");
      else throw new Error("Unexpected SMTP command");
    }
    done();
  }
}

const create = nodemailer.createTransport.bind(nodemailer);
nodemailer.createTransport = options => create({
  ...options,
  getSocket(_options, callback) {
    connections++;
    const socket = new MockServer();
    callback(null, { connection: socket, secured: true });
    answer(socket, "220 mock.example.invalid ESMTP");
  },
});
process.env.DSH_FIXTURE_ONLY = "dummy";
const config = {
  ownerConfirmed:true, authorizationMode:"rules", smtpPort:465, smtpSecurity:"implicit",
  enabled: true,
  ownerAddress: "owner@example.invalid", fromAddress: "bot@example.invalid",
  smtpHost: "smtp.example.invalid", smtpUsername: "bot@example.invalid",
  passwordEnv: "DSH_FIXTURE_ONLY", ledgerDir: join(dir, "ledger"),
  timeoutMs: 2500,
};
const args=baseArgs({share:["message"],message:"fixture-end-marker"});
config.sendRules=[consentFor(config,args)];
const harness=await createHarness({config});
try {
  const outcome = await harness.invoke(args);
  writeFileSync(join(dir, "outcome.json"), JSON.stringify({connections, submissions, outcome}));
} finally {
  await harness.dispose();
}
