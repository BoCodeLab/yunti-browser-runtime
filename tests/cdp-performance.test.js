import test from "node:test"
import assert from "node:assert/strict"
import { createCdpController, createDiagnosticEventBatcher } from "../extension/cdp.js"
import { createToolDispatcher } from "../extension/tool-handlers.js"
import { BridgeHub } from "../mcp/bridge-hub.js"

const route = "yunti-page-100-12345678-1234-1234-1234-123456789012"

function fakeChrome() {
  const calls = []
  let eventListener = null
  return {
    calls,
    emit(source, method, params) { eventListener?.(source, method, params) },
    chrome: {
      debugger: {
        attach(_target, _version, callback) { calls.push("attach"); callback() },
        sendCommand(_target, method, _params, callback) { calls.push(method); callback({}) },
        detach(_target, callback) { callback() },
        onEvent: { addListener(listener) { eventListener = listener } },
        onDetach: { addListener() {} },
      },
      runtime: { get lastError() { return null } },
    },
  }
}

function event(index, sessionId = route) {
  return { cdpEvent: { browserSessionId: sessionId, tabId: 100, method: `Page.event${index}`, params: {} } }
}

test("CDP batcher groups events and reports bounded-queue drops by page", async () => {
  const batches = []
  const batcher = createDiagnosticEventBatcher({
    postBatch: async (batch) => batches.push(batch),
    batchSize: 10,
    queueLimit: 2,
    flushIntervalMs: 60_000,
  })
  batcher.enqueue(event(1))
  batcher.enqueue(event(2))
  batcher.enqueue(event(3))
  await batcher.drain()

  assert.equal(batches.length, 1)
  assert.deepEqual(batches[0].events.map((item) => item.cdpEvent.method), ["Page.event2", "Page.event3"])
  assert.deepEqual(batches[0].droppedBySession, { [route]: 1 })
  assert.equal(batcher.stats().queuedEvents, 0)
})

test("large raw CDP payload is marked truncated while the sanitized console event survives", async () => {
  const batches = []
  const batcher = createDiagnosticEventBatcher({
    postBatch: async (batch) => batches.push(batch),
    maxEventBytes: 512,
    flushIntervalMs: 60_000,
  })
  batcher.enqueue({
    cdpEvent: { browserSessionId: route, tabId: 100, method: "Runtime.consoleAPICalled", params: { value: "x".repeat(1000) } },
    consoleEvent: { browserSessionId: route, text: "safe summary" },
  })
  await batcher.drain()

  assert.equal(batches[0].events[0].cdpEvent.params.truncated, true)
  assert.equal(batches[0].events[0].consoleEvent.text, "safe summary")
  assert.equal(batches[0].events[0].cdpEvent.params.payloadBytes > 256, true)
})

test("failed batch delivery becomes a visible drop count on the next flush", async () => {
  const batches = []
  let fail = true
  const batcher = createDiagnosticEventBatcher({
    postBatch: async (batch) => {
      batches.push(batch)
      if (fail) { fail = false; throw new Error("offline") }
    },
    flushIntervalMs: 60_000,
  })
  batcher.enqueue(event(1))
  await batcher.drain()
  assert.equal(batcher.stats().droppedEvents, 1)
  await batcher.drain()
  assert.deepEqual(batches[1].events, [])
  assert.deepEqual(batches[1].droppedBySession, { [route]: 1 })
})

test("ordinary CDP attachment enables Page only; capture domains are opt-in", async (t) => {
  const originalChrome = globalThis.chrome
  const fake = fakeChrome()
  globalThis.chrome = fake.chrome
  t.after(() => { globalThis.chrome = originalChrome })
  const cdp = createCdpController({ sessionsByTab: new Map(), postBridge: async () => ({}) })

  const first = await cdp.ensureCdpAttached(100)
  assert.deepEqual(fake.calls, ["attach", "Page.enable"])
  assert.equal(first.timingsMs.attach >= 0, true)
  assert.equal(first.timingsMs.domains.Page >= 0, true)

  await cdp.ensureCdpAttached(100)
  assert.deepEqual(fake.calls, ["attach", "Page.enable"])
  await cdp.ensureCdpAttached(100, "1.3", { domains: ["Page", "Runtime", "Log"] })
  assert.deepEqual(fake.calls, ["attach", "Page.enable", "Runtime.enable", "Log.enable"])
})

