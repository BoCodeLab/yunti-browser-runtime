import test from "node:test"
import assert from "node:assert/strict"
import { BridgeHub } from "../mcp/bridge-hub.js"
import { createToolDispatcher } from "../extension/tool-handlers.js"
import { createOperationDiagnostics } from "../extension/operation-diagnostics.js"
import { createSessionManager } from "../extension/session-manager.js"
import { invalidateSettingsCache } from "../extension/settings.js"
import { readFile } from "node:fs/promises"
import vm from "node:vm"
import { describeOperation } from "../lib/operation-ledger.js"

const route = "yunti-page-100-12345678-1234-1234-1234-123456789012"

test("long route activity remains visible only to its owner, including after tab closure", () => {
  const hub = new BridgeHub()
  hub.registerSession({ browserSessionId: route, userId: "owner", kind: "page", tabId: 100 })
  hub.recordActivity({ type: "tool-request", tool: "yunti_observe_page", browserSessionId: route, operationId: "op-one" })
  assert.equal(hub.consoleState({ userId: "owner" }).recentActivity.length, 1)
  assert.equal(hub.consoleState({ userId: "other" }).recentActivity.length, 0)
  assert.equal(hub.consoleState({ userId: "owner" }).recentActivity[0].operationId, "op-one")
  hub.unregisterSession(route, { userId: "owner" })
  assert.equal(hub.consoleState({ userId: "owner" }).recentActivity.length, 2)
  assert.equal(hub.consoleState({ userId: "other" }).recentActivity.length, 0)
})

test("observe dispatcher propagates operation id and returns its stage diagnostics", async () => {
  const stages = []
  const posted = []
  const session = { kind: "page", tabId: 100, browserSessionId: route }
  globalThis.chrome = { tabs: { sendMessage: async (_tabId, message) => {
    assert.equal(message.arguments._yuntiDiagnostics.operationId, "op-observe")
    return { observationId: "obs-one", elements: [], scrollableContainers: [] }
  } } }
  const { executeToolRequest } = createToolDispatcher({
    sessionsByTab: new Map([[100, session]]), cdp: {},
    postBridge: async (_path, body) => { posted.push(body); return { accepted: true } },
  })
  await executeToolRequest(100, session, {
    id: "op-observe", tool: "yunti_observe_page", arguments: {},
    operationDiagnostics: {
      mark: (stage) => stages.push(stage),
      snapshot: () => ({ operationId: "op-observe", diagnosticsVersion: "observe-stages-v1", lastStage: stages.at(-1) }),
    },
  })
  assert.equal(posted[0].ok, true)
  assert.equal(posted[0].result.diagnostics.lastStage, "bridge_post_start")
  assert.deepEqual(stages, ["route_start", "route_ready", "message_sent", "message_replied", "bridge_post_start"])
})

test("progress is bounded, payload-free, tab/document scoped and does not regress", () => {
  let now = 0
  const tracker = createOperationDiagnostics({ now: () => now, limit: 2 })
  const op = tracker.begin("op", 100)
  op.mark("message_sent")
  const sender = { tab: { id: 100 }, frameId: 0 }
  const message = { operationId: "op", stage: "content_received", sequence: 1, elapsedMs: 0, documentTimeOrigin: 123 }
  assert.equal(tracker.receive(message, { tab: { id: 101 }, frameId: 0 }), false)
  assert.equal(tracker.receive(message, { ...sender, frameId: 1 }), false)
  assert.equal(tracker.receive(message, sender), true)
  now = 50
  assert.equal(tracker.receive({ ...message, stage: "candidates_done", sequence: 2, elapsedMs: 30,
    counts: { candidateCount: 8, text: "secret", returnedElements: -1 }, text: "secret" }, sender), true)
  assert.equal(tracker.receive({ ...message, sequence: 3, documentTimeOrigin: 124 }, sender), false)
  assert.equal(tracker.receive(message, sender), false)
  op.mark("message_replied")
  tracker.receive({ ...message, stage: "describe_start", sequence: 3, elapsedMs: 40 }, sender)
  now = 70
  const snapshot = op.snapshot()
  assert.equal(snapshot.lastStage, "message_replied")
  assert.equal(snapshot.lastProgressAgeMs, 20)
  assert.equal(snapshot.stages.find((s) => s.stage === "candidates_done").durationMs, 30)
  assert.deepEqual(snapshot.counts, { candidateCount: 8 })
  assert.equal(JSON.stringify(snapshot).includes("secret"), false)
  tracker.begin("next", 101)
  tracker.begin("last", 102)
  assert.equal(tracker.receive({ ...message, sequence: 4 }, sender), false)
  tracker.clear()
})

