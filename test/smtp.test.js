import assert from "node:assert/strict";
import test from "node:test";
import { buildEnvelope, classifyResult, createSmtpTransport } from "../lib/smtp.js";
import { installMockTransport, mockTransport } from "./helpers.js";

const settings = {
  smtpHost: "smtp.example.invalid",
  smtpPort: 465,
  smtpSecurity: "implicit",
  timeoutMs: 1234,
  fromAddress: "progress@example.invalid",
  ownerAddress: "owner@example.invalid",
};

test("implicit TLS validates the certificate and hostname with bounded timeouts", (t) => {
  const transport = mockTransport();
  const creations = installMockTransport(t, transport);
  const created = createSmtpTransport(settings, {
    user: "progress@example.invalid",
    pass: "synthetic-not-a-real-password",
  });
  assert.equal(created, transport);
  assert.equal(creations.length, 1);
  assert.deepEqual(creations[0], {
    host: "smtp.example.invalid",
    port: 465,
    secure: true,
    requireTLS: false,
    ignoreTLS: false,
    auth: {
      user: "progress@example.invalid",
      pass: "synthetic-not-a-real-password",
    },
    tls: {
      rejectUnauthorized: true,
      servername: "smtp.example.invalid",
      minVersion: "TLSv1.2",
    },
    connectionTimeout: 1234,
    greetingTimeout: 1234,
    socketTimeout: 1234,
    name: "localhost",
    pool: false,
    logger: false,
    debug: false,
  });
});

test("STARTTLS is mandatory and plaintext fallback is disabled", (t) => {
  const transport = mockTransport();
  const creations = installMockTransport(t, transport);
  createSmtpTransport(
    { ...settings, smtpPort: 587, smtpSecurity: "starttls" },
    { user: "progress@example.invalid", pass: "synthetic" },
  );
  assert.equal(creations[0].secure, false);
  assert.equal(creations[0].requireTLS, true);
  assert.equal(creations[0].ignoreTLS, false);
  assert.equal(creations[0].port, 587);
});

test("the envelope fixes the owner and disables file and URL access", () => {
  const message = { subject: "subject", text: "body" };
  assert.deepEqual(buildEnvelope(settings, message), {
    from: "progress@example.invalid",
    to: "owner@example.invalid",
    subject: "subject",
    text: "body",
    disableFileAccess: true,
    disableUrlAccess: true,
  });
});

test("acceptance must explicitly name the owner and exclude rejection", () => {
  assert.equal(classifyResult({ accepted: ["owner@example.invalid"], rejected: [] }, settings.ownerAddress), "accepted");
  assert.equal(
    classifyResult({ accepted: ["OWNER@example.invalid"], rejected: [] }, settings.ownerAddress),
    "accepted",
  );
  assert.equal(
    classifyResult(
      { accepted: ["owner@example.invalid"], rejected: ["owner@example.invalid"] },
      settings.ownerAddress,
    ),
    "not_accepted",
  );
  for (const info of [
    undefined,
    null,
    {},
    { accepted: [], rejected: [] },
    { accepted: ["other@example.invalid"], rejected: [] },
    { accepted: "owner@example.invalid", rejected: [] },
    { accepted: ["owner@example.invalid"], rejected: "owner@example.invalid" },
  ]) {
    assert.equal(classifyResult(info, settings.ownerAddress), "not_accepted");
  }
});

test("the SMTP module factory is read at call time, not captured at import", (t) => {
  const transport = mockTransport();
  const creations = installMockTransport(t, transport);
  assert.equal(createSmtpTransport(settings, { user: "u@example.invalid", pass: "p" }), transport);
  assert.equal(creations.length, 1);
});