test("event forwarder batches both raw CDP and sanitized console records", async (t) => {
  const originalChrome = globalThis.chrome
  const fake = fakeChrome()
  globalThis.chrome = fake.chrome
  t.after(() => { globalThis.chrome = originalChrome })
  const posted = []
  const cdp = createCdpController({
    sessionsByTab: new Map([[100, { browserSessionId: route }]]),
    postBridge: async (path, body) => { posted.push({ path, body }); return { accepted: true } },
    forwardConsoleEvent: (_session, tabId, method, params) => ({
      browserSessionId: route, tabId, method, text: params.args?.[0]?.value || "",
    }),
  })
  cdp.installCdpEventForwarder()
  fake.emit({ tabId: 100 }, "Runtime.consoleAPICalled", { type: "log", args: [{ type: "string", value: "hello" }] })
  await cdp.flushDiagnosticEvents()

  assert.equal(posted.length, 1)
  assert.equal(posted[0].path, "/extension/event-batch")
  assert.equal(posted[0].body.events[0].cdpEvent.method, "Runtime.consoleAPICalled")
  assert.equal(posted[0].body.events[0].consoleEvent.text, "hello")
})

test("old Bridge endpoint fallback retains per-event ingestion", async (t) => {
  const originalChrome = globalThis.chrome
  const fake = fakeChrome()
  globalThis.chrome = fake.chrome
  t.after(() => { globalThis.chrome = originalChrome })
  const posted = []
  const cdp = createCdpController({
    sessionsByTab: new Map([[100, { browserSessionId: route }]]),
    postBridge: async (path, body) => {
      posted.push({ path, body })
      if (path === "/extension/event-batch") throw new Error("bridge HTTP 404")
      return { accepted: true }
    },
    forwardConsoleEvent: (_session, tabId) => ({ browserSessionId: route, tabId, text: "hello" }),
  })
  cdp.installCdpEventForwarder()
  fake.emit({ tabId: 100 }, "Runtime.consoleAPICalled", { type: "log", args: [] })
  await cdp.flushDiagnosticEvents()

  assert.deepEqual(posted.map((item) => item.path), [
    "/extension/event-batch", "/extension/cdp-event", "/extension/console-event",
  ])
})

test("Bridge batch preserves console redaction and exposes event drops", () => {
  const hub = new BridgeHub()
  hub.registerSession({ browserSessionId: route, userId: "owner", kind: "page", tabId: 100 })
  const result = hub.recordDiagnosticEventBatch({
    batchId: "batch-one",
    events: [{
      cdpEvent: { browserSessionId: route, tabId: 100, method: "Runtime.consoleAPICalled", params: { args: [] } },
      consoleEvent: { browserSessionId: route, tabId: 100, text: "password=private" },
    }],
    droppedBySession: { [route]: 3 },
  })

  assert.deepEqual(result, { accepted: true, acceptedCdp: 1, acceptedConsole: 1, rejected: 0 })
  const consoleResult = hub.listConsoleMessages({ userId: "owner", browserSessionId: route })
  const cdpResult = hub.listCdpEvents({ userId: "owner", browserSessionId: route })
  assert.equal(consoleResult.events[0].text.includes("private"), false)
  assert.equal(consoleResult.droppedEvents, 3)
  assert.equal(cdpResult.droppedEvents, 3)
  const duplicate = hub.recordDiagnosticEventBatch({
    batchId: "batch-one",
    events: [{ cdpEvent: { browserSessionId: route, tabId: 100, method: "Page.loadEventFired", params: {} } }],
    droppedBySession: { [route]: 7 },
  })
  assert.equal(duplicate.duplicate, true)
  assert.equal(hub.listCdpEvents({ userId: "owner", browserSessionId: route }).total, 1)
  assert.equal(hub.listConsoleMessages({ userId: "owner", browserSessionId: route }).droppedEvents, 3)
})

test("older controller inventory cannot mark a page registered afterward as closed", () => {
  const hub = new BridgeHub()
  const browserInstanceId = "yunti-browser-fixture"
  const controller = {
    browserSessionId: browserInstanceId,
    userId: "owner",
    kind: "browser_controller",
    browserInstanceId,
    liveTabIds: [100],
    inventoryCapturedAt: "2026-11-04T00:00:00.000Z",
  }
  const pageSession = {
    browserSessionId: route,
    userId: "owner",
    kind: "page",
    tabId: 100,
    browserInstanceId,
    registeredAt: "2026-11-04T00:00:01.000Z",
  }

  hub.registerSession(controller)
  hub.registerSession(pageSession)
  hub.registerSession({
    ...controller,
    liveTabIds: [],
    inventoryCapturedAt: "2026-11-04T00:00:00.500Z",
  })

  assert.ok(hub.getLiveSession(route))
  assert.equal(hub.getStaleSession(route), null)

  hub.registerSession({
    ...controller,
    liveTabIds: [],
    inventoryCapturedAt: "2026-11-04T00:00:02.000Z",
  })

  assert.equal(hub.getLiveSession(route), null)
  assert.equal(hub.getStaleSession(route)?.reason, "browser tab no longer exists")
})