test("DOM observer emits scan boundaries without changing the observation", async () => {
  const root = { scrollLeft: 0, scrollTop: 0, scrollWidth: 100, scrollHeight: 100 }
  const document = { readyState: "complete", title: "Fixture", documentElement: root, scrollingElement: root,
    querySelectorAll: () => [], }
  const context = vm.createContext({ document, location: { href: "https://example.invalid/", origin: "https://example.invalid" },
    innerWidth: 100, innerHeight: 100, devicePixelRatio: 1 })
  vm.runInContext(await readFile(new URL("../extension/dom-observer.js", import.meta.url), "utf8"), context)
  const stages = []
  const observation = context.YuntiBrowserRuntimeObserver.observePage({ maxElements: 3 }, (stage) => stages.push(stage))
  assert.equal(observation.elementCount, 0)
  assert.deepEqual(stages, ["candidates_start", "candidates_done", "describe_start", "describe_done", "scroll_scan_start", "scroll_candidates_done", "scroll_scan_done"])
})

test("watchdog reports the last received phase and rejects late progress", async (t) => {
  const originalChrome = globalThis.chrome, originalFetch = globalThis.fetch
  invalidateSettingsCache()
  let delivered = false, finish
  const result = new Promise((resolve) => { finish = resolve })
  globalThis.chrome = {
    storage: { local: { get: async () => ({ browserControllerId: "controller-test" }), set: async () => {} } },
    tabs: { query: async () => [{ id: 100 }] },
    runtime: { getManifest: () => ({ version: "1.1.0" }) },
  }
  globalThis.fetch = async (url, options = {}) => {
    if (String(url).includes("/extension/poll")) {
      if (!delivered) { delivered = true; return { json: async () => ({
        type: "tool_request", id: "op-timeout", tool: "yunti_observe_page", route: { tabId: 100 }, arguments: {}, deadlineAt: Date.now() + 2000,
      }) } }
      return new Promise((_resolve, reject) => options.signal.addEventListener("abort", () => reject(new Error("stopped")), { once: true }))
    }
    if (String(url).endsWith("/extension/result")) finish(JSON.parse(options.body))
    return { ok: true, json: async () => ({ ok: true }) }
  }
  const manager = createSessionManager({ controllerToolWatchdogMs: 100, sessionStore: { load: async () => {} } })
  t.after(() => { manager.stop(); globalThis.chrome = originalChrome; globalThis.fetch = originalFetch; invalidateSettingsCache() })
  manager.setToolRequestHandler(async (_tab, _session, event) => {
    event.operationDiagnostics.mark("message_sent")
    await manager.handleMessage({ type: "yunti_tool_progress", operationId: event.id, stage: "scroll_scan_start",
      elapsedMs: 10, sequence: 1, documentTimeOrigin: 123 }, { tab: { id: 100 }, frameId: 0 })
    await new Promise(() => {})
  })
  await manager.registerBrowserController()
  const timeout = await Promise.race([result, new Promise((_, reject) => setTimeout(() => reject(new Error("watchdog did not fire")), 2500))])
  assert.equal(timeout.failure.code, "EXTENSION_TOOL_TIMEOUT")
  assert.equal(timeout.failure.retryBudget, 0)
  assert.equal(timeout.failure.resultUncertain, true)
  assert.equal(timeout.failure.diagnostics.operationId, "op-timeout")
  assert.equal(timeout.failure.diagnostics.lastStage, "scroll_scan_start")
  assert.equal(timeout.failure.diagnostics.phase, "execution")
  await new Promise((resolve) => setTimeout(resolve, 0))
  const late = await manager.handleMessage({ type: "yunti_tool_progress", operationId: "op-timeout", stage: "content_done",
    elapsedMs: 110, sequence: 2, documentTimeOrigin: 123 }, { tab: { id: 100 }, frameId: 0 })
  assert.equal(late.ok, false)
})

test("ledger retains both MCP request identity and bridge operation identity", () => {
  const entry = describeOperation({ requestId: 5, tool: "yunti_observe_page", status: "failed",
    failure: { code: "EXTENSION_TOOL_TIMEOUT", diagnostics: { operationId: "op-five" } } })
  assert.equal(entry.requestId, 5)
  assert.equal(entry.operationId, "op-five")
})

