import assert from "node:assert/strict"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { cp, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises"
import http from "node:http"
import { chromium } from "playwright-core"
import { startBridgeServer } from "../mcp/http-server.js"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const output = join(root, ".artifacts", "diagnostics")
await mkdir(output, { recursive: true })
const bridge = await startBridgeServer({ port: 0, bridgeToken: "" })
const bridgeUrl = `http://127.0.0.1:${bridge.server.address().port}`
const fixture = http.createServer((_request, response) => {
  response.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" })
  response.end('<!doctype html><title>Diagnostics fixture</title><h1>Fixture only</h1><button>Test</button><div style="height:40px;overflow:auto"><div style="height:200px">Fixture scroll area</div></div>')
})
await new Promise((resolve) => fixture.listen(0, "127.0.0.1", resolve))
const extension = await mkdtemp(join(output, "isolated-extension-"))
const profile = await mkdtemp(join(output, "isolated-profile-"))
await cp(join(root, "extension"), extension, { recursive: true })
const settingsPath = join(extension, "settings.js")
await writeFile(settingsPath, (await readFile(settingsPath, "utf8")).replace('"http://127.0.0.1:48887"', JSON.stringify(bridgeUrl)))
const summary = { environment: "isolated Chromium, fresh profile, ephemeral bridge; no user profile or installed runtime changed", bridgeUrl, passed: [] }
let context
const call = (tool, args = {}) => bridge.hub.callTool(tool, { userId: "local", ...args })

try {
  context = await chromium.launchPersistentContext(profile, {
    executablePath: process.env.CHROMIUM_EXECUTABLE || undefined,
    headless: true, args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
  })
  const worker = context.serviceWorkers()[0] || await context.waitForEvent("serviceworker", { timeout: 15000 })
  const deadline = Date.now() + 15000
  while (!bridge.hub.health({ userId: "local" }).extensionConnected) {
    if (Date.now() >= deadline) throw new Error("Isolated extension did not connect")
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  const inventory = await call("yunti_list_browser_targets")
  assert.ok(inventory.browserInstanceId)
  const page = await call("yunti_new_page", { url: `http://127.0.0.1:${fixture.address().port}/`, active: false })
  const args = { browserSessionId: page.browserSessionId, maxElements: 3, maxTextLength: 150, redaction: "strict" }
  const started = Date.now()
  const normal = await call("yunti_observe_page", args)
  assert.equal(normal.diagnostics.diagnosticsVersion, "observe-stages-v1")
  assert.ok(normal.diagnostics.bridgeAcceptedAt)
  assert.ok(normal.diagnostics.stages.some((entry) => entry.stage === "scroll_scan_done"))
  summary.normal = { elapsedMs: Date.now() - started, diagnostics: normal.diagnostics }
  summary.passed.push("real extension observation returns content stages and Bridge receipt")

  // Fault injection is restricted to the task-owned synthetic page and isolated profile.
  await worker.evaluate(async (tabId) => chrome.scripting.executeScript({ target: { tabId }, func: () => {
    const observer = globalThis.YuntiBrowserRuntimeObserver
    globalThis.__diagnosticsOriginalObserve = observer.observePage
    observer.observePage = (args, progress) => {
      progress("scroll_scan_start")
      const until = performance.now() + 13500
      while (performance.now() < until) { /* synthetic blocked scan */ }
      return globalThis.__diagnosticsOriginalObserve(args, progress)
    }
  } }), page.tabId)
  let failure
  try { await call("yunti_observe_page", args) } catch (error) { failure = error.structuredFailure }
  assert.equal(failure?.code, "EXTENSION_TOOL_TIMEOUT")
  assert.equal(failure.diagnostics.lastStage, "scroll_scan_start")
  assert.equal(failure.retryBudget, 0)
  assert.equal(failure.resultUncertain, true)
  summary.timeout = failure
  summary.passed.push("real watchdog identifies blocked scroll scan at 12 seconds")

  await worker.evaluate(async (tabId) => chrome.scripting.executeScript({ target: { tabId }, func: () => {
    globalThis.YuntiBrowserRuntimeObserver.observePage = globalThis.__diagnosticsOriginalObserve
    return document.readyState
  } }), page.tabId)
  const secondPage = await call("yunti_new_page", { url: `http://127.0.0.1:${fixture.address().port}/`, active: false })
  const concurrent = await Promise.all([
    call("yunti_observe_page", args),
    call("yunti_observe_page", { ...args, browserSessionId: secondPage.browserSessionId }),
  ])
  assert.notEqual(concurrent[0].diagnostics.operationId, concurrent[1].diagnostics.operationId)
  assert.equal(bridge.hub.pendingRequests.size, 0)
  const state = bridge.hub.consoleState({ userId: "local" })
  const timeoutActivity = state.recentActivity.find((entry) => entry.operationId === failure.diagnostics.operationId && entry.status === "error")
  assert.equal(timeoutActivity.summary.diagnostics.lastStage, "scroll_scan_start")
  assert.equal(bridge.hub.consoleState({ userId: "other-user" }).recentActivity.length, 0)
  summary.passed.push("late response does not overwrite outcome; two-page observations remain independent")
  summary.passed.push("long-route activity shows timeout stages and remains user scoped")
  console.log(JSON.stringify({ passed: summary.passed, normalMs: summary.normal.elapsedMs, timeoutStage: failure.diagnostics.lastStage }))
} finally {
  await writeFile(join(output, "browser-results.json"), JSON.stringify(summary, null, 2))
  if (context) await context.close()
  fixture.closeAllConnections()
  await new Promise((resolve) => fixture.close(resolve))
  bridge.server.closeAllConnections()
  await new Promise((resolve) => bridge.server.close(resolve))
}