test("console listing enables capture on the selected pages before reading the cache", async () => {
  const hub = new BridgeHub()
  const second = route.replace("page-100", "page-101")
  hub.registerSession({ browserSessionId: route, userId: "owner", kind: "page", tabId: 100 })
  hub.registerSession({ browserSessionId: second, userId: "owner", kind: "page", tabId: 101 })
  const calls = []
  hub.callTool = async (tool, args) => {
    calls.push({ tool, args })
    return { enabled: true }
  }

  await hub.callBridgeLocalTool("yunti_list_console_messages", { userId: "owner", browserSessionId: route })
  assert.deepEqual(calls.map(({ tool, args }) => [tool, args.tabId]), [["yunti_enable_console_capture", 100]])
  calls.length = 0
  await hub.callBridgeLocalTool("yunti_list_console_messages", { userId: "owner", allSessions: true })
  assert.deepEqual(calls.map(({ tool, args }) => [tool, args.tabId]).sort((a, b) => a[1] - b[1]), [
    ["yunti_enable_console_capture", 100], ["yunti_enable_console_capture", 101],
  ])
})

test("internal console capture request enables Runtime and Log and drains replay before replying", async () => {
  const calls = []
  const posted = []
  const session = { kind: "page", tabId: 100, browserSessionId: route }
  const { executeToolRequest } = createToolDispatcher({
    sessionsByTab: new Map([[100, session]]),
    cdp: {
      ensureCdpAttached: async (tabId, version, options) => {
        calls.push({ kind: "enable", tabId, version, domains: options.domains })
      },
      flushDiagnosticEvents: async () => {
        calls.push({ kind: "flush" })
        return { queuedEvents: 0, droppedEvents: 0 }
      },
    },
    postBridge: async (path, body) => { posted.push({ path, body }); return { accepted: true } },
  })
  await executeToolRequest(100, session, {
    id: "console-init", tool: "yunti_enable_console_capture", arguments: {},
  })

  assert.deepEqual(calls, [
    { kind: "enable", tabId: 100, version: "1.3", domains: ["Page", "Runtime", "Log"] },
    { kind: "flush" },
  ])
  assert.equal(posted.at(-1).path, "/extension/result")
  assert.equal(posted.at(-1).body.result.enabled, true)
})

test("evaluate timeout covers CDP attachment and prevents execution after the deadline", async () => {
  const originalChrome = globalThis.chrome
  globalThis.chrome = { runtime: { lastError: null } }
  const session = { kind: "page", tabId: 100, browserSessionId: route }
  const posted = []
  let evaluateCalls = 0
  const { executeToolRequest } = createToolDispatcher({
    sessionsByTab: new Map([[100, session]]),
    cdp: {
      ensureCdpAttached: async (_tabId, _version, options) => {
        assert.equal(options.domains.includes("Runtime"), false)
        assert.equal(options.domains.includes("Log"), false)
        await new Promise((resolve) => setTimeout(resolve, 300))
        return { timingsMs: { attach: 300, domains: { Page: 0 } } }
      },
      chromeDebuggerSendCommand: async () => {
        evaluateCalls += 1
        return { result: { type: "number", value: 1 } }
      },
    },
    postBridge: async (path, body) => { posted.push({ path, body }); return { accepted: true } },
  })
  try {
    await executeToolRequest(100, session, {
      id: "evaluate-deadline", tool: "yunti_evaluate_script",
      arguments: { expression: "1", timeoutMs: 250 },
    })
  } finally {
    globalThis.chrome = originalChrome
  }

  assert.equal(evaluateCalls, 0)
  const response = posted.find((item) => item.path === "/extension/result")?.body
  assert.equal(response.ok, false)
  assert.equal(response.failure.code, "YUNTI_CDP_TIMEOUT")
  assert.equal(response.failure.retryBudget, 0)
  assert.equal(response.failure.diagnostics.cdpTimingsMs.total >= 250, true)
})
