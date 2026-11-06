# Observation stages and CDP diagnostics

Yunti 1.1.0 includes diagnostic revision `observe-stages-v1`.

This patch adds bounded progress telemetry to `yunti_observe_page` and repairs activity filtering for long runtime route IDs. It does not change the 12-second watchdog or permit retries of uncertain actions.

## Diagnostics

Normal observation results and watchdog failures contain `diagnostics.operationId`, `lastStage`, `lastProgressAgeMs`, local stage durations, document time origin, and bounded numeric counts. Content progress is sent before and after candidate collection, element descriptions and scroll scanning, independently from the final observation reply. Progress must match an active operation, its top-level tab, document and sequence. Late progress is ignored.

Background and content durations are measured against separate local clocks. `sourceElapsedMs` and `durationMs` belong to the indicated source; they must not be subtracted across sources. Background receipt time is recorded separately. Bridge receipt adds `bridgeAcceptedAt`.

Activity is associated with its original user/route identity before presentation redaction. User-scoped history survives tab closure. `operationId` disambiguates concurrent calls; a route fingerprint distinguishes redacted routes. Failure summaries retain only allowlisted diagnostic metadata. The optional operation ledger retains the MCP request ID and the Bridge operation ID separately.

## CDP collection

Ordinary script evaluation enables only Page by default. Console inspection enables Runtime and Log on demand and drains replay before replying. CDP and console events use bounded batches: at most 50 entries per batch, a queue of 2,000 entries, and an approximately 16 KB raw event limit. Truncation and delivery drops are reported. Older Bridges fall back to individual endpoints; the receiving Bridge deduplicates batch IDs.

The evaluation timeout covers attachment, domain enabling and evaluation. Results expose phase timings. A timeout can leave side effects uncertain, so verify state before retrying. Controller inventories collected before a page registered cannot mark that newly registered page closed.

## Verification

```bash
npm ci
node --test tests/timeout-diagnostics.test.js tests/cdp-performance.test.js
node scripts/validate-diagnostics-browser.js
```

The browser test uses the declared `playwright-core` dependency, a new Chromium profile, a copied extension and ephemeral loopback servers. It never uses a signed-in user profile or updates the installed runtime. Its fault injection blocks only the synthetic test page. Set `CHROMIUM_EXECUTABLE` to an installed Chromium executable if the default Playwright browser is unavailable. Results are saved under `.artifacts/diagnostics/`.

Run `npm run release:check` from the complete source checkout. Set `YUNTI_E2E=1` to include the real-browser suites and `YUNTI_E2E_HEADLESS=1` for hidden Chromium windows. Tests omitted from npm distributions are available in the source repository.

## Deployment verification

After deploying, reload the extension and restart the Bridge, then verify the Bridge diagnostic revision, the controller's `observationDiagnosticsVersion` capability, and actual content-stage telemetry. A version string alone does not establish that the diagnostic code is loaded.

Test results and remaining limits are recorded in [Project Status](PROJECT_STATUS.md). Progress messages contain stage names, timings and numeric counts, not page text or input values. Fixture acceptance does not prove the cause of a historical business-page timeout.