test("concurrent bridge calls keep their own operation ids and sanitized diagnostics", async () => {
  const hub = new BridgeHub()
  hub.registerSession({ browserSessionId: route, userId: "owner", kind: "page", tabId: 100 })
  const first = hub.callTool("yunti_observe_page", { userId: "owner", browserSessionId: route })
  const second = hub.callTool("yunti_observe_page", { userId: "owner", browserSessionId: route })
  const [one, two] = hub.sessions.get(route).queue
  assert.notEqual(one.id, two.id)
  const diagnostic = (id, stage) => ({ diagnosticsVersion: "observe-stages-v1", operationId: id,
    lastStage: stage, stages: [{ stage, source: "content", elapsedMs: 10, text: "secret" }], counts: { candidateCount: 2, password: "secret" }, password: "secret" })
  hub.submitResult({ browserSessionId: route, requestId: two.id, ok: true, result: { diagnostics: diagnostic(two.id, "bridge_post_start") } })
  hub.submitResult({ browserSessionId: route, requestId: one.id, ok: false, error: "Timed out", failure: {
    code: "EXTENSION_TOOL_TIMEOUT", retryable: false, retryBudget: 0, resultUncertain: true, diagnostics: diagnostic(one.id, "scroll_scan_start"),
  } })
  await assert.rejects(first, (error) => error.structuredFailure.diagnostics.operationId === one.id && error.structuredFailure.retryBudget === 0)
  assert.ok((await second).diagnostics.bridgeAcceptedAt)
  const activity = hub.consoleState({ userId: "owner" }).recentActivity
  assert.equal(activity.filter((event) => event.operationId === one.id).length, 2)
  assert.equal(activity.filter((event) => event.operationId === two.id).length, 2)
  assert.equal(activity[0].summary.diagnostics.lastStage, "scroll_scan_start")
  assert.equal(JSON.stringify(activity).includes("secret"), false)
})

for (const [scenario, lastStage] of [
  ["route", "route_start"], ["message", "message_sent"],
  ["scan", "scroll_scan_start"], ["reply", "content_done"], ["bridge", "bridge_post_start"],
]) {
  test(`dispatcher/watchdog classifies a stalled ${scenario} stage`, { timeout: 3000 }, async (t) => {
    const originalChrome = globalThis.chrome, originalFetch = globalThis.fetch
    invalidateSettingsCache()
    let delivered = false, finish
    const result = new Promise((resolve) => { finish = resolve })
    const stuck = () => new Promise(() => {})
    let manager
    globalThis.chrome = {
      storage: { local: { get: async () => ({ browserControllerId: "controller-test" }), set: async () => {} } },
      tabs: { query: async () => [{ id: 100 }], sendMessage: async () => {
        if (scenario === "scan" || scenario === "reply") {
          await manager.handleMessage({ type: "yunti_tool_progress", operationId: `op-${scenario}`, stage: lastStage,
            elapsedMs: 10, sequence: 1, documentTimeOrigin: 123 }, { tab: { id: 100 }, frameId: 0 })
        }
        if (scenario !== "bridge") return stuck()
        return { observationId: "obs", elements: [] }
      } }, runtime: { getManifest: () => ({ version: "1.1.0" }) },
    }
    globalThis.fetch = async (url, options = {}) => {
      if (String(url).includes("/extension/poll")) {
        if (!delivered) { delivered = true; return { json: async () => ({
          type: "tool_request", id: `op-${scenario}`, tool: "yunti_observe_page", route: { tabId: 100 }, arguments: {}, deadlineAt: Date.now() + 2000,
        }) } }
        return new Promise((_resolve, reject) => options.signal.addEventListener("abort", () => reject(new Error("stopped")), { once: true }))
      }
      if (String(url).endsWith("/extension/result")) finish(JSON.parse(options.body))
      return { ok: true, json: async () => ({ ok: true }) }
    }
    manager = createSessionManager({ controllerToolWatchdogMs: 100, sessionStore: { load: async () => {} } })
    t.after(() => { manager.stop(); globalThis.chrome = originalChrome; globalThis.fetch = originalFetch; invalidateSettingsCache() })
    if (scenario !== "route") manager.sessionsByTab.set(100, { kind: "page", tabId: 100, browserSessionId: route })
    const dispatcher = createToolDispatcher({ sessionsByTab: manager.sessionsByTab, cdp: {}, ensureTabRegistered: stuck,
      postBridge: scenario === "bridge" ? stuck : manager.postBridge })
    manager.setToolRequestHandler(dispatcher.executeToolRequest)
    await manager.registerBrowserController()
    const failure = (await result).failure
    assert.equal(failure.code, "EXTENSION_TOOL_TIMEOUT")
    assert.equal(failure.diagnostics.lastStage, lastStage)
    assert.equal(failure.retryBudget, 0)
  })
}
