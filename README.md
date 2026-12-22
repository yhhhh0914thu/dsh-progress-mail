# DSH Progress Mail 0.1.3

[中文说明](README.zh-CN.md)

The native `progress_mail` tool processes one explicitly supplied event for one owner mailbox. Sending starts disabled. It never reads task files, messages, URLs or the inbox. There are no listeners, schedules, attachments, HTML, additional recipients or automatic retries.

## Install and verify

Use Node 24 and a dedicated test profile on DSH 0.2.2-rc.1. Dependency installation requires a registry or a populated cache. When working from source, run the first three commands to build the local package. Compare the SHA-256 and contents with the reviewed release before installation.

```powershell
npm install --ignore-scripts
npm test
npm pack --ignore-scripts
Get-FileHash ./dsh-progress-mail-0.1.3.tgz -Algorithm SHA256
tar -tf ./dsh-progress-mail-0.1.3.tgz
dsh plugin --profile mail-demo add ./dsh-progress-mail-0.1.3.tgz
dsh --profile mail-demo --dump-config | Select-String 'dsh-progress-mail'
dsh --profile mail-demo --dump-config-schema | Select-String 'ownerAddress'
```

Use configuration dumps only in an empty test profile. The base profile can check registration. Interactive use requires its own app and model. DSH supplies Cordis and dsh-tools, so pnpm may warn about missing peers. Verify registration and preview on your host.

Before upgrading, disable delivery and back up the private ledger and profile. Replace broad rules with reviewed per-event consent. Old records without a binding still block replay. To uninstall, remove the override row and run `dsh plugin --profile mail-demo remove dsh-progress-mail`. For rollback, keep delivery off and restore the previously reviewed version after checking compatibility. Preserve the ledger.

## Migrating from 0.1.2

Set enabled to false before changing profiles. Remove the old allowApproval field. A legacy true value blocks delivery. A legacy false value is inert. The new authorizationMode defaults to disabled and is never inferred. Choose rules with individually reviewed sendRules, or approval with an empty rule list. Nonempty rules in any other mode invalidate the configuration. A missing or mismatched rule always stops the request, even if a host approval service is available. An unavailable or declined approval cannot use a stored rule. Reload, check the preview and verify the selected policy before reenabling delivery. Keep the original ledger directory.

Duplicate receipts include acceptedAt only for a valid canonical UTC timestamp with milliseconds (YYYY-MM-DDTHH:mm:ss.sssZ). Invalid timestamp metadata is omitted without releasing the claim. Validation checks format and calendar validity, not authenticity. Protect the ledger from other writers.

## Minimize inputs

Provide short, non-sensitive jobId and eventId aliases for deduplication. They stay out of the subject and body. Avoid personal or session identifiers. The status is in_progress, milestone, blocked, completed or failed.

```json
{"jobId":"demo","eventId":"stage-95","status":"milestone","progressPercent":95}
```

- Omitted mode or check validates input without disclosing content. It does not verify the account or network.
- Explicit preview and draft return subject, body, a retention warning and, when both addresses are configured, a binding. Drafts are never queued or saved in a mailbox.
- Only send requests delivery. Tool inputs cannot override the recipient, route, credentials or policy.
- Optional taskName is a public alias up to 64 characters. progressPercent is an integer from 0 through 100. reportedAt is an optional fixed UTC value such as 2026-01-01T12:00:00Z. There is no ambient timestamp in the body.
- Optional keyResult, blocker, nextStep and message each require explicit selection in share. Limit each to one public line of 160 characters. Never paste logs, file paths, private records or transcripts.

```json
{"mode":"preview","jobId":"demo","eventId":"pause","status":"blocked","share":["blocker"],"blocker":"Waiting for review"}
```

## Configure consent

Merge the [profile override](examples/cordis.patch.example.yml) into the test profile's cordis.patch.yml. Update the row in place. Each override replaces the entire config. The other YAML samples are config fragments with fictional addresses.

1. Keep enabled false. Set ownerAddress to your own single address and set ownerConfirmed true only after verifying ownership. Set fromAddress, smtpUsername (mailbox address), smtpHost, smtpPort and smtpSecurity. Use implicit TLS (usually 465) or mandatory starttls (usually 587) with certificate and hostname checks. Use the operator's parameters for standard SMTP, including compatible Coremail deployments.
2. Set passwordEnv to a dedicated variable name only. Inject an app password through a trusted launcher. The default passwordPolicy is preserve. Select strip-ascii-spaces only for a client password with display-only grouping. Set ledgerDir to a private local absolute directory outside the workspace. timeoutMs and global minIntervalMs default to 60000.
3. For exact rules, set authorizationMode to rules, then preview and review the fixed addresses and entire message. In trusted configuration specify jobId, eventId, status and the 64-character hexadecimal binding from preview. Set consent true only for that reviewed event. The sample rule intentionally fails closed. The fingerprint alone confers no authority. Do not give an agent write access to the trusted policy.
4. For interactive approval, set authorizationMode to approval and leave sendRules empty. The prompt includes the full recipient, sender, Message-ID, subject and body. Only allowed-once authorizes this call. Reject incomplete or truncated prompts. Disable this method if the host cannot show the full text. Missing approval services fail closed.
5. Set enabled true only after review. Reload and invoke send with the same fields. A frozen envelope is used for both approval and submission. Changes to IDs, status, final content, sender, owner, account or SMTP route change the fingerprint and Message-ID and invalidate old rules. Once claimed, an event cannot be submitted again, even after new consent.

## Privacy and delivery

Conservative filters block common secrets, cookies, addresses, paths, multiline logs and control characters. False positives and missed secrets are possible. They cannot reliably recognize all personal names, encoded data or private material. Never supply sensitive text. The host may log inputs before validation and retain previews, approval text, addresses, configuration and results. Other plugins and child processes may inherit environment credentials. Isolate the profile, review retention, and restrict access to the configuration and ledger. The plugin cannot erase host logs. Disable interactive approval if recording the prompt is unacceptable.

Receipts omit body, route, raw errors and secrets. Local records store hashes, timestamps and state codes. Hashes may be linkable. accepted indicates SMTP acceptance only, rejected an explicit refusal, not_attempted no submission, and unknown an uncertain outcome. Investigate manually after failure or disconnect. Never change IDs to bypass deduplication. The rate limit does not queue mail and independent ledgers do not coordinate.

Tests use fictional fixtures and memory-only SMTP. They exercise a disconnect after complete DATA, 550 refusal, 250 acceptance, cross-process replay and concurrency. Real TLS handshakes, delivery and host approval displays require separate verification.

## License and dependencies

This plugin is **source-available** under the [MIT + NO CLAUDE License (MITNC-1.0)](LICENSE). Section 2 restricts the grant for excluded parties, so this is not an OSI-approved open source license. Read the [official license text](https://github.com/the-shop/mitnc/blob/main/LICENSE) and keep the copyright notice, permission notice and Section 2 when redistributing the work as required by the license.

Third-party software keeps its own licenses. The plugin uses Nodemailer (MIT-0) and @deepseek-ai/schemastery (MIT). The host supplies @deepseek-ai/cordis and @deepseek-ai/dsh-tools (MIT). Tests also use @deepseek-ai/dsh-system-prompt (MIT). These packages are installed separately. The plugin license does not replace their licenses or notices.
