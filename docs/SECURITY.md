# Security, Permissions, And Privacy Notes

## Current Boundary

The first release is local single-user software:

- bridge binds to `127.0.0.1` by default;
- local loopback bridge routes do not require a token by default;
- setting `YUNTI_BROWSER_BRIDGE_TOKEN` enables `x-yunti-browser-token` checks
  for bridge routes, and binding to a non-loopback host requires a token;
- setting `YUNTI_BROWSER_REQUIRE_ROUTE=1` makes page tools fail closed with
  `YUNTI_ROUTE_REQUIRED` when no explicit page route is supplied, instead of
  falling back to the active tab;
- CORS only echoes local debug origins and browser-extension origins by default;
- extension talks to the local bridge;
- MCP tools default to `userId=local`;
- no remote relay is part of the documented install path.

When bridge auth is enabled in owner mode, the MCP server prints the bridge token
header value to stderr so the extension popup can be configured. Treat stderr
logs as sensitive whenever a token is configured.

Tool results are delivered to the connected MCP client. Its model provider,
telemetry, retention, and logging settings are outside Yunti's local transport
boundary. A local Bridge does not mean the connected agent processes data only
on this machine.

## Data Handling

- Cookies and raw authorization headers are not returned by network tools.
- Network URLs, headers, request bodies, and console messages are sanitized.
- Learning memory sanitizes likely secrets and PII-like text before writing
  title, detail, tags, or source fields to disk. Agents should still avoid
  intentionally submitting raw secrets or personal data to memory.
- DOM observation defaults to `balanced` redaction for credential-like values.
  `strict` redaction additionally hides PII-like text (likely email, phone,
  Luhn-valid payment-card-like values, and address-like text) and, in structured
  observation fields such as titles, labels, names, visible text, placeholders,
  values, and select option text, any value of 16 or more characters.
- Learning memory is stored under `~/.yunti_agent/users/{userId}/memory`.
- Raw CDP event diagnostics are an explicit low-level exception: payloads are
  not redacted, are cached only in memory, and should be cleared after debugging
  with `yunti_clear_cdp_events`.
- Raw CDP commands, script evaluation values, and performance traces may also
  contain unredacted page data. Redaction is heuristic and does not guarantee
  that every credential or sensitive value is recognized.
- Human demonstration trace recording is an explicit raw-data exception: it
  stores request/response headers and bodies, cookies, DOM subtrees, per-step
  screenshots, and password field values without redaction under
  `~/.yunti_agent/artifacts/traces/<traceId>/`. Only record on a profile you own,
  and treat the artifact directory as credentials.
- Task recording (`yunti_record_video`) captures one task tab's visible video
  without audio, saves MP4 when the browser supports it and WebM otherwise, and
  is capped at 30 seconds / 20 MB.
- The optional operation ledger is disabled by default. Setting
  `YUNTI_BROWSER_LEDGER=1` records tool names, argument keys, and hashes only,
  not argument values.
- Screenshot tools return real visible pixels. They do not inherit DOM
  redaction and should be used only when visual evidence is needed.
- `yunti_get_page_snapshot` returns a plain page overview that includes short
  value previews and is not covered by DOM observation redaction. Prefer
  `yunti_observe_page` with the desired `redaction` mode on sensitive pages.
- The content script does not call product-specific login APIs.

## Browser Permissions

The extension uses browser permissions required for automation:

- `tabs` for tab inventory and activation;
- `debugger` for CDP commands;
- `scripting` for on-demand content-script recovery and stylesheet injection;
- `storage` for local bridge URL, optional token, user, and page-match settings;
- `webRequest` for sanitized network observations;
- `downloads` for download inventory and completion diagnostics, and for saving
  a task recording through `chrome.downloads.download`; the download tools
  themselves do not redirect downloads or read downloaded file contents;
- `activeTab` for visible-tab capture fallback paths;
- `tabCapture` for recording one explicitly selected task tab;
- `offscreen` for the offscreen document that runs `MediaRecorder` while a task
  recording is active;
- `alarms` for the periodic browser-controller bridge recovery heartbeat.

The extension declares `<all_urls>` along with explicit `http://*/*` and
`https://*/*` host access so it can register and operate arbitrary local
user-selected pages. It also declares localhost bridge access for the local HTTP
bridge. A narrower allowlist can be configured in the extension popup with page
match patterns, and store-distributed releases should re-review whether broad
host permissions are still appropriate for the intended audience.

The current browser-store readiness audit and submission checklist are tracked
in [EXTENSION_DISTRIBUTION.md](EXTENSION_DISTRIBUTION.md). That document is the
source for store-facing permission rationale, privacy copy, and any future
decision to keep or narrow broad host permissions.
Draft store-facing text is tracked in
[EXTENSION_STORE_COPY.md](EXTENSION_STORE_COPY.md) and must be reviewed before
any browser-store submission.
The pre-store permission strategy is tracked in
[EXTENSION_PERMISSION_STRATEGY.md](EXTENSION_PERMISSION_STRATEGY.md); the
current npm/unpacked path keeps broad local automation permissions, while a
store-candidate path should be designed separately before submission.

Users should only load the extension from a trusted local checkout.

## Privacy Notes

- The runtime is local-first and does not send browser observations to a Yunti
  hosted service.
- Network tools filter cookies, authorization headers, and common sensitive
  fields. This filtering does not apply to arbitrary script results, raw CDP
  responses, or screenshot pixels.
- Console diagnostics and learning memory use shared sanitization for likely
  Bearer tokens, JWTs, private keys, long token-like values, emails, phones,
  Luhn-valid payment-card-like values, and address-like text.
- DOM redaction applies to structured observation text, not to screenshots;
  screenshots are visible page pixels and may contain sensitive content.
- Learning memory is local filesystem data and should not contain secrets.
- Raw CDP diagnostics may contain sensitive payloads; use them only when needed
  for low-level debugging, filter by method/limit where possible, and clear them
  after use.
- Screenshot artifacts may contain all visible sensitive page content; prefer
  structured redacted observations when text/state is enough.
- Agents should summarize sensitive-looking output instead of repeating it.

## Repository Hygiene

- Keep local credentials, npm configuration, private keys, browser profiles,
  diagnostic logs, and screenshots out of commits and release archives.
- `.gitignore` excludes common local credential files and generated artifacts;
  it does not protect files that were already tracked or force-added.
- Before publishing, scan the working tree, reachable Git history, and the
  actual package contents with a secret scanner. Review matches without
  copying raw credential values into issues or public reports.
- If a real secret was committed, revoke or rotate it with its issuer. Removing
  it from the latest file does not remove it from Git history.

## Not Yet Implemented

- Signed extension release package.
- Remote multi-user isolation layer.
- Per-tool allow/deny policy.

Remote deployment must be designed separately and must not use the local
no-token loopback default without an authentication and ownership model.
