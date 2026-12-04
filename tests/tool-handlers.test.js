import test from "node:test"
import assert from "node:assert/strict"
import { createToolDispatcher } from "../extension/tool-handlers.js"

test("downloads are reported newest first with their local path and no url secrets", async () => {
  const harness = createDispatcherHarness({
    downloads: [
      { id: 1, filename: "C:\\dl\\older.pdf", url: "https://example.test/older.pdf?token=deadbeef", finalUrl: "https://example.test/older.pdf?token=deadbeef", state: "complete", bytesReceived: 900, totalBytes: 900, mime: "application/pdf", startTime: "2026-10-14T10:00:00Z", exists: true },
      { id: 2, filename: "C:\\dl\\newer.zip", url: "https://example.test/newer.zip", state: "in_progress", bytesReceived: 10, totalBytes: 100, startTime: "2026-10-14T11:00:00Z", exists: true },
    ],
  })
  try {
    await harness.dispatcher.executeToolRequest(123, { browserSessionId: "page", tabId: 123 }, {
      id: "dl", tool: "yunti_list_downloads", arguments: {},
    })
    const result = harness.posted.at(-1).result
    assert.equal(result.returned, 2)
    assert.equal(result.inProgress, 1)
    assert.equal(result.downloads[0].id, 2, "newest first")
    assert.equal(result.downloads[0].filename, "C:\\dl\\newer.zip")
    assert.equal(result.downloads[0].state, "in_progress")
    assert.equal(result.downloads[0].bytesReceived, 10)
    assert.equal(result.downloads[0].totalBytes, 100)

    const older = result.downloads[1]
    assert.equal(older.filename, "C:\\dl\\older.pdf")
    assert.equal(older.state, "complete")
    // A download URL can carry a signed query string; the caller needs the file
    // identity, not the credentials that fetched it.
    assert.equal(older.url, "https://example.test/older.pdf")
    assert.equal(JSON.stringify(result).includes("deadbeef"), false)
  } finally {
    harness.restore()
  }
})

test("downloads can be filtered by state, and an unknown state is rejected", async () => {
  const harness = createDispatcherHarness({
    downloads: [
      { id: 1, filename: "a", url: "https://example.test/a", state: "complete", startTime: "2026-10-14T10:00:00Z" },
      { id: 2, filename: "b", url: "https://example.test/b", state: "in_progress", startTime: "2026-10-14T11:00:00Z" },
    ],
  })
  try {
    await harness.dispatcher.executeToolRequest(123, { browserSessionId: "page", tabId: 123 }, {
      id: "dl-filter", tool: "yunti_list_downloads", arguments: { state: "complete" },
    })
    const filtered = harness.posted.at(-1).result
    assert.equal(filtered.returned, 1)
    assert.equal(filtered.downloads[0].id, 1)

    await harness.dispatcher.executeToolRequest(123, { browserSessionId: "page", tabId: 123 }, {
      id: "dl-bad", tool: "yunti_list_downloads", arguments: { state: "nonsense" },
    })
    assert.match(harness.posted.at(-1).error, /YUNTI_PARAMETER_INVALID/)
  } finally {
    harness.restore()
  }
})

test("a page that fails the liveness probe is reported before the expression is sent", async () => {
  const harness = createDispatcherHarness({ livenessProbe: "timeout" })
  try {
    await harness.dispatcher.executeToolRequest(123, { browserSessionId: "page", tabId: 123 }, {
      id: "frozen", tool: "yunti_evaluate_script", arguments: { expression: "1+1" },
    })
    const failure = harness.posted.at(-1)
    assert.equal(failure.ok, false)
    assert.equal(failure.failure.code, "YUNTI_CDP_TIMEOUT")
    assert.equal(failure.failure.resultUncertain, false)
    assert.equal(failure.failure.recoveryAction, "verify_page_state_then_retry")
    assert.equal(failure.failure.diagnostics.suspectedCause, "page_unresponsive")
    assert.equal(
      harness.cdpCommands.filter((command) => command.method === "Runtime.evaluate").length,
      1,
      "the requested expression must not be sent after a failed liveness probe"
    )
  } finally {
    harness.restore()
  }
})

test("a timeout after a successful liveness probe names the likely cause", async () => {
  const harness = createDispatcherHarness({ evaluateTimeout: true })
  try {
    const session = { browserSessionId: "page", tabId: 123 }
    await harness.dispatcher.executeToolRequest(123, session, {
      id: "pending", tool: "yunti_evaluate_script", arguments: { expression: "new Promise(() => {})", awaitPromise: true },
    })
    const pending = harness.posted.at(-1)
    assert.equal(pending.failure.code, "YUNTI_CDP_TIMEOUT")
    assert.equal(pending.failure.resultUncertain, true)
    assert.equal(pending.failure.recoveryAction, "fix_script_and_verify_state_before_retry")
    assert.equal(pending.failure.diagnostics.suspectedCause, "await_promise_pending")
    assert.match(pending.error, /may never settle/)

    await harness.dispatcher.executeToolRequest(123, session, {
      id: "blocking", tool: "yunti_evaluate_script", arguments: { expression: "while (true) {}" },
    })
    const blocking = harness.posted.at(-1)
    assert.equal(blocking.failure.diagnostics.suspectedCause, "evaluate_no_response")
  } finally {
    harness.restore()
  }
})

test("a rejected result POST is reported as RESULT_DELIVERY_FAILED instead of being swallowed", async () => {
  const harness = createDispatcherHarness({ downloads: [], failFirstResultPost: true })
  try {
    await harness.dispatcher.executeToolRequest(123, { browserSessionId: "page", tabId: 123 }, {
      id: "delivery",
      tool: "yunti_list_downloads",
      arguments: {},
    })

    assert.equal(harness.posted.length, 1)
    const failure = harness.posted[0]
    assert.equal(failure.requestId, "delivery")
    assert.equal(failure.ok, false)
    assert.match(failure.error, /RESULT_DELIVERY_FAILED/)
    assert.equal(failure.failure.code, "RESULT_DELIVERY_FAILED")
    assert.equal(failure.failure.resultUncertain, true)
    assert.equal(failure.failure.action, "yunti_list_downloads")
  } finally {
    harness.restore()
  }
})

// Navigation is issued and acknowledged before the new document exists. Naming
// a stage must therefore wait for a real document change, and must not be
// satisfied by the outgoing page's readyState.
function navigationStates(entries) {
  return entries.map((value) => ({ result: { value } }))
}

test("navigate_page without a stage keeps its immediate, non-blocking result", async () => {
  const harness = createDispatcherHarness({
    tabsById: { 123: { id: 123, url: "https://example.test/", status: "loading" } },
    cdpResponses: navigationStates([{ readyState: "complete", url: "https://example.test/", timeOrigin: 1 }]),
  })
  try {
    await harness.dispatcher.executeToolRequest(123, { browserSessionId: "page", tabId: 123 }, {
      id: "nav-plain", tool: "yunti_navigate_page", arguments: { action: "url", url: "https://example.test/next" },
    })
    const result = harness.posted.at(-1).result
    assert.equal(result.navigated, true)
    assert.equal(result.navigationStage, undefined)
    assert.equal(harness.cdpCommands.length, 0, "an unrequested stage must not attach or poll")
    assert.deepEqual(harness.updatedTabs, [{ tabId: 123, props: { url: "https://example.test/next" } }])
  } finally {
    harness.restore()
  }
})

test("navigate_page reports the lifecycle stage it actually reached", async () => {
  const harness = createDispatcherHarness({
    tabsById: { 123: { id: 123, url: "https://example.test/", status: "loading" } },
    cdpResponses: navigationStates([
      // before: the document that is on its way out
      { readyState: "complete", url: "https://example.test/", timeOrigin: 1000 },
      // first poll: still the outgoing document, already "complete"
      { readyState: "complete", url: "https://example.test/", timeOrigin: 1000 },
      // the new document commits
      { readyState: "interactive", url: "https://example.test/next", timeOrigin: 2000 },
      // and finishes loading
      { readyState: "complete", url: "https://example.test/next", timeOrigin: 2000 },
    ]),
  })
  try {
    await harness.dispatcher.executeToolRequest(123, { browserSessionId: "page", tabId: 123 }, {
      id: "nav-stage", tool: "yunti_navigate_page",
      arguments: { action: "url", url: "https://example.test/next", waitForStage: "load", waitForTimeoutMs: 5000 },
    })
    const result = harness.posted.at(-1).result
    assert.equal(result.navigated, true)
    assert.equal(result.ok, true)
    assert.equal(result.actionStatus, "navigation_complete")
    assert.equal(result.navigationStage.requested, "load")
    assert.equal(result.navigationStage.reached, true)
    assert.equal(result.navigationStage.readyState, "complete")
    assert.equal(result.navigationStage.url, "https://example.test/next")
    assert.ok(result.navigationStage.waitedMs >= 0)
  } finally {
    harness.restore()
  }
})

test("navigate_page reports an unreached stage instead of claiming the navigation worked", async () => {
  const harness = createDispatcherHarness({
    tabsById: { 123: { id: 123, url: "https://example.test/", status: "loading" } },
    // Only the outgoing document is ever observable, so the wait must expire.
    cdpResponses: navigationStates([
      { readyState: "complete", url: "https://example.test/", timeOrigin: 1000 },
      { readyState: "complete", url: "https://example.test/", timeOrigin: 1000 },
    ]),
  })
  try {
    await harness.dispatcher.executeToolRequest(123, { browserSessionId: "page", tabId: 123 }, {
      id: "nav-timeout", tool: "yunti_navigate_page",
      arguments: { action: "url", url: "https://example.test/next", waitForStage: "load", waitForTimeoutMs: 200 },
    })
    const result = harness.posted.at(-1).result
    assert.equal(result.navigated, true, "the request was still issued")
    assert.equal(result.ok, false)
    assert.equal(result.code, "NAVIGATION_STAGE_TIMEOUT")
    assert.equal(result.recoverable, true)
    assert.equal(result.navigationStage.reached, false)
    assert.match(result.nextStepHint, /Observe the current page/)
  } finally {
    harness.restore()
  }
})

test("a reload is not satisfied by the outgoing page's readyState", async () => {
  const harness = createDispatcherHarness({
    tabsById: { 123: { id: 123, url: "https://example.test/", status: "complete" } },
    cdpResponses: navigationStates([
      { readyState: "complete", url: "https://example.test/", timeOrigin: 1000 },
      { readyState: "complete", url: "https://example.test/", timeOrigin: 1000 },
      { readyState: "loading", url: "https://example.test/", timeOrigin: 2000 },
      { readyState: "complete", url: "https://example.test/", timeOrigin: 2000 },
    ]),
  })
  try {
    await harness.dispatcher.executeToolRequest(123, { browserSessionId: "page", tabId: 123 }, {
      id: "nav-reload", tool: "yunti_navigate_page",
      arguments: { action: "reload", waitForStage: "domContentLoaded", waitForTimeoutMs: 5000 },
    })
    const result = harness.posted.at(-1).result
    assert.equal(result.ok, true)
    assert.equal(result.navigationStage.reached, true)
    assert.equal(result.navigationStage.readyState, "complete")
    // The reload keeps the same URL and the same "complete" readyState, so only
    // the document identity proves the wait settled on the new document rather
    // than accepting the outgoing one on the first poll.
    assert.equal(result.navigationStage.documentTimeOrigin, 2000)
    assert.deepEqual(harness.updatedTabs, [{ tabId: 123, props: { reload: true } }])
  } finally {
    harness.restore()
  }
})

test("evaluate reports serialized completeness without returning broken JSON", async () => {
  for (const value of [{ rows: "a".repeat(150) }, Array(20).fill({ name: "data" }), "a".repeat(150)]) {
    const harness = createDispatcherHarness({ cdpResponses: [{ result: { type: typeof value, value } }] })
    try {
      await harness.dispatcher.executeToolRequest(123, { browserSessionId: "page", tabId: 123 }, {
        id: "large", tool: "yunti_evaluate_script", arguments: { expression: "fixture", maxLength: 100 },
      })
      const result = harness.posted.at(-1).result
      assert.equal(result.truncated, true)
      assert.equal(result.dataCompleteness, "truncated")
      assert.ok(result.totalChars > 100)
      // The full serialization travels with the result so the bridge can hold
      // it for chunked reads; the bridge strips it and returns a cursor instead.
      assert.equal(typeof result.oversizedText, "string")
      assert.equal(result.oversizedText.length, result.totalChars)
      if (typeof value === "string") assert.equal(result.value.length, 100)
      else assert.equal(result.value, null)
      assert.ok(result.returnedChars <= 100)
    } finally {
      harness.restore()
    }
  }
})

test("evaluate respects zero and exact output limits", async () => {
  for (const maxLength of [0, 4, 5]) {
    const harness = createDispatcherHarness({ cdpResponses: [{ result: { type: "string", value: "hello" } }] })
    try {
      await harness.dispatcher.executeToolRequest(123, { browserSessionId: "page", tabId: 123 }, {
        id: "bounded", tool: "yunti_evaluate_script", arguments: { expression: "fixture", maxLength },
      })
      const result = harness.posted.at(-1).result
      assert.equal(result.value.length, maxLength)
      assert.equal(result.truncated, maxLength < 5)
      // Only a truncated read needs a handoff; a complete one must not carry
      // a copy of itself across the bridge.
      if (!result.truncated) assert.equal(result.oversizedText, undefined)
    } finally {
      harness.restore()
    }
  }
})

test("script failures retain the actual exception and source position", async () => {
  const harness = createDispatcherHarness({ cdpResponses: [{ exceptionDetails: {
    text: "Uncaught", lineNumber: 3, columnNumber: 7,
    exception: { className: "ReferenceError", description: "ReferenceError: missing is not defined" },
  } }] })
  try {
    await harness.dispatcher.executeToolRequest(123, { browserSessionId: "page", tabId: 123 }, {
      id: "script-error", tool: "yunti_evaluate_script", arguments: { expression: "missing" },
    })
    const result = harness.posted.at(-1)
    assert.match(result.error, /missing is not defined/)
    assert.equal(result.failure.code, "SCRIPT_EXECUTION_FAILED")
    assert.equal(result.failure.diagnostics.exceptionType, "ReferenceError")
    assert.equal(result.failure.diagnostics.lineNumber, 3)
  } finally {
    harness.restore()
  }
})

test("an abandoned operation does not publish a second late result", async () => {
  let finish
  const response = new Promise(resolve => { finish = resolve })
  const harness = createDispatcherHarness({ cdpResponses: [response] })
  try {
    const controller = new AbortController()
    const execution = harness.dispatcher.executeToolRequest(123, { browserSessionId: "page", tabId: 123 }, {
      id: "late", tool: "yunti_evaluate_script", arguments: { expression: "fixture" }, signal: controller.signal,
    })
    await new Promise(resolve => setImmediate(resolve))
    controller.abort()
    finish({ result: { type: "number", value: 1 } })
    await execution
    assert.equal(harness.posted.length, 0)
  } finally { harness.restore() }
})

test("a mismatched observationId is rejected before a uid action", async () => {
  const harness = createDispatcherHarness()
  try {
    const session = { browserSessionId: "page", tabId: 123 }
    await harness.dispatcher.executeToolRequest(123, session, { id: "observe", tool: "yunti_observe_page", arguments: {} })
    await harness.dispatcher.executeToolRequest(123, session, { id: "wrong", tool: "yunti_click", arguments: { uid: "yunti-1", observationId: "another-agent-observation" } })
    assert.equal(harness.posted.at(-1).ok, false)
    assert.equal(harness.posted.at(-1).failure.code, "YUNTI_OBSERVATION_STALE")
    assert.equal(harness.sentMessages.length, 1)
  } finally { harness.restore() }
})

test("unicode output limits do not split a surrogate pair", async () => {
  const harness = createDispatcherHarness({ cdpResponses: [{ result: { type: "string", value: "🙂".repeat(100) } }] })
  try {
    await harness.dispatcher.executeToolRequest(123, { browserSessionId: "page", tabId: 123 }, { id: "unicode", tool: "yunti_evaluate_script", arguments: { expression: "fixture", maxLength: 99 } })
    const result = harness.posted.at(-1).result
    assert.equal(result.truncated, true)
    assert.equal(result.returnedChars, 98)
    assert.equal(result.totalChars, 200)
    assert.equal(result.value, "🙂".repeat(49))
  } finally { harness.restore() }
})

test("a non-awaited promise is marked pending and exception credentials are redacted", async () => {
  const harness = createDispatcherHarness({ cdpResponses: [
    { result: { type: "object", subtype: "promise" } },
    { exceptionDetails: { text: "Uncaught", exception: { className: "Error", description: "Error: token=fixture-secret password: placeholder-value" } } },
  ] })
  try {
    const session = { browserSessionId: "page", tabId: 123 }
    await harness.dispatcher.executeToolRequest(123, session, { id: "promise", tool: "yunti_evaluate_script", arguments: { expression: "fixture" } })
    assert.equal(harness.posted.at(-1).result.promisePending, true)
    assert.equal(harness.posted.at(-1).result.dataCompleteness, "pending")
    await harness.dispatcher.executeToolRequest(123, session, { id: "exception", tool: "yunti_evaluate_script", arguments: { expression: "fixture" } })
    assert.doesNotMatch(harness.posted.at(-1).error, /fixture-secret|placeholder-value/)
    assert.equal(harness.posted.at(-1).failure.resultUncertain, true)
  } finally { harness.restore() }
})

function createDispatcherHarness(options = {}) {
const posted = []
let resultPosts = 0
const sentMessages = []
const cdpCommands = []
const cdpDispatches = []
const updatedTabs = []
const ensureRegistrationCalls = []
const cdpResponses = options.cdpResponses ? [...options.cdpResponses] : null
  const defaultContentToolResponses = {
    __yunti_resolve_uid: () => ({ ok: true, x: 60, y: 40, tag: "input", type: "file" }),
    yunti_click: (message) => ({
      clicked: true,
      x: Number.isFinite(Number(message.arguments?.x)) ? Number(message.arguments.x) : undefined,
      y: Number.isFinite(Number(message.arguments?.y)) ? Number(message.arguments.y) : undefined,
    }),
    yunti_hover: (message) => ({
      hovered: true,
      ...(Number.isFinite(Number(message.arguments?.x)) ? { x: Math.round(Number(message.arguments.x)) } : {}),
      ...(Number.isFinite(Number(message.arguments?.y)) ? { y: Math.round(Number(message.arguments.y)) } : {}),
    }),
    yunti_fill: (message) => ({
      filled: true,
      valueLength: String(message.arguments?.value ?? "").length,
      valueApplied: true,
      method: "dom",
    }),
    yunti_select: (message) => ({
      selected: true,
      value: String(message.arguments?.value ?? message.arguments?.text ?? ""),
      text: String(message.arguments?.text ?? message.arguments?.value ?? ""),
      selectedIndex: 1,
    }),
    yunti_type_text: (message) => ({
      typed: true,
      textLength: String(message.arguments?.text ?? "").length,
      mode: message.arguments?.clear ? "replace" : "append",
      method: "dom",
    }),
    yunti_press_key: (message) => ({
      pressed: true,
      key: String(message.arguments?.key || ""),
      valueChanged: false,
    }),
    // The wait is served inside the page, so a default miss keeps the existing
    // timeout tests meaningful unless a test overrides the response.
    yunti_wait_for: () => null,
  }
  const contentToolResponses = { ...defaultContentToolResponses, ...(options.contentToolResponses || {}) }
  const originalChrome = globalThis.chrome
  const observations = options.observations || [
    {
      observationId: "obs-1",
      browserSessionId: "tab-1",
      uidMapVersion: "observe-v1",
      elements: [
        {
          uid: "yunti-1",
          role: "button",
          name: "Submit",
          rect: { x: 10, y: 20, width: 100, height: 40 },
        },
      ],
      textTree: "[yunti-1]<button>Submit</button>",
    },
  ]
  let observeIndex = 0
  const tabUpdatedListeners = new Set()

  globalThis.chrome = {
    // Downloads live on the profile, not on a tab.
    downloads: {
      search: async (query) => (options.downloads || []).filter((item) => {
        if (query.state && item.state !== query.state) return false
        if (query.id !== undefined && item.id !== query.id) return false
        return true
      }),
    },
    tabs: {
      create: async () => options.createdTab || {
        id: 999,
        windowId: 1,
        url: "https://example.test/created",
        title: "Created",
        status: "complete",
      },
      get: async (tabId) => options.tabsById?.[tabId] || null,
      update: async (tabId, props) => {
        updatedTabs.push({ tabId, props })
        return options.tabsById?.[tabId] || { id: tabId }
      },
      reload: async (tabId) => {
        updatedTabs.push({ tabId, props: { reload: true } })
      },
      query: async () => options.activeTab ? [options.activeTab] : [],
      sendMessage: async (tabId, message) => {
        sentMessages.push({ tabId, message })
        if (message.tool === "yunti_observe_page") {
          const observation = observations[Math.min(observeIndex, observations.length - 1)]
          observeIndex += 1
          return observation
        }
        if (Object.prototype.hasOwnProperty.call(contentToolResponses, message.tool)) {
          const response = contentToolResponses[message.tool]
          return typeof response === "function" ? response(message) : response
        }
        throw new Error(`unexpected content message: ${message.tool}`)
      },
      onUpdated: {
        addListener: (listener) => tabUpdatedListeners.add(listener),
        removeListener: (listener) => tabUpdatedListeners.delete(listener),
      },
    },
  }

  const sessionsByTab = new Map()
  const dispatcher = createToolDispatcher({
    sessionsByTab,
    postBridge: async (_path, body) => {
      if (_path === "/extension/result" && options.failFirstResultPost) {
        resultPosts += 1
        if (resultPosts === 1) throw new Error("bridge HTTP 413")
      }
      posted.push(body)
    },
    ensureTabRegistered: async (tabId) => {
      ensureRegistrationCalls.push(tabId)
      return {
        ok: true,
        registered: sessionsByTab.has(tabId),
        session: sessionsByTab.get(tabId) || null,
      }
    },
    cdp: {
      chromeDebuggerSendCommand: async (_target, method, params) => {
        cdpCommands.push({ method, params })
        if (method === "DOM.resolveNode") return { object: { objectId: "fixture-node" } }
        if (method === "Runtime.callFunctionOn") return { result: { value: { ok: true } } }
        if (method === "Runtime.releaseObject") return {}
        if (method === "Runtime.evaluate" && params?.expression === "void 0" && params?.returnByValue === true) {
          if (options.livenessProbe === "timeout") {
            const error = new Error("YUNTI_CDP_TIMEOUT Runtime.evaluate did not answer within 250ms on tab 123")
            error.code = "YUNTI_CDP_TIMEOUT"
            throw error
          }
          return { result: { type: "undefined" } }
        }
        if (method === "Runtime.evaluate" && options.evaluateTimeout) {
          const error = new Error("YUNTI_CDP_TIMEOUT Runtime.evaluate did not answer within 10000ms on tab 123")
          error.code = "YUNTI_CDP_TIMEOUT"
          throw error
        }
        if (cdpResponses) {
          return cdpResponses.shift() || {}
        }
        return {}
      },
      delayCdp: async () => {},
      detachCdpTab: async () => ({}),
      ensureCdpAttached: async () => ({ timingsMs: { attach: 0, domains: { Page: 0 } } }),
      getBrowserTarget: async () => ({}),
      listBrowserTargets: async () => ({}),
      sendCdpCommand: async (tabId, session, args) => {
        cdpDispatches.push({ tabId, session, args })
        return { browserSessionId: session.browserSessionId, tabId, method: args.method }
      },
      startPerformanceTrace: async () => ({}),
      stopPerformanceTrace: async () => ({}),
    },
  })

  return {
    cdpCommands,
    cdpDispatches,
    dispatcher,
    emitTabUpdated: (tabId, changeInfo, tab) => {
      for (const listener of [...tabUpdatedListeners]) listener(tabId, changeInfo, tab)
    },
    ensureRegistrationCalls,
    posted,
    sessionsByTab,
    restore: () => {
      tabUpdatedListeners.clear()
      globalThis.chrome = originalChrome
    },
    sentMessages,
    updatedTabs,
  }
}

test("AX snapshot uids resolve their live backend node before clicking", async () => {
  const harness = createDispatcherHarness({ cdpResponses: [
    { nodes: [{ nodeId: "1", backendDOMNodeId: 7, role: { value: "button" }, name: { value: "Submit" } }] },
    {},
    { model: { content: [10, 20, 110, 20, 110, 60, 10, 60] } },
    {}, {}, { model: { content: [10, 20, 110, 20, 110, 60, 10, 60] } },
  ] })
  try {
    const session = { browserSessionId: "tab-ax", tabId: 123, kind: "page" }
    await harness.dispatcher.executeToolRequest(123, session, { id: "snapshot", tool: "yunti_take_snapshot", arguments: {} })
    const uid = harness.posted.at(-1).result.elements[0].uid
    await harness.dispatcher.executeToolRequest(123, session, { id: "click", tool: "yunti_click", arguments: { uid } })
    assert.equal(harness.posted.at(-1).result.clicked, true)
    assert.deepEqual(harness.cdpCommands.at(-1), { method: "DOM.getBoxModel", params: { backendNodeId: 7 } })
    assert.equal(harness.sentMessages.at(-1).message.arguments.x, 60)
    assert.equal(harness.sentMessages.at(-1).message.arguments.y, 40)
  } finally {
    harness.restore()
  }
})

test("expired requests fail before resolving or acting on a page", async () => {
  const harness = createDispatcherHarness()
  try {
    await harness.dispatcher.executeToolRequest(123, { browserSessionId: "page", tabId: 123 }, {
      id: "expired", tool: "yunti_click", arguments: { selector: "#submit" }, deadlineAt: Date.now() - 1,
    })
    assert.equal(harness.posted.at(-1).ok, false)
    assert.match(harness.posted.at(-1).error, /timed out/i)
    assert.equal(harness.sentMessages.length, 0)
  } finally {
    harness.restore()
  }
})

test("controller transport resolves a concrete page before dispatching page tools", async () => {
  const harness = createDispatcherHarness({
    observations: [{
      observationId: "obs-controller",
      browserSessionId: null,
      uidMapVersion: "observe-v1",
      elements: [],
      textTree: "Controller recovered page",
    }],
  })
  try {
    const pageSession = {
      browserSessionId: "yunti-page-321-controller",
      kind: "page",
      tabId: 321,
      userId: "local",
    }
    harness.sessionsByTab.set(321, pageSession)
    await harness.dispatcher.executeToolRequest(null, {
      browserSessionId: "yunti-browser-controller",
      kind: "browser_controller",
      tabId: null,
      userId: "local",
    }, {
      id: "request-controller",
      tool: "yunti_observe_page",
      arguments: {},
      route: { tabId: 321, viaController: true },
    })

    assert.equal(harness.sentMessages.at(-1).tabId, 321)
    assert.equal(harness.posted.at(-1).browserSessionId, "yunti-browser-controller")
    assert.equal(harness.posted.at(-1).ok, true)
    assert.equal(harness.posted.at(-1).result.browserSessionId, "yunti-page-321-controller")
    assert.deepEqual(harness.ensureRegistrationCalls, [])
  } finally {
    harness.restore()
  }
})

test("controller transport revalidates registration after the tab URL changes", async () => {
  const harness = createDispatcherHarness({
    tabsById: { 322: { id: 322, url: "https://example.test/new" } },
  })
  try {
    harness.sessionsByTab.set(322, {
      browserSessionId: "yunti-page-322-controller",
      kind: "page",
      tabId: 322,
      userId: "local",
      url: "https://example.test/old",
    })
    await harness.dispatcher.executeToolRequest(null, {
      browserSessionId: "yunti-browser-controller",
      kind: "browser_controller",
      tabId: null,
      userId: "local",
    }, {
      id: "request-controller-navigation",
      tool: "yunti_observe_page",
      arguments: {},
      route: { tabId: 322, viaController: true },
    })

    assert.deepEqual(harness.ensureRegistrationCalls, [322])
    assert.equal(harness.posted.at(-1).ok, true)
  } finally {
    harness.restore()
  }
})

test("controller transport forwards the logical page tab to CDP without a duplicate tab argument", async () => {
  const harness = createDispatcherHarness()
  try {
    await harness.dispatcher.executeToolRequest(null, {
      browserSessionId: "yunti-browser-controller",
      kind: "browser_controller",
      tabId: null,
      userId: "local",
    }, {
      id: "request-cdp-controller",
      tool: "yunti_cdp_send_command",
      arguments: { method: "Runtime.evaluate", params: { expression: "document.title" } },
      route: {
        browserSessionId: "yunti-page-654-controller",
        tabId: 654,
        viaController: true,
      },
    })

    assert.equal(harness.cdpDispatches.length, 1)
    assert.equal(harness.cdpDispatches[0].tabId, 654)
    assert.equal(harness.cdpDispatches[0].session.browserSessionId, "yunti-page-654-controller")
    assert.equal(harness.posted.at(-1).browserSessionId, "yunti-browser-controller")
    assert.equal(harness.posted.at(-1).result.browserSessionId, "yunti-page-654-controller")
  } finally {
    harness.restore()
  }
})

test("new page waits for real page registration before reporting ready", async () => {
  const createdTab = {
    id: 999,
    windowId: 1,
    url: "https://example.test/created",
    title: "Created",
    status: "complete",
  }
  const harness = createDispatcherHarness({
    createdTab,
    tabsById: { 999: createdTab },
  })
  try {
    await harness.dispatcher.executeToolRequest(null, {
      browserSessionId: "yunti-browser-controller",
      kind: "browser_controller",
      tabId: null,
      userId: "local",
    }, {
      id: "request-new-page",
      tool: "yunti_new_page",
      arguments: { url: createdTab.url, active: false },
      route: { viaController: true },
    })

    assert.deepEqual(harness.ensureRegistrationCalls, [999])
    assert.equal(harness.posted.at(-1).ok, true)
    assert.equal(harness.posted.at(-1).result.created, true)
    assert.equal(harness.posted.at(-1).result.ready, true)
    assert.equal(harness.posted.at(-1).result.browserSessionId, harness.sessionsByTab.get(999).browserSessionId)
  } finally {
    harness.restore()
  }
})

test("observe uid map feeds existing uid-based click path", async () => {
  const harness = createDispatcherHarness()
  const session = { browserSessionId: "tab-1", userId: "local", url: "https://example.test/" }

  try {
    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-observe",
      tool: "yunti_observe_page",
      arguments: { redaction: "balanced" },
    })
    assert.equal(harness.posted.at(-1).ok, true)
    assert.equal(harness.posted.at(-1).result.elements[0].uid, "yunti-1")

    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-click",
      tool: "yunti_click",
      arguments: { uid: "yunti-1" },
    })

    const clickResult = harness.posted.at(-1)
    assert.equal(clickResult.ok, true)
    assert.deepEqual(clickResult.result, {
      clicked: true,
      uid: "yunti-1",
      x: 60,
      y: 40,
      browserSessionId: "tab-1",
      action: "click",
      target: { uid: "yunti-1", x: 60, y: 40 },
      ok: true,
      recoverable: false,
      nextStepHint: "Click dispatched without attaching Chrome debugger. Observe again or read page state to verify the intended change.",
    })
    assert.deepEqual(
      harness.sentMessages.map((item) => item.message.tool),
      ["yunti_observe_page", "yunti_click"]
    )
    assert.deepEqual(harness.sentMessages.at(-1).message.arguments, { uid: "yunti-1", uidSource: "observe", x: 60, y: 40 })
    assert.deepEqual(harness.cdpCommands, [])
    assert.equal(
      harness.sentMessages.filter((item) => item.message.tool === "yunti_observe_page").length,
      1
    )
  } finally {
    harness.restore()
  }
})

test("find results feed the latest uid map for follow-up actions", async () => {
  const harness = createDispatcherHarness({
    contentToolResponses: {
      yunti_find_elements: {
        observationId: "find-1",
        browserSessionId: "tab-1",
        uidMapVersion: "observe-v1",
        matchCount: 1,
        matches: [
          {
            uid: "yunti-9",
            role: "button",
            tag: "button",
            name: "Save form",
            rect: { x: 50, y: 90, width: 120, height: 32 },
          },
        ],
        hints: ["Use the returned fresh uid for click/fill/select, then verify with yunti_observe_page or evaluate."],
      },
      yunti_click: (message) => ({
        clicked: true,
        x: Number(message.arguments?.x),
        y: Number(message.arguments?.y),
      }),
    },
  })
  const session = { browserSessionId: "tab-1", userId: "local", url: "https://example.test/" }

  try {
    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-find",
      tool: "yunti_find_elements",
      arguments: { query: "save", role: "button" },
    })
    assert.equal(harness.posted.at(-1).ok, true)
    assert.equal(harness.posted.at(-1).result.matches[0].uid, "yunti-9")

    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-click-found",
      tool: "yunti_click",
      arguments: { uid: "yunti-9" },
    })
    assert.equal(harness.posted.at(-1).ok, true)
    assert.equal(harness.posted.at(-1).result.uid, "yunti-9")
    assert.equal(harness.sentMessages.map((item) => item.message.tool).join(","), "yunti_find_elements,yunti_click")
  } finally {
    harness.restore()
  }
})

test("delta observe does not replace the last actionable uid map", async () => {
  const harness = createDispatcherHarness({
    observations: [
      {
        observationId: "obs-full-1",
        browserSessionId: "tab-1",
        uidMapVersion: "observe-v1",
        responseMode: "full",
        elements: [
          {
            uid: "yunti-1",
            role: "button",
            name: "Submit",
            rect: { x: 10, y: 20, width: 100, height: 40 },
          },
        ],
        textTree: "[yunti-1]<button>Submit</button>",
      },
      {
        observationId: "obs-delta-2",
        browserSessionId: "tab-1",
        uidMapVersion: "observe-v1",
        responseMode: "delta",
        delta: {
          firstObservation: false,
          changedElementCount: 1,
          changedScrollableContainerCount: 0,
          changedElements: { added: [], removed: [], updated: ["button|button|Submit||||10|20|100|40"] },
          changedScrollableContainers: { added: [], removed: [], updated: [] },
        },
        hints: ["Delta observation detected page changes. Run full yunti_observe_page before choosing a fresh uid for the next action."],
      },
    ],
  })
  const session = { browserSessionId: "tab-1", userId: "local", url: "https://example.test/" }

  try {
    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-observe-full",
      tool: "yunti_observe_page",
      arguments: { responseMode: "full" },
    })
    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-observe-delta",
      tool: "yunti_observe_page",
      arguments: { responseMode: "delta" },
    })
    assert.equal(harness.posted.at(-1).result.responseMode, "delta")

    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-click-after-delta",
      tool: "yunti_click",
      arguments: { uid: "yunti-1" },
    })
    assert.equal(harness.posted.at(-1).ok, true)
    assert.equal(harness.posted.at(-1).result.uid, "yunti-1")
    assert.deepEqual(harness.sentMessages.map((item) => item.message.tool), [
      "yunti_observe_page",
      "yunti_observe_page",
      "yunti_click",
    ])
  } finally {
    harness.restore()
  }
})

test("coordinate click preserves compatibility fields with structured result", async () => {
  const harness = createDispatcherHarness()
  const session = { browserSessionId: "tab-1", userId: "local", url: "https://example.test/" }

  try {
    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-click-coordinate",
      tool: "yunti_click",
      arguments: { x: 12.4, y: 34.6 },
    })

    assert.deepEqual(harness.posted.at(-1).result, {
      clicked: true,
      x: 12,
      y: 35,
      browserSessionId: "tab-1",
      method: "coordinate",
      action: "click",
      target: { method: "coordinate", x: 12, y: 35 },
      ok: true,
      recoverable: false,
      nextStepHint: "Coordinate click dispatched without attaching Chrome debugger. Observe again, read page state, or use a fresh uid when possible to verify the intended change.",
    })
    assert.deepEqual(harness.sentMessages.map((item) => item.message.tool), ["yunti_click"])
    assert.deepEqual(harness.cdpCommands, [])
  } finally {
    harness.restore()
  }
})

test("selector click preserves content result with structured result", async () => {
  const element = {
    tag: "button",
    text: "Open menu",
    selector: "#menu",
  }
  const harness = createDispatcherHarness({
    contentToolResponses: {
      yunti_click: {
        clicked: true,
        element,
      },
    },
  })
  const session = { browserSessionId: "tab-1", userId: "local", url: "https://example.test/" }

  try {
    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-click-selector",
      tool: "yunti_click",
      arguments: { selector: "#menu" },
    })

    assert.deepEqual(harness.posted.at(-1).result, {
      clicked: true,
      element,
      selector: "#menu",
      browserSessionId: "tab-1",
      method: "selector",
      action: "click",
      target: { selector: "#menu", method: "selector" },
      ok: true,
      recoverable: false,
      nextStepHint: "Selector click dispatched. Observe again, read page state, or use a fresh uid when possible to verify the intended change.",
    })
    assert.deepEqual(harness.sentMessages.at(-1), {
      tabId: 123,
      message: {
        type: "yunti_execute_tool",
        tool: "yunti_click",
        arguments: { selector: "#menu" },
      },
    })
  } finally {
    harness.restore()
  }
})

test("selector click returns structured actionability recovery when target is not ready", async () => {
  const harness = createDispatcherHarness({
    contentToolResponses: {
      yunti_click: {
        clicked: false,
        selector: "#menu",
        code: "TARGET_DISABLED",
        error: "Target element is disabled: #menu",
        actionability: {
          waitedMs: 300,
          retryable: true,
        },
      },
    },
  })
  const session = { browserSessionId: "tab-1", userId: "local", url: "https://example.test/" }

  try {
    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-click-selector-disabled",
      tool: "yunti_click",
      arguments: { selector: "#menu", timeoutMs: 300 },
    })

    assert.deepEqual(harness.posted.at(-1).result, {
      clicked: false,
      selector: "#menu",
      code: "TARGET_DISABLED",
      error: "Target element is disabled: #menu",
      actionability: {
        waitedMs: 300,
        retryable: true,
      },
      browserSessionId: "tab-1",
      action: "click",
      target: { selector: "#menu", method: "selector" },
      ok: false,
      recoverable: true,
      recoveryHint: {
        reason: "selector-click-failed",
        recommendedTools: ["yunti_observe_page", "yunti_wait_for", "yunti_click"],
        nextAction: "observe-or-wait-before-retrying-click",
        decision: "inspect-readiness-before-selector-click-retry",
        selector: "#menu",
        message: "The selector click could not be completed yet. Wait for the target to appear, become enabled, or stop being covered before retrying the same click.",
      },
      nextStepHint: "Selector click failed. Wait for the target to become ready, or observe again before retrying.",
    })
  } finally {
    harness.restore()
  }
})

test("coordinate hover preserves compatibility fields with structured result", async () => {
  const harness = createDispatcherHarness()
  const session = { browserSessionId: "tab-1", userId: "local", url: "https://example.test/" }

  try {
    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-hover-coordinate",
      tool: "yunti_hover",
      arguments: { x: 44.4, y: 88.8 },
    })

    assert.deepEqual(harness.posted.at(-1).result, {
      hovered: true,
      x: 44,
      y: 89,
      browserSessionId: "tab-1",
      method: "coordinate",
      action: "hover",
      target: { method: "coordinate", x: 44, y: 89 },
      ok: true,
      recoverable: false,
      nextStepHint: "Coordinate hover dispatched without attaching Chrome debugger. Observe again, read page state, or use a fresh uid when possible to verify menus, tooltips, or hover-only controls.",
    })
    assert.deepEqual(harness.sentMessages.map((item) => item.message.tool), ["yunti_hover"])
    assert.deepEqual(harness.cdpCommands, [])
  } finally {
    harness.restore()
  }
})

test("selector hover preserves compatibility fields with structured result", async () => {
  const harness = createDispatcherHarness({
    cdpResponses: [
      {
        result: {
          value: {
            ok: true,
            x: 101.2,
            y: 202.6,
          },
        },
      },
      {},
    ],
  })
  const session = { browserSessionId: "tab-1", userId: "local", url: "https://example.test/" }

  try {
    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-hover-selector",
      tool: "yunti_hover",
      arguments: { selector: "#menu" },
    })

    assert.deepEqual(harness.posted.at(-1).result, {
      hovered: true,
      selector: "#menu",
      browserSessionId: "tab-1",
      method: "selector",
      action: "hover",
      target: { selector: "#menu", method: "selector" },
      ok: true,
      recoverable: false,
      nextStepHint: "Selector hover dispatched without attaching Chrome debugger. Observe again, read page state, or use a fresh uid when possible to verify menus, tooltips, or hover-only controls.",
    })
    assert.deepEqual(harness.sentMessages.map((item) => item.message.tool), ["yunti_hover"])
    assert.deepEqual(harness.cdpCommands, [])
  } finally {
    harness.restore()
  }
})

test("selector fill actionability timeout suggests waiting before retry", async () => {
  const harness = createDispatcherHarness({
    contentToolResponses: {
      yunti_fill: {
        filled: false,
        selector: "#name",
        code: "TARGET_DISABLED",
        error: "Target element is disabled: #name",
        actionability: {
          waitedMs: 250,
          retryable: true,
        },
      },
    },
  })
  const session = { browserSessionId: "tab-1", userId: "local", url: "https://example.test/" }

  try {
    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-fill-selector-disabled",
      tool: "yunti_fill",
      arguments: { selector: "#name", value: "Yunti", timeoutMs: 250 },
    })

    const result = harness.posted.at(-1).result
    assert.equal(result.filled, false)
    assert.equal(result.code, "TARGET_DISABLED")
    assert.equal(result.recoveryHint.nextAction, "wait-for-actionability")
    assert.equal(result.recoveryHint.decision, "wait-before-selector-fill-retry")
    assert.match(result.recoveryHint.message, /not ready yet/)
  } finally {
    harness.restore()
  }
})

test("dispatcher preserves current action result shapes", async () => {
  const harness = createDispatcherHarness({
    observations: [
      {
        observationId: "obs-actions",
        browserSessionId: "tab-1",
        uidMapVersion: "observe-v1",
        elements: [
          {
            uid: "yunti-click",
            role: "button",
            name: "Submit",
            rect: { x: 10, y: 20, width: 100, height: 40 },
          },
          {
            uid: "yunti-input",
            role: "textbox",
            name: "Search",
            rect: { x: 30, y: 90, width: 160, height: 30 },
          },
        ],
      },
    ],
    contentToolResponses: {
      yunti_scroll: {
        scrolled: true,
        deltaX: 0,
        deltaY: 600,
        target: "document",
        before: { left: 0, top: 0 },
        after: { left: 0, top: 600 },
      },
    },
  })
  const session = { browserSessionId: "tab-1", userId: "local", url: "https://example.test/" }

  try {
    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-observe",
      tool: "yunti_observe_page",
      arguments: { redaction: "balanced" },
    })

    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-click",
      tool: "yunti_click",
      arguments: { uid: "yunti-click" },
    })
    assert.deepEqual(harness.posted.at(-1).result, {
      clicked: true,
      uid: "yunti-click",
      x: 60,
      y: 40,
      browserSessionId: "tab-1",
      action: "click",
      target: { uid: "yunti-click", x: 60, y: 40 },
      ok: true,
      recoverable: false,
      nextStepHint: "Click dispatched without attaching Chrome debugger. Observe again or read page state to verify the intended change.",
    })

    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-hover",
      tool: "yunti_hover",
      arguments: { uid: "yunti-click" },
    })
    assert.deepEqual(harness.posted.at(-1).result, {
      hovered: true,
      uid: "yunti-click",
      x: 60,
      y: 40,
      browserSessionId: "tab-1",
      action: "hover",
      target: { uid: "yunti-click", x: 60, y: 40 },
      ok: true,
      recoverable: false,
      nextStepHint: "Hover dispatched without attaching Chrome debugger. Observe again or read page state to verify menus, tooltips, or hover-only controls.",
    })

    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-fill",
      tool: "yunti_fill",
      arguments: { uid: "yunti-input", value: "hi" },
    })
    assert.deepEqual(harness.posted.at(-1).result, {
      filled: true,
      uid: "yunti-input",
      valueLength: 2,
      valueApplied: true,
      method: "dom",
      value: "hi",
      browserSessionId: "tab-1",
      action: "fill",
      target: { uid: "yunti-input", method: "dom" },
      ok: true,
      recoverable: false,
      nextStepHint: "Fill dispatched without attaching Chrome debugger. Observe again, read page state, or evaluate the field value to verify the intended change.",
    })

    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-scroll",
      tool: "yunti_scroll",
      arguments: { deltaY: 600 },
    })
    assert.deepEqual(harness.posted.at(-1).result, {
      scrolled: true,
      deltaX: 0,
      deltaY: 600,
      target: "document",
      before: { left: 0, top: 0 },
      after: { left: 0, top: 600 },
      browserSessionId: "tab-1",
      action: "scroll",
      moved: true,
      ok: true,
      recoverable: false,
      nextStepHint: "Scroll dispatched. Observe again or read page state to verify the intended viewport or container position.",
    })
  } finally {
    harness.restore()
  }
})

test("uid scroll uses observed scrollable container center and preserves result fields", async () => {
  const harness = createDispatcherHarness({
    observations: [
      {
        observationId: "obs-scroll",
        browserSessionId: "tab-1",
        uidMapVersion: "observe-v1",
        elements: [],
        scrollableContainers: [
          {
            uid: "scroll-1",
            tag: "div",
            name: "Results",
            rect: { x: 10, y: 90, width: 360, height: 280 },
            scrollTop: 120,
            scrollHeight: 920,
            clientHeight: 280,
            canScrollVertical: true,
          },
        ],
      },
    ],
    contentToolResponses: {
      yunti_scroll: (message) => {
        assert.equal(Math.round(message.arguments.x), 190)
        assert.equal(Math.round(message.arguments.y), 230)
        assert.equal(message.arguments.uid, "scroll-1")
        return {
          scrolled: true,
          deltaX: 0,
          deltaY: 240,
          target: "div#results",
          before: { left: 0, top: 120 },
          after: { left: 0, top: 360 },
        }
      },
    },
  })
  const session = { browserSessionId: "tab-1", userId: "local", url: "https://example.test/" }

  try {
    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-observe",
      tool: "yunti_observe_page",
      arguments: { redaction: "balanced" },
    })

    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-scroll-container",
      tool: "yunti_scroll",
      arguments: { uid: "scroll-1", deltaY: 240 },
    })

    assert.deepEqual(harness.posted.at(-1).result, {
      scrolled: true,
      deltaX: 0,
      deltaY: 240,
      target: "div#results",
      before: { left: 0, top: 120 },
      after: { left: 0, top: 360 },
      browserSessionId: "tab-1",
      action: "scroll",
      uid: "scroll-1",
      method: "uid",
      scrollTarget: { uid: "scroll-1", method: "uid" },
      moved: true,
      ok: true,
      recoverable: false,
      nextStepHint: "Uid-targeted scroll dispatched. Observe again or read page state to verify the intended container position.",
    })
  } finally {
    harness.restore()
  }
})

test("scroll no movement reports recoverable boundary diagnostic", async () => {
  const harness = createDispatcherHarness({
    contentToolResponses: {
      yunti_scroll: {
        scrolled: true,
        deltaX: 0,
        deltaY: 600,
        target: "document",
        before: { left: 0, top: 1200 },
        after: { left: 0, top: 1200 },
      },
    },
  })
  const session = { browserSessionId: "tab-1", userId: "local", url: "https://example.test/" }

  try {
    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-scroll-boundary",
      tool: "yunti_scroll",
      arguments: { deltaY: 600 },
    })

    assert.deepEqual(harness.posted.at(-1).result, {
      scrolled: true,
      deltaX: 0,
      deltaY: 600,
      target: "document",
      before: { left: 0, top: 1200 },
      after: { left: 0, top: 1200 },
      browserSessionId: "tab-1",
      action: "scroll",
      moved: false,
      code: "NO_SCROLL_MOVEMENT",
      edgeHint: "possible-bottom-edge",
      recoveryHint: {
        reason: "no-scroll-movement",
        recommendedTools: ["yunti_observe_page", "yunti_scroll"],
        nextAction: "observe-for-scrollable-container",
        edgeHint: "possible-bottom-edge",
        currentTarget: "document-or-coordinate-container",
        decision: "observe-for-scrollable-container",
        suggestedRetry: {
          deltaY: -600,
          note: "Observe first for a scrollable container uid; only use this opposite delta if document scrolling is still the intended target.",
        },
        message: "The scroll command dispatched, but the scroll position did not change. Refresh observation before retrying, inspect scroll boundaries, or target a different scrollable container uid.",
      },
      ok: false,
      recoverable: true,
      nextStepHint: "Scroll dispatched but before/after positions did not change (possible-bottom-edge). Observe again, inspect scroll boundaries, try the nearest scrollable container uid, or stop repeating the same scroll.",
    })
  } finally {
    harness.restore()
  }
})

test("scroll no movement infers horizontal and upward edge hints", async () => {
  const harness = createDispatcherHarness({
    contentToolResponses: {
      yunti_scroll: (message) => ({
        scrolled: true,
        deltaX: Number(message.arguments.deltaX || 0),
        deltaY: Number(message.arguments.deltaY || 0),
        target: "document",
        before: { left: 20, top: 80 },
        after: { left: 20, top: 80 },
      }),
    },
  })
  const session = { browserSessionId: "tab-1", userId: "local", url: "https://example.test/" }

  try {
    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-scroll-top-edge",
      tool: "yunti_scroll",
      arguments: { deltaY: -240 },
    })
    assert.equal(harness.posted.at(-1).result.edgeHint, "possible-top-edge")
    assert.equal(harness.posted.at(-1).result.recoveryHint.decision, "observe-for-scrollable-container")
    assert.deepEqual(harness.posted.at(-1).result.recoveryHint.suggestedRetry, {
      deltaY: 240,
      note: "Observe first for a scrollable container uid; only use this opposite delta if document scrolling is still the intended target.",
    })

    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-scroll-right-edge",
      tool: "yunti_scroll",
      arguments: { deltaX: 180, deltaY: 0 },
    })
    assert.equal(harness.posted.at(-1).result.edgeHint, "possible-right-edge")
    assert.equal(harness.posted.at(-1).result.recoveryHint.decision, "observe-for-horizontal-scrollable-container")
    assert.deepEqual(harness.posted.at(-1).result.recoveryHint.suggestedRetry, {
      deltaX: -180,
      note: "Observe first for a scrollable container uid; only use this opposite delta if document scrolling is still the intended target.",
    })

    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-scroll-left-edge",
      tool: "yunti_scroll",
      arguments: { deltaX: -180, deltaY: 0 },
    })
    assert.equal(harness.posted.at(-1).result.edgeHint, "possible-left-edge")
    assert.equal(harness.posted.at(-1).result.recoveryHint.decision, "observe-for-horizontal-scrollable-container")
    assert.deepEqual(harness.posted.at(-1).result.recoveryHint.suggestedRetry, {
      deltaX: 180,
      note: "Observe first for a scrollable container uid; only use this opposite delta if document scrolling is still the intended target.",
    })

    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-scroll-no-delta",
      tool: "yunti_scroll",
      arguments: { deltaX: 0, deltaY: 0 },
    })
    assert.equal(harness.posted.at(-1).result.edgeHint, "no-delta")
    assert.equal(harness.posted.at(-1).result.recoveryHint.decision, "provide-nonzero-delta")
    assert.equal(harness.posted.at(-1).result.recoveryHint.suggestedRetry, undefined)
  } finally {
    harness.restore()
  }
})

test("uid scroll no movement includes observed container recovery metadata", async () => {
  const harness = createDispatcherHarness({
    observations: [
      {
        observationId: "obs-scroll-recovery",
        browserSessionId: "tab-1",
        uidMapVersion: "observe-v1",
        elements: [],
        scrollableContainers: [
          {
            uid: "scroll-2",
            tag: "div",
            name: "Results",
            rect: { x: 20, y: 100, width: 320, height: 240 },
            canScrollVertical: true,
            canScrollHorizontal: false,
            pixelsAbove: 0,
            pixelsBelow: 480,
            pixelsLeft: 0,
            pixelsRight: 0,
          },
        ],
      },
    ],
    contentToolResponses: {
      yunti_scroll: {
        scrolled: true,
        deltaX: 0,
        deltaY: 300,
        target: "div#results",
        before: { left: 0, top: 0 },
        after: { left: 0, top: 0 },
      },
    },
  })
  const session = { browserSessionId: "tab-1", userId: "local", url: "https://example.test/" }

  try {
    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-observe",
      tool: "yunti_observe_page",
      arguments: { redaction: "balanced" },
    })

    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-scroll-container-no-move",
      tool: "yunti_scroll",
      arguments: { uid: "scroll-2", deltaY: 300 },
    })

    assert.deepEqual(harness.posted.at(-1).result.recoveryHint, {
      reason: "no-scroll-movement",
      recommendedTools: ["yunti_observe_page", "yunti_scroll"],
      nextAction: "try-opposite-direction-or-nearest-container",
      edgeHint: "possible-bottom-edge",
      uid: "scroll-2",
      currentTarget: "scrollable-container",
      decision: "retry-opposite-vertical-on-same-container-once",
      lastObservedContainer: {
        uid: "scroll-2",
        canScrollVertical: true,
        canScrollHorizontal: false,
        pixelsAbove: 0,
        pixelsBelow: 480,
        pixelsLeft: 0,
        pixelsRight: 0,
      },
      suggestedRetry: {
        uid: "scroll-2",
        deltaY: -300,
        note: "Try the opposite direction once on the same observed container, then observe again or switch to a nearer scrollable container if it still does not move.",
      },
      message: "The scroll command dispatched, but the scroll position did not change. Refresh observation before retrying, inspect scroll boundaries, or target a different scrollable container uid.",
    })
  } finally {
    harness.restore()
  }
})

test("scroll partial movement reports observe-before-continuing hint", async () => {
  const harness = createDispatcherHarness({
    contentToolResponses: {
      yunti_scroll: {
        scrolled: true,
        deltaX: 0,
        deltaY: 600,
        target: "document",
        before: { left: 0, top: 900 },
        after: { left: 0, top: 1200 },
      },
    },
  })
  const session = { browserSessionId: "tab-1", userId: "local", url: "https://example.test/" }

  try {
    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-scroll-partial",
      tool: "yunti_scroll",
      arguments: { deltaY: 600 },
    })

    assert.deepEqual(harness.posted.at(-1).result, {
      scrolled: true,
      deltaX: 0,
      deltaY: 600,
      target: "document",
      before: { left: 0, top: 900 },
      after: { left: 0, top: 1200 },
      browserSessionId: "tab-1",
      action: "scroll",
      moved: true,
      partialMovement: {
        reason: "partial-scroll-movement",
        axes: ["vertical"],
        requestedDeltaX: 0,
        requestedDeltaY: 600,
        actualDeltaX: 0,
        actualDeltaY: 300,
        edgeHint: "possible-bottom-edge",
        nextAction: "observe-again",
        decision: "observe-before-continuing-scroll",
        message: "The scroll position changed, but less than the requested delta. Observe again before repeating the same scroll to verify whether the target container hit an edge or a different container should be used.",
      },
      ok: true,
      recoverable: false,
      nextStepHint: "Scroll moved partially (possible-bottom-edge). Observe again and compare scroll positions before repeating the same scroll.",
    })
  } finally {
    harness.restore()
  }
})

test("coordinate scroll document fallback reports recovery hint while remaining successful", async () => {
  const harness = createDispatcherHarness({
    contentToolResponses: {
      yunti_scroll: {
        scrolled: true,
        deltaX: 0,
        deltaY: 240,
        target: "document",
        coordinateTarget: {
          x: 320,
          y: 180,
          found: false,
        },
        scrollContainerFound: false,
        coordinateScrollFallback: "document",
        before: { left: 0, top: 100 },
        after: { left: 0, top: 340 },
      },
    },
  })
  const session = { browserSessionId: "tab-1", userId: "local", url: "https://example.test/" }

  try {
    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-coordinate-scroll-fallback",
      tool: "yunti_scroll",
      arguments: { x: 320, y: 180, deltaY: 240 },
    })

    assert.deepEqual(harness.posted.at(-1).result, {
      scrolled: true,
      deltaX: 0,
      deltaY: 240,
      target: "document",
      coordinateTarget: {
        x: 320,
        y: 180,
        found: false,
      },
      scrollContainerFound: false,
      coordinateScrollFallback: "document",
      before: { left: 0, top: 100 },
      after: { left: 0, top: 340 },
      browserSessionId: "tab-1",
      action: "scroll",
      moved: true,
      coordinateFallbackHint: {
        reason: "coordinate-scroll-document-fallback",
        nextAction: "observe-for-scrollable-container",
        decision: "prefer-fresh-scrollable-container-uid",
        recommendedTools: ["yunti_observe_page", "yunti_scroll"],
        coordinateTarget: {
          x: 320,
          y: 180,
          found: false,
        },
        message: "The coordinate scroll did not find a nested scrollable container and fell back to document scrolling. Observe again and choose a fresh scrollableContainers[] uid when a panel or sidebar was intended.",
      },
      ok: true,
      recoverable: false,
      nextStepHint: "Coordinate scroll fell back to document scrolling. Observe again, inspect scrollableContainers[], and prefer a fresh scrollable container uid if a nested panel was intended.",
    })
  } finally {
    harness.restore()
  }
})

test("uid scroll missing target returns structured recovery diagnostic", async () => {
  const harness = createDispatcherHarness()
  const session = { browserSessionId: "tab-1", userId: "local", url: "https://example.test/" }

  try {
    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-scroll-missing-uid",
      tool: "yunti_scroll",
      arguments: { uid: "missing-scroll", deltaY: 320 },
    })

    assert.deepEqual(harness.posted.at(-1).result, {
      scrolled: false,
      uid: "missing-scroll",
      browserSessionId: "tab-1",
      action: "scroll",
      target: { uid: "missing-scroll", method: "uid" },
      ok: false,
      recoverable: true,
      code: "UID_NOT_FOUND",
      error: "uid missing-scroll not found in the latest page uid map. Run yunti_observe_page again before retrying.",
      recoveryHint: {
        reason: "uid-scroll-failed",
        recommendedTools: ["yunti_observe_page", "yunti_take_snapshot", "yunti_scroll"],
        nextAction: "observe-again",
        decision: "refresh-scrollable-container-uid-before-retry",
        uid: "missing-scroll",
        message: "The uid scroll could not resolve a current target. Refresh observation, choose a fresh scrollable container uid from scrollableContainers[], or use document/coordinate scroll fallback before retrying.",
      },
      nextStepHint: "Uid scroll failed. Observe again for a fresh scrollable container uid, inspect scrollableContainers[], or retry with document/coordinate fallback before repeating the same uid scroll.",
    })
  } finally {
    harness.restore()
  }
})

test("uid fill select path preserves compatibility fields with structured result", async () => {
  const harness = createDispatcherHarness({
    observations: [
      {
        observationId: "obs-select",
        browserSessionId: "tab-1",
        uidMapVersion: "observe-v1",
        elements: [
          {
            uid: "yunti-select",
            role: "combobox",
            name: "Plan",
            rect: { x: 30, y: 90, width: 160, height: 30 },
          },
        ],
      },
    ],
    contentToolResponses: {
      yunti_fill: {
        filled: true,
        method: "select",
        value: "pro",
        valueLength: 3,
        valueApplied: true,
      },
    },
  })
  const session = { browserSessionId: "tab-1", userId: "local", url: "https://example.test/" }

  try {
    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-observe",
      tool: "yunti_observe_page",
      arguments: { redaction: "balanced" },
    })

    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-fill-select",
      tool: "yunti_fill",
      arguments: { uid: "yunti-select", value: "Pro" },
    })

    assert.deepEqual(harness.posted.at(-1).result, {
      filled: true,
      uid: "yunti-select",
      method: "select",
      value: "Pro",
      valueLength: 3,
      valueApplied: true,
      browserSessionId: "tab-1",
      action: "fill",
      target: { uid: "yunti-select", method: "select" },
      ok: true,
      recoverable: false,
      nextStepHint: "Fill dispatched without attaching Chrome debugger. Observe again, read page state, or evaluate the field value to verify the intended change.",
    })
    assert.deepEqual(harness.cdpCommands, [])
  } finally {
    harness.restore()
  }
})

test("uid fill contenteditable path reports semantic method and text summary", async () => {
  const harness = createDispatcherHarness({
    observations: [
      {
        observationId: "obs-editor",
        browserSessionId: "tab-1",
        uidMapVersion: "observe-v1",
        elements: [
          {
            uid: "yunti-editor",
            role: "textbox",
            name: "Notes",
            rect: { x: 40, y: 110, width: 240, height: 80 },
          },
        ],
      },
    ],
    contentToolResponses: {
      yunti_fill: {
        filled: true,
        method: "contenteditable",
        valueLength: 5,
        valueApplied: true,
        before: { textLength: 8 },
        after: { textLength: 5 },
      },
    },
  })
  const session = { browserSessionId: "tab-1", userId: "local", url: "https://example.test/" }

  try {
    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-observe",
      tool: "yunti_observe_page",
      arguments: { redaction: "balanced" },
    })

    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-fill-editor",
      tool: "yunti_fill",
      arguments: { uid: "yunti-editor", value: "draft" },
    })

    assert.deepEqual(harness.posted.at(-1).result, {
      filled: true,
      uid: "yunti-editor",
      method: "contenteditable",
      value: "draft",
      before: { textLength: 8 },
      after: { textLength: 5 },
      valueLength: 5,
      valueApplied: true,
      browserSessionId: "tab-1",
      action: "fill",
      target: { uid: "yunti-editor", method: "contenteditable" },
      ok: true,
      recoverable: false,
      nextStepHint: "Contenteditable fill dispatched. Observe again, read page text, or evaluate textContent to verify the intended change.",
    })
    assert.deepEqual(harness.cdpCommands, [])
  } finally {
    harness.restore()
  }
})

test("selector fill preserves content result with structured result", async () => {
  const harness = createDispatcherHarness({
    contentToolResponses: {
      yunti_fill: {
        filled: true,
        element: "input#search",
        valueLength: 5,
      },
    },
  })
  const session = { browserSessionId: "tab-1", userId: "local", url: "https://example.test/" }

  try {
    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-fill-selector",
      tool: "yunti_fill",
      arguments: { selector: "#search", value: "hello" },
    })

    assert.deepEqual(harness.posted.at(-1).result, {
      filled: true,
      element: "input#search",
      valueLength: 5,
      selector: "#search",
      method: "selector",
      browserSessionId: "tab-1",
      action: "fill",
      target: { selector: "#search", method: "selector" },
      ok: true,
      recoverable: false,
      nextStepHint: "Selector fill dispatched. Observe again, read page state, or evaluate the field value to verify the intended change.",
    })
  } finally {
    harness.restore()
  }
})

test("selector fill thrown failure returns structured recovery diagnostic", async () => {
  const harness = createDispatcherHarness({
    contentToolResponses: {
      yunti_fill: () => {
        throw new Error("Element not found: #missing")
      },
    },
  })
  const session = { browserSessionId: "tab-1", userId: "local", url: "https://example.test/" }

  try {
    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-fill-selector-missing",
      tool: "yunti_fill",
      arguments: { selector: "#missing", value: "hello" },
    })

    const result = harness.posted.at(-1).result
    assert.equal(result.filled, false)
    assert.equal(result.code, "ELEMENT_NOT_FOUND")
    assert.equal(result.recoveryHint.nextAction, "observe-again")
    assert.equal(result.recoveryHint.decision, "refresh-observation-or-selector-before-retry")
    assert.ok(result.recoveryHint.recommendedTools.includes("yunti_wait_for"))
  } finally {
    harness.restore()
  }
})

test("selector fill non-editable failure returns structured recovery diagnostic", async () => {
  const harness = createDispatcherHarness({
    contentToolResponses: {
      yunti_fill: () => {
        throw new Error("Target element is disabled")
      },
    },
  })
  const session = { browserSessionId: "tab-1", userId: "local", url: "https://example.test/" }

  try {
    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-fill-selector-disabled",
      tool: "yunti_fill",
      arguments: { selector: "#locked", value: "hello" },
    })

    const result = harness.posted.at(-1).result
    assert.equal(result.filled, false)
    assert.equal(result.code, "TARGET_NOT_EDITABLE")
    assert.equal(result.recoveryHint.nextAction, "inspect-target-element")
    assert.equal(result.recoveryHint.decision, "inspect-editability-before-retry")
    assert.ok(result.recoveryHint.recommendedTools.includes("yunti_wait_for"))
  } finally {
    harness.restore()
  }
})

test("uid fill non-editable target returns structured recovery diagnostic", async () => {
  const harness = createDispatcherHarness({
    observations: [
      {
        observationId: "obs-non-editable",
        browserSessionId: "tab-1",
        uidMapVersion: "observe-v1",
        elements: [
          {
            uid: "yunti-submit",
            role: "button",
            name: "Submit",
            rect: { x: 30, y: 90, width: 120, height: 32 },
          },
        ],
      },
    ],
    contentToolResponses: {
      yunti_fill: {
        filled: false,
        code: "TARGET_NOT_EDITABLE",
        error: "Target at uid yunti-submit is not editable (button type=submit: disabled, not editable)",
        element: {
          tag: "button",
          type: "submit",
          contentEditable: false,
          disabled: true,
          readOnly: false,
          hidden: false,
          editable: false,
        },
      },
    },
  })
  const session = { browserSessionId: "tab-1", userId: "local", url: "https://example.test/" }

  try {
    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-observe",
      tool: "yunti_observe_page",
      arguments: { redaction: "balanced" },
    })

    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-fill-button",
      tool: "yunti_fill",
      arguments: { uid: "yunti-submit", value: "hello" },
    })

    assert.deepEqual(harness.posted.at(-1).result, {
      filled: false,
      uid: "yunti-submit",
      browserSessionId: "tab-1",
      action: "fill",
      target: { uid: "yunti-submit", method: "uid" },
      ok: false,
      recoverable: true,
      code: "TARGET_NOT_EDITABLE",
      error: "Target at uid yunti-submit is not editable (button type=submit: disabled, not editable)",
      element: {
        tag: "button",
        type: "submit",
        contentEditable: false,
        disabled: true,
        readOnly: false,
        hidden: false,
        editable: false,
      },
      recoveryHint: {
        reason: "uid-fill-failed",
        recommendedTools: ["yunti_observe_page", "yunti_take_snapshot", "yunti_evaluate_script", "yunti_fill"],
        nextAction: "inspect-target-element",
        decision: "inspect-editability-before-retry",
        uid: "yunti-submit",
        message: "The uid fill could not be completed. Refresh observation if the uid may be stale, inspect whether the target is editable, or retry with selector fallback.",
      },
      nextStepHint: "Uid fill failed. Observe again for a fresh uid, inspect whether the target is editable or a select with available options, or retry with selector fallback before repeating the same fill.",
    })
    assert.equal(
      harness.cdpCommands.some((command) => command.method === "Input.dispatchKeyEvent"),
      false
    )
  } finally {
    harness.restore()
  }
})

test("uid fill select option miss returns structured recovery diagnostic", async () => {
  const harness = createDispatcherHarness({
    observations: [
      {
        observationId: "obs-select",
        browserSessionId: "tab-1",
        uidMapVersion: "observe-v1",
        elements: [
          {
            uid: "yunti-select",
            role: "combobox",
            name: "Plan",
            rect: { x: 30, y: 90, width: 160, height: 30 },
          },
        ],
      },
    ],
    contentToolResponses: {
      yunti_fill: {
        filled: false,
        code: "OPTION_NOT_FOUND",
        error: "Option 'Enterprise' not found in select at uid yunti-select",
        availableValues: ["basic", "pro"],
        availableTexts: ["Basic", "Pro"],
      },
    },
  })
  const session = { browserSessionId: "tab-1", userId: "local", url: "https://example.test/" }

  try {
    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-observe",
      tool: "yunti_observe_page",
      arguments: { redaction: "balanced" },
    })

    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-fill-select-miss",
      tool: "yunti_fill",
      arguments: { uid: "yunti-select", value: "Enterprise" },
    })

    assert.deepEqual(harness.posted.at(-1).result, {
      filled: false,
      uid: "yunti-select",
      browserSessionId: "tab-1",
      action: "fill",
      target: { uid: "yunti-select", method: "uid" },
      ok: false,
      recoverable: true,
      code: "OPTION_NOT_FOUND",
      error: "Option 'Enterprise' not found in select at uid yunti-select",
      availableValues: ["basic", "pro"],
      availableTexts: ["Basic", "Pro"],
      recoveryHint: {
        reason: "uid-fill-failed",
        recommendedTools: ["yunti_observe_page", "yunti_take_snapshot", "yunti_evaluate_script", "yunti_fill"],
        nextAction: "inspect-available-options",
        decision: "inspect-options-before-retry",
        uid: "yunti-select",
        availableValues: ["basic", "pro"],
        availableTexts: ["Basic", "Pro"],
        message: "The uid fill could not be completed. Refresh observation if the uid may be stale, inspect whether the target is editable, or retry with selector fallback.",
      },
      nextStepHint: "Uid fill failed. Observe again for a fresh uid, inspect whether the target is editable or a select with available options, or retry with selector fallback before repeating the same fill.",
    })
  } finally {
    harness.restore()
  }
})

test("selector select preserves content result with structured result", async () => {
  const harness = createDispatcherHarness({
    contentToolResponses: {
      yunti_select: {
        selected: true,
        element: "select#plan",
        value: "pro",
      },
    },
  })
  const session = { browserSessionId: "tab-1", userId: "local", url: "https://example.test/" }

  try {
    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-select-selector",
      tool: "yunti_select",
      arguments: { selector: "#plan", value: "pro" },
    })

    assert.deepEqual(harness.posted.at(-1).result, {
      selected: true,
      element: "select#plan",
      value: "pro",
      selector: "#plan",
      browserSessionId: "tab-1",
      action: "select",
      target: { selector: "#plan", method: "selector" },
      ok: true,
      recoverable: false,
      nextStepHint: "Select dispatched. Observe again, read page state, or evaluate the select value to verify the intended change.",
    })
  } finally {
    harness.restore()
  }
})

test("selector select value miss returns structured recovery diagnostic", async () => {
  const harness = createDispatcherHarness({
    contentToolResponses: {
      yunti_select: {
        selected: true,
        element: "select#plan",
        value: "",
      },
    },
  })
  const session = { browserSessionId: "tab-1", userId: "local", url: "https://example.test/" }

  try {
    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-select-selector-miss",
      tool: "yunti_select",
      arguments: { selector: "#plan", value: "enterprise" },
    })

    const result = harness.posted.at(-1).result
    assert.equal(result.selected, false)
    assert.equal(result.code, "OPTION_NOT_FOUND")
    assert.equal(result.recoveryHint.nextAction, "inspect-available-options")
    assert.equal(result.recoveryHint.decision, "inspect-options-before-retry")
    assert.ok(result.recoveryHint.recommendedTools.includes("yunti_wait_for"))
  } finally {
    harness.restore()
  }
})

test("selector select disabled option returns structured recovery diagnostic", async () => {
  const harness = createDispatcherHarness({
    contentToolResponses: {
      yunti_select: {
        selected: false,
        element: "select#plan",
        value: "basic",
        code: "OPTION_DISABLED",
        error: "Option value is disabled",
        disabledValue: "enterprise",
        disabledText: "Enterprise",
        options: [
          { value: "basic", text: "Basic", disabled: false, selected: true },
          { value: "enterprise", text: "Enterprise", disabled: true, selected: false },
        ],
      },
    },
  })
  const session = { browserSessionId: "tab-1", userId: "local", url: "https://example.test/" }

  try {
    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-select-selector-disabled",
      tool: "yunti_select",
      arguments: { selector: "#plan", value: "enterprise" },
    })

    const result = harness.posted.at(-1).result
    assert.equal(result.selected, false)
    assert.equal(result.code, "OPTION_DISABLED")
    assert.equal(result.recoveryHint.nextAction, "inspect-available-options")
    assert.equal(result.recoveryHint.decision, "choose-enabled-option-or-unlock-field")
    assert.ok(result.recoveryHint.recommendedTools.includes("yunti_wait_for"))
  } finally {
    harness.restore()
  }
})

test("selector select thrown failure returns structured recovery diagnostic", async () => {
  const harness = createDispatcherHarness({
    contentToolResponses: {
      yunti_select: () => {
        throw new Error("Target is not a select element")
      },
    },
  })
  const session = { browserSessionId: "tab-1", userId: "local", url: "https://example.test/" }

  try {
    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-select-selector-not-select",
      tool: "yunti_select",
      arguments: { selector: ".plan-label", value: "pro" },
    })

    const result = harness.posted.at(-1).result
    assert.equal(result.selected, false)
    assert.equal(result.code, "SELECTOR_SELECT_FAILED")
    assert.equal(result.recoveryHint.nextAction, "inspect-target-element")
    assert.equal(result.recoveryHint.decision, "use-select-element-or-uid-fallback")
    assert.ok(result.recoveryHint.recommendedTools.includes("yunti_wait_for"))
  } finally {
    harness.restore()
  }
})

test("uid select value path preserves compatibility fields with structured result", async () => {
  const harness = createDispatcherHarness({
    observations: [
      {
        observationId: "obs-select-uid",
        browserSessionId: "tab-1",
        uidMapVersion: "observe-v1",
        elements: [
          {
            uid: "yunti-plan",
            role: "combobox",
            name: "Plan",
            rect: { x: 20, y: 30, width: 120, height: 24 },
          },
        ],
      },
    ],
    contentToolResponses: {
      yunti_select: {
        selected: true,
        value: "pro",
        text: "Pro",
        selectedIndex: 1,
      },
    },
  })
  const session = { browserSessionId: "tab-1", userId: "local", url: "https://example.test/" }

  try {
    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-observe",
      tool: "yunti_observe_page",
      arguments: { redaction: "balanced" },
    })

    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-select-uid",
      tool: "yunti_select",
      arguments: { uid: "yunti-plan", value: "pro" },
    })

    assert.deepEqual(harness.posted.at(-1).result, {
      selected: true,
      uid: "yunti-plan",
      value: "pro",
      text: "Pro",
      selectedIndex: 1,
      browserSessionId: "tab-1",
      action: "select",
      target: { uid: "yunti-plan", method: "uid.value" },
      ok: true,
      recoverable: false,
      nextStepHint: "Uid select dispatched by option value without attaching Chrome debugger. Observe again, read page state, or evaluate the select value to verify the intended change.",
    })
    assert.deepEqual(
      harness.sentMessages.map((item) => item.message.tool),
      ["yunti_observe_page", "yunti_select"]
    )
    assert.deepEqual(harness.sentMessages.at(-1).message.arguments, {
      uid: "yunti-plan",
      value: "pro",
      uidSource: "observe",
      x: 80,
      y: 42,
    })
    assert.deepEqual(harness.cdpCommands, [])
  } finally {
    harness.restore()
  }
})

test("uid select visible text path preserves compatibility fields with structured result", async () => {
  const harness = createDispatcherHarness({
    observations: [
      {
        observationId: "obs-select-text",
        browserSessionId: "tab-1",
        uidMapVersion: "observe-v1",
        elements: [
          {
            uid: "yunti-plan",
            role: "combobox",
            name: "Plan",
            rect: { x: 20, y: 30, width: 120, height: 24 },
          },
        ],
      },
    ],
    contentToolResponses: {
      yunti_select: {
        selected: true,
        value: "enterprise",
        text: "Enterprise",
        selectedIndex: 2,
      },
    },
  })
  const session = { browserSessionId: "tab-1", userId: "local", url: "https://example.test/" }

  try {
    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-observe",
      tool: "yunti_observe_page",
      arguments: { redaction: "balanced" },
    })

    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-select-uid-text",
      tool: "yunti_select",
      arguments: { uid: "yunti-plan", text: "Enterprise" },
    })

    assert.deepEqual(harness.posted.at(-1).result, {
      selected: true,
      uid: "yunti-plan",
      value: "enterprise",
      text: "Enterprise",
      selectedIndex: 2,
      browserSessionId: "tab-1",
      action: "select",
      target: { uid: "yunti-plan", method: "uid.text" },
      ok: true,
      recoverable: false,
      nextStepHint: "Uid select dispatched by visible option text without attaching Chrome debugger. Observe again, read page state, or evaluate the select value to verify the intended change.",
    })
    assert.deepEqual(
      harness.sentMessages.map((item) => item.message.tool),
      ["yunti_observe_page", "yunti_select"]
    )
    assert.deepEqual(harness.sentMessages.at(-1).message.arguments, {
      uid: "yunti-plan",
      text: "Enterprise",
      uidSource: "observe",
      x: 80,
      y: 42,
    })
    assert.deepEqual(harness.cdpCommands, [])
  } finally {
    harness.restore()
  }
})

test("uid select option miss returns structured recovery diagnostic", async () => {
  const harness = createDispatcherHarness({
    observations: [
      {
        observationId: "obs-select-miss",
        browserSessionId: "tab-1",
        uidMapVersion: "observe-v1",
        elements: [
          {
            uid: "yunti-plan",
            role: "combobox",
            name: "Plan",
            rect: { x: 20, y: 30, width: 120, height: 24 },
          },
        ],
      },
    ],
    contentToolResponses: {
      yunti_select: {
        selected: false,
        code: "OPTION_NOT_FOUND",
        error: "Option text not found",
        availableValues: ["free", "pro"],
        availableTexts: ["Free", "Pro"],
      },
    },
  })
  const session = { browserSessionId: "tab-1", userId: "local", url: "https://example.test/" }

  try {
    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-observe",
      tool: "yunti_observe_page",
      arguments: { redaction: "balanced" },
    })

    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-select-uid-miss",
      tool: "yunti_select",
      arguments: { uid: "yunti-plan", text: "Enterprise" },
    })

    assert.deepEqual(harness.posted.at(-1).result, {
      selected: false,
      uid: "yunti-plan",
      browserSessionId: "tab-1",
      action: "select",
      target: { uid: "yunti-plan", method: "uid.text" },
      ok: false,
      recoverable: true,
      code: "OPTION_NOT_FOUND",
      error: "Option text not found",
      matchMode: "text",
      targetOption: "Enterprise",
      availableValues: ["free", "pro"],
      availableTexts: ["Free", "Pro"],
      recoveryHint: {
        reason: "uid-select-failed",
        recommendedTools: ["yunti_observe_page", "yunti_take_snapshot", "yunti_evaluate_script", "yunti_select"],
        nextAction: "inspect-available-options",
        decision: "inspect-options-before-retry",
        uid: "yunti-plan",
        matchMode: "text",
        targetOption: "Enterprise",
        availableValues: ["free", "pro"],
        availableTexts: ["Free", "Pro"],
        message: "The select option could not be matched. Inspect available options before retrying, refresh observation if the uid may be stale, or use selector/value fallback.",
      },
      nextStepHint: "Uid select failed. Inspect available options, observe again for a fresh uid, or retry with selector/value fallback before repeating the same select.",
    })
  } finally {
    harness.restore()
  }
})

test("uid select disabled option returns structured recovery diagnostic", async () => {
  const harness = createDispatcherHarness({
    observations: [
      {
        observationId: "obs-select-disabled",
        browserSessionId: "tab-1",
        uidMapVersion: "observe-v1",
        elements: [
          {
            uid: "yunti-plan",
            role: "combobox",
            name: "Plan",
            rect: { x: 20, y: 30, width: 120, height: 24 },
          },
        ],
      },
    ],
    contentToolResponses: {
      yunti_select: {
        selected: false,
        code: "OPTION_DISABLED",
        error: "Option text is disabled",
        disabledValue: "enterprise",
        disabledText: "Enterprise",
        availableValues: ["free", "enterprise"],
        availableTexts: ["Free", "Enterprise"],
      },
    },
  })
  const session = { browserSessionId: "tab-1", userId: "local", url: "https://example.test/" }

  try {
    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-observe",
      tool: "yunti_observe_page",
      arguments: { redaction: "balanced" },
    })

    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-select-uid-disabled",
      tool: "yunti_select",
      arguments: { uid: "yunti-plan", text: "Enterprise" },
    })

    assert.deepEqual(harness.posted.at(-1).result, {
      selected: false,
      uid: "yunti-plan",
      browserSessionId: "tab-1",
      action: "select",
      target: { uid: "yunti-plan", method: "uid.text" },
      ok: false,
      recoverable: true,
      code: "OPTION_DISABLED",
      error: "Option text is disabled",
      matchMode: "text",
      targetOption: "Enterprise",
      disabledValue: "enterprise",
      disabledText: "Enterprise",
      availableValues: ["free", "enterprise"],
      availableTexts: ["Free", "Enterprise"],
      recoveryHint: {
        reason: "uid-select-failed",
        recommendedTools: ["yunti_observe_page", "yunti_take_snapshot", "yunti_evaluate_script", "yunti_select"],
        nextAction: "inspect-available-options",
        decision: "choose-enabled-option-or-unlock-field",
        uid: "yunti-plan",
        matchMode: "text",
        targetOption: "Enterprise",
        availableValues: ["free", "enterprise"],
        availableTexts: ["Free", "Enterprise"],
        disabledValue: "enterprise",
        disabledText: "Enterprise",
        message: "The select option could not be matched. Inspect available options before retrying, refresh observation if the uid may be stale, or use selector/value fallback.",
      },
      nextStepHint: "Uid select failed. Inspect available options, observe again for a fresh uid, or retry with selector/value fallback before repeating the same select.",
    })
  } finally {
    harness.restore()
  }
})

test("uid select non-select target returns structured recovery diagnostic", async () => {
  const harness = createDispatcherHarness({
    observations: [
      {
        observationId: "obs-select-not-select",
        browserSessionId: "tab-1",
        uidMapVersion: "observe-v1",
        elements: [
          {
            uid: "yunti-label",
            role: "text",
            name: "Plan",
            rect: { x: 20, y: 30, width: 120, height: 24 },
          },
        ],
      },
    ],
    contentToolResponses: {
      yunti_select: {
        selected: false,
        code: "NOT_SELECT",
        error: "Element at uid is not a select element",
      },
    },
  })
  const session = { browserSessionId: "tab-1", userId: "local", url: "https://example.test/" }

  try {
    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-observe",
      tool: "yunti_observe_page",
      arguments: { redaction: "balanced" },
    })

    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-select-uid-not-select",
      tool: "yunti_select",
      arguments: { uid: "yunti-label", value: "pro" },
    })

    assert.deepEqual(harness.posted.at(-1).result, {
      selected: false,
      uid: "yunti-label",
      browserSessionId: "tab-1",
      action: "select",
      target: { uid: "yunti-label", method: "uid.value" },
      ok: false,
      recoverable: true,
      code: "NOT_SELECT",
      error: "Element at uid is not a select element",
      matchMode: "value",
      targetOption: "pro",
      recoveryHint: {
        reason: "uid-select-failed",
        recommendedTools: ["yunti_observe_page", "yunti_take_snapshot", "yunti_evaluate_script", "yunti_select"],
        nextAction: "inspect-target-element",
        decision: "use-select-element-or-selector-fallback",
        uid: "yunti-label",
        matchMode: "value",
        targetOption: "pro",
        message: "The select option could not be matched. Inspect available options before retrying, refresh observation if the uid may be stale, or use selector/value fallback.",
      },
      nextStepHint: "Uid select failed. Inspect available options, observe again for a fresh uid, or retry with selector/value fallback before repeating the same select.",
    })
  } finally {
    harness.restore()
  }
})

test("fill form preserves aggregate fields with structured result", async () => {
  const harness = createDispatcherHarness({
    observations: [
      {
        observationId: "obs-fill-form",
        browserSessionId: "tab-1",
        uidMapVersion: "observe-v1",
        elements: [
          {
            uid: "yunti-name",
            role: "textbox",
            name: "Name",
            rect: { x: 20, y: 30, width: 120, height: 24 },
          },
          {
            uid: "yunti-plan",
            role: "combobox",
            name: "Plan",
            rect: { x: 40, y: 70, width: 140, height: 28 },
          },
        ],
      },
    ],
    contentToolResponses: {
      yunti_fill: (message) => {
        if (message.arguments.selector === "#missing") {
          throw new Error("selector not found")
        }
        if (message.arguments.uid === "yunti-plan") {
          return {
            filled: false,
            code: "OPTION_NOT_FOUND",
            error: "Option 'Enterprise' not found in select at uid yunti-plan",
            availableValues: ["basic", "pro"],
            availableTexts: ["Basic", "Pro"],
          }
        }
        return { filled: true, element: "input#email", valueLength: 13 }
      },
    },
  })
  const session = { browserSessionId: "tab-1", userId: "local", url: "https://example.test/" }

  try {
    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-observe",
      tool: "yunti_observe_page",
      arguments: { redaction: "balanced" },
    })

    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-fill-form",
      tool: "yunti_fill_form",
      arguments: {
        fields: [
          { uid: "yunti-name", value: "Ada" },
          { uid: "yunti-plan", value: "Enterprise" },
          { selector: "#email", value: "ada@test.dev" },
          { selector: "#missing", value: "nope" },
        ],
      },
    })

    const result = harness.posted.at(-1).result
    assert.equal(result.filled, 2)
    assert.equal(result.failed, 2)
    assert.equal(result.results[3].recoveryHint.nextAction, "observe-again")
    assert.ok(result.results[3].recoveryHint.recommendedTools.includes("yunti_wait_for"))
  } finally {
    harness.restore()
  }
})

test("wait_for selector success returns structured result fields", async () => {
  const harness = createDispatcherHarness({
    contentToolResponses: {
      yunti_wait_for: () => ({ found: "selector", selector: "#ready", waitedMs: 12 }),
    },
  })
  const session = { browserSessionId: "tab-1", userId: "local", url: "https://example.test/" }

  try {
    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-wait-selector",
      tool: "yunti_wait_for",
      arguments: { selector: "#ready", timeoutMs: 1000 },
    })

    const result = harness.posted.at(-1).result
    // The content script reports the matched condition in `found`; the tool
    // contract exposes a boolean and moves the condition kind to `condition`.
    assert.equal(result.found, true)
    assert.equal(result.selector, "#ready")
    assert.equal(result.condition, "selector")
    assert.equal(result.browserSessionId, "tab-1")
    assert.equal(result.action, "wait_for")
    assert.deepEqual(result.target, { selector: "#ready", timeoutMs: 1000 })
    assert.equal(result.ok, true)
    assert.equal(result.recoverable, false)
    assert.match(result.nextStepHint, /yunti_observe_page/)
    // The wait is served inside the page, so no debugger attach or CDP polling
    // may happen on the normal path.
    assert.equal(harness.cdpCommands.length, 0)
    const waitMessage = harness.sentMessages.find((entry) => entry.message.tool === "yunti_wait_for")
    assert.equal(waitMessage.tabId, 123)
    assert.equal(waitMessage.message.arguments.text, "")
    assert.equal(waitMessage.message.arguments.selector, "#ready")
    assert.ok(waitMessage.message.arguments.timeoutMs > 0)
    assert.ok(waitMessage.message.arguments.timeoutMs <= 1000)
  } finally {
    harness.restore()
  }
})

test("wait_for recovers the page runtime once when the content script is gone", async () => {
  let attempts = 0
  const harness = createDispatcherHarness({
    contentToolResponses: {
      yunti_wait_for: () => {
        attempts += 1
        if (attempts === 1) {
          throw new Error("Could not establish connection. Receiving end does not exist.")
        }
        return { found: "text", text: "Deep ready", waitedMs: 25 }
      },
    },
  })
  const session = { browserSessionId: "tab-1", userId: "local", url: "https://example.test/" }

  try {
    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-wait-recovery",
      tool: "yunti_wait_for",
      arguments: { text: "Deep ready", timeoutMs: 1000 },
    })

    assert.deepEqual(harness.ensureRegistrationCalls, [123])
    assert.equal(attempts, 2)
    const result = harness.posted.at(-1).result
    assert.equal(result.ok, true)
    assert.equal(result.condition, "text")
    assert.equal(harness.cdpCommands.length, 0)
  } finally {
    harness.restore()
  }
})

test("wait_for timeout returns structured recovery diagnostics", async () => {
  const harness = createDispatcherHarness()
  const session = { browserSessionId: "tab-1", userId: "local", url: "https://example.test/" }
  const originalNow = Date.now
  let now = 1000
  Date.now = () => {
    now += 250
    return now
  }

  try {
    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-wait-timeout",
      tool: "yunti_wait_for",
      arguments: { text: "Loaded", timeoutMs: 100 },
    })

    assert.deepEqual(harness.posted.at(-1).result, {
      found: false,
      waitedMs: 100,
      browserSessionId: "tab-1",
      action: "wait_for",
      target: { text: "Loaded", timeoutMs: 100 },
      ok: false,
      recoverable: true,
      code: "WAIT_TIMEOUT",
      recoveryHint: {
        reason: "condition-not-met-before-timeout",
        recommendedTools: ["yunti_observe_page", "yunti_get_page_snapshot", "yunti_take_screenshot"],
        nextAction: "observe-or-adjust-condition",
        decision: "observe-before-retry",
        message: "The expected text, selector, or URL state did not appear before the timeout. Observe the page or adjust the wait condition before repeating the same wait.",
      },
      nextStepHint: "Wait timed out. Observe the current page, inspect whether the condition changed, or adjust the wait target before retrying.",
    })
  } finally {
    Date.now = originalNow
    harness.restore()
  }
})

test("wait_for urlContains resolves from a tab update event without polling", async () => {
  const harness = createDispatcherHarness({
    tabsById: { 123: { id: 123, url: "https://example.test/start" } },
  })
  const session = { browserSessionId: "tab-1", userId: "local", url: "https://example.test/start" }

  try {
    const pending = harness.dispatcher.executeToolRequest(123, session, {
      id: "req-wait-url",
      tool: "yunti_wait_for",
      arguments: { urlContains: "/done", timeoutMs: 2000 },
    })
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(harness.posted.length, 0, "the wait must not resolve before the URL matches")

    harness.emitTabUpdated(123, { status: "complete" }, { id: 123, url: "https://example.test/done" })
    await pending

    const result = harness.posted.at(-1).result
    assert.equal(result.ok, true)
    assert.equal(result.found, true)
    assert.equal(result.condition, "urlContains")
    assert.equal(result.value, "/done")
    assert.equal(harness.cdpCommands.length, 0)
  } finally {
    harness.restore()
  }
})

test("wait_for reports a page error when the runtime cannot be recovered", async () => {
  const harness = createDispatcherHarness({
    contentToolResponses: {
      yunti_wait_for: () => {
        throw new Error("Could not establish connection. Receiving end does not exist.")
      },
    },
  })
  const session = { browserSessionId: "tab-1", userId: "local", url: "https://example.test/" }

  try {
    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-wait-error",
      tool: "yunti_wait_for",
      arguments: { text: "Loaded", timeoutMs: 1000 },
    })

    const posted = harness.posted.at(-1)
    assert.equal(posted.ok, false)
    assert.match(posted.error, /Receiving end does not exist/)
    assert.deepEqual(harness.ensureRegistrationCalls, [123])
  } finally {
    harness.restore()
  }
})

test("uid fill reports value-not-applied when field value does not remain", async () => {
  const harness = createDispatcherHarness({
    observations: [
      {
        observationId: "obs-controlled-input",
        browserSessionId: "tab-1",
        uidMapVersion: "observe-v1",
        elements: [
          {
            uid: "yunti-controlled",
            role: "textbox",
            name: "Controlled",
            rect: { x: 30, y: 90, width: 180, height: 28 },
          },
        ],
      },
    ],
    contentToolResponses: {
      yunti_fill: {
        filled: true,
        valueLength: 5,
        valueApplied: false,
        method: "dom",
      },
    },
  })
  const session = { browserSessionId: "tab-1", userId: "local", url: "https://example.test/" }

  try {
    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-observe",
      tool: "yunti_observe_page",
      arguments: { redaction: "balanced" },
    })

    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-fill-controlled",
      tool: "yunti_fill",
      arguments: { uid: "yunti-controlled", value: "hello" },
    })

    assert.deepEqual(harness.posted.at(-1).result, {
      filled: false,
      uid: "yunti-controlled",
      browserSessionId: "tab-1",
      action: "fill",
      target: { uid: "yunti-controlled", method: "uid" },
      ok: false,
      recoverable: true,
      code: "VALUE_NOT_APPLIED",
      error: "Filled value did not remain on uid yunti-controlled",
      valueLength: 5,
      valueApplied: false,
      method: "dom",
      expectedValueLength: 5,
      recoveryHint: {
        reason: "uid-fill-failed",
        recommendedTools: ["yunti_observe_page", "yunti_take_snapshot", "yunti_evaluate_script", "yunti_fill"],
        nextAction: "verify-field-state",
        decision: "inspect-controlled-or-masked-field-before-retry",
        uid: "yunti-controlled",
        message: "The fill dispatched, but the field value did not remain afterward. Inspect whether the target is framework-controlled, masked, or requires typing/press_key semantics before retrying.",
      },
      nextStepHint: "Uid fill failed. Observe again for a fresh uid, inspect whether the target is editable or a select with available options, or retry with selector fallback before repeating the same fill.",
    })
    assert.deepEqual(harness.cdpCommands, [])
  } finally {
    harness.restore()
  }
})

test("uid type text preserves compatibility fields with structured result", async () => {
  const harness = createDispatcherHarness({
    observations: [
      {
        observationId: "obs-type",
        browserSessionId: "tab-1",
        uidMapVersion: "observe-v1",
        elements: [
          {
            uid: "yunti-input",
            role: "textbox",
            name: "Search",
            rect: { x: 30, y: 90, width: 160, height: 30 },
          },
        ],
      },
    ],
  })
  const session = { browserSessionId: "tab-1", userId: "local", url: "https://example.test/" }

  try {
    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-observe",
      tool: "yunti_observe_page",
      arguments: { redaction: "balanced" },
    })

    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-type-uid",
      tool: "yunti_type_text",
      arguments: { uid: "yunti-input", text: "hi" },
    })

    assert.deepEqual(harness.posted.at(-1).result, {
      typed: true,
      uid: "yunti-input",
      text: "hi",
      textLength: 2,
      mode: "append",
      method: "dom",
      browserSessionId: "tab-1",
      action: "type_text",
      target: { uid: "yunti-input", method: "dom" },
      ok: true,
      recoverable: false,
      nextStepHint: "Type text dispatched without attaching Chrome debugger. Observe again, read page state, or evaluate the field value to verify the intended change.",
    })
    assert.deepEqual(harness.sentMessages.map((item) => item.message.tool), ["yunti_observe_page", "yunti_type_text"])
    assert.deepEqual(harness.cdpCommands, [])
  } finally {
    harness.restore()
  }
})

test("selector type text preserves content result with structured result", async () => {
  const harness = createDispatcherHarness({
    contentToolResponses: {
      yunti_type_text: {
        typed: true,
        element: "input#search",
        textLength: 5,
        mode: "append",
      },
    },
  })
  const session = { browserSessionId: "tab-1", userId: "local", url: "https://example.test/" }

  try {
    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-type-selector",
      tool: "yunti_type_text",
      arguments: { selector: "#search", text: "hello" },
    })

    assert.deepEqual(harness.posted.at(-1).result, {
      typed: true,
      element: "input#search",
      textLength: 5,
      mode: "append",
      browserSessionId: "tab-1",
      action: "type_text",
      target: { selector: "#search", method: "selector" },
      ok: true,
      recoverable: false,
      nextStepHint: "Type text dispatched. Observe again, read page state, or evaluate the active field value to verify the intended change.",
    })
  } finally {
    harness.restore()
  }
})

test("uid press key preserves compatibility fields with structured result", async () => {
  const harness = createDispatcherHarness({
    observations: [
      {
        observationId: "obs-press",
        browserSessionId: "tab-1",
        uidMapVersion: "observe-v1",
        elements: [
          {
            uid: "yunti-input",
            role: "textbox",
            name: "Search",
            rect: { x: 30, y: 90, width: 160, height: 30 },
          },
        ],
      },
    ],
  })
  const session = { browserSessionId: "tab-1", userId: "local", url: "https://example.test/" }

  try {
    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-observe",
      tool: "yunti_observe_page",
      arguments: { redaction: "balanced" },
    })

    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-press-uid",
      tool: "yunti_press_key",
      arguments: { uid: "yunti-input", key: "Enter" },
    })

    assert.deepEqual(harness.posted.at(-1).result, {
      pressed: true,
      uid: "yunti-input",
      key: "Enter",
      valueChanged: false,
      browserSessionId: "tab-1",
      action: "press_key",
      target: { uid: "yunti-input", method: "dom" },
      ok: true,
      recoverable: false,
      nextStepHint: "Key press dispatched without attaching Chrome debugger. Observe again, read page state, or evaluate the field value to verify the intended effect.",
    })
    assert.deepEqual(harness.sentMessages.map((item) => item.message.tool), ["yunti_observe_page", "yunti_press_key"])
    assert.deepEqual(harness.cdpCommands, [])
  } finally {
    harness.restore()
  }
})

test("selector press key preserves content result with structured result", async () => {
  const harness = createDispatcherHarness({
    contentToolResponses: {
      yunti_press_key: {
        pressed: true,
        key: "Backspace",
        element: "input#search",
        valueChanged: true,
      },
    },
  })
  const session = { browserSessionId: "tab-1", userId: "local", url: "https://example.test/" }

  try {
    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-press-selector",
      tool: "yunti_press_key",
      arguments: { selector: "#search", key: "Backspace" },
    })

    assert.deepEqual(harness.posted.at(-1).result, {
      pressed: true,
      key: "Backspace",
      element: "input#search",
      valueChanged: true,
      browserSessionId: "tab-1",
      action: "press_key",
      target: { selector: "#search", method: "selector" },
      ok: true,
      recoverable: false,
      nextStepHint: "Key press dispatched. Observe again, read page state, or evaluate the active field value to verify the intended effect.",
    })
  } finally {
    harness.restore()
  }
})

test("uid upload file preserves compatibility fields with structured result", async () => {
  const harness = createDispatcherHarness({
    observations: [
      {
        observationId: "obs-upload",
        browserSessionId: "tab-1",
        uidMapVersion: "observe-v1",
        elements: [
          {
            uid: "yunti-file",
            role: "textbox",
            name: "Upload",
            rect: { x: 30, y: 90, width: 160, height: 30 },
          },
        ],
      },
    ],
    cdpResponses: [
      { backendNodeId: 1234 },
      {},
    ],
  })
  const session = { browserSessionId: "tab-1", userId: "local", url: "https://example.test/" }

  try {
    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-observe",
      tool: "yunti_observe_page",
      arguments: { redaction: "balanced" },
    })

    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-upload-uid",
      tool: "yunti_upload_file",
      arguments: { uid: "yunti-file", filePaths: ["/tmp/example.txt"] },
    })

    assert.deepEqual(harness.posted.at(-1).result, {
      uploaded: true,
      fileCount: 1,
      filePaths: ["/tmp/example.txt"],
      browserSessionId: "tab-1",
      action: "upload_file",
      target: { uid: "yunti-file", method: "uid" },
      ok: true,
      recoverable: false,
      nextStepHint: "File upload dispatched. Observe again, read page state, or verify the selected file input before submitting any form.",
    })
    assert.deepEqual(
      harness.cdpCommands.map((command) => command.method),
      ["DOM.getNodeForLocation", "DOM.setFileInputFiles"]
    )
  } finally {
    harness.restore()
  }
})

test("selector upload file preserves compatibility fields with structured result", async () => {
  const harness = createDispatcherHarness({
    cdpResponses: [
      { root: { nodeId: 1 } },
      { nodeId: 2 },
      { node: { backendNodeId: 5678 } },
      {},
    ],
  })
  const session = { browserSessionId: "tab-1", userId: "local", url: "https://example.test/" }

  try {
    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-upload-selector",
      tool: "yunti_upload_file",
      arguments: { selector: "#file", filePaths: ["/tmp/a.txt", "/tmp/b.txt"] },
    })

    assert.deepEqual(harness.posted.at(-1).result, {
      uploaded: true,
      fileCount: 2,
      filePaths: ["/tmp/a.txt", "/tmp/b.txt"],
      browserSessionId: "tab-1",
      action: "upload_file",
      target: { selector: "#file", method: "selector" },
      ok: true,
      recoverable: false,
      nextStepHint: "File upload dispatched. Observe again, read page state, or verify the selected file input before submitting any form.",
    })
    assert.deepEqual(
      harness.cdpCommands.map((command) => command.method),
      ["DOM.getDocument", "DOM.querySelector", "DOM.describeNode", "DOM.setFileInputFiles"]
    )
  } finally {
    harness.restore()
  }
})

test("coordinate drag preserves compatibility fields with structured result", async () => {
  const harness = createDispatcherHarness()
  const session = { browserSessionId: "tab-1", userId: "local", url: "https://example.test/" }

  try {
    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-drag",
      tool: "yunti_drag",
      arguments: { fromX: 10.2, fromY: 20.7, toX: 80.4, toY: 120.8, steps: 2 },
    })

    assert.deepEqual(harness.posted.at(-1).result, {
      dragged: true,
      from: { x: 10, y: 21 },
      to: { x: 80, y: 121 },
      steps: 2,
      browserSessionId: "tab-1",
      action: "drag",
      target: {
        method: "coordinate",
        from: { x: 10, y: 21 },
        to: { x: 80, y: 121 },
      },
      ok: true,
      recoverable: false,
      nextStepHint: "Drag dispatched. Observe again or read page state to verify the intended movement or drop result.",
    })
    assert.deepEqual(
      harness.cdpCommands
        .filter((command) => command.method === "Input.dispatchMouseEvent")
        .map((command) => command.params.type),
      ["mousePressed", "mouseMoved", "mouseMoved", "mouseReleased"]
    )
  } finally {
    harness.restore()
  }
})

test("missing uid now points agents back to observe or snapshot", async () => {
  const harness = createDispatcherHarness()
  const session = { browserSessionId: "tab-1", userId: "local", url: "https://example.test/" }

  try {
    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-click",
      tool: "yunti_click",
      arguments: { uid: "missing" },
    })

    const result = harness.posted.at(-1)
    assert.equal(result.ok, true)
    assert.equal(result.result.ok, false)
    assert.match(result.result.error, /yunti_observe_page again/)
    assert.deepEqual(harness.cdpCommands, [])
  } finally {
    harness.restore()
  }
})

test("latest observation replaces stale uid map", async () => {
  const harness = createDispatcherHarness({
    observations: [
      {
        observationId: "obs-1",
        browserSessionId: "tab-1",
        uidMapVersion: "observe-v1",
        elements: [
          {
            uid: "yunti-1",
            role: "button",
            name: "Old button",
            rect: { x: 10, y: 20, width: 100, height: 40 },
          },
        ],
      },
      {
        observationId: "obs-2",
        browserSessionId: "tab-1",
        uidMapVersion: "observe-v1",
        elements: [
          {
            uid: "yunti-2",
            role: "button",
            name: "New button",
            rect: { x: 200, y: 80, width: 60, height: 30 },
          },
        ],
      },
    ],
  })
  const session = { browserSessionId: "tab-1", userId: "local", url: "https://example.test/" }

  try {
    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-observe-1",
      tool: "yunti_observe_page",
      arguments: { redaction: "balanced" },
    })
    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-observe-2",
      tool: "yunti_observe_page",
      arguments: { redaction: "balanced" },
    })

    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-old-click",
      tool: "yunti_click",
      arguments: { uid: "yunti-1" },
    })
    const staleResult = harness.posted.at(-1)
    assert.equal(staleResult.ok, true)
    assert.equal(staleResult.result.ok, false)
    assert.match(staleResult.result.error, /yunti_observe_page again/)

    await harness.dispatcher.executeToolRequest(123, session, {
      id: "req-new-click",
      tool: "yunti_click",
      arguments: { uid: "yunti-2" },
    })
    const clickResult = harness.posted.at(-1)
    assert.equal(clickResult.ok, true)
    assert.deepEqual(clickResult.result, {
      clicked: true,
      uid: "yunti-2",
      x: 230,
      y: 95,
      browserSessionId: "tab-1",
      action: "click",
      target: { uid: "yunti-2", x: 230, y: 95 },
      ok: true,
      recoverable: false,
      nextStepHint: "Click dispatched without attaching Chrome debugger. Observe again or read page state to verify the intended change.",
    })
    assert.deepEqual(harness.cdpCommands, [])
  } finally {
    harness.restore()
  }
})
 
// --- Structured extension failures (P1) ---

test("controller route without a concrete page reports a structured failure", async () => {
  const harness = createDispatcherHarness()
  try {
    await harness.dispatcher.executeToolRequest(null, {
      browserSessionId: "yunti-browser-controller",
      kind: "browser_controller",
      tabId: null,
      userId: "local",
    }, {
      id: "request-no-page",
      tool: "yunti_click",
      arguments: { uid: "yunti-1" },
      route: { tabId: null, viaController: true },
    })

    const posted = harness.posted.at(-1)
    assert.equal(posted.ok, false)
    assert.equal(posted.failure.code, "CONTROLLER_PAGE_ROUTE_REQUIRED")
    assert.equal(posted.failure.recoverable, true)
    assert.equal(posted.failure.recoveryHint.nextAction, "yunti_list_browser_targets")
    assert.match(posted.failure.recoveryHint.decision, /list-targets/)
    assert.match(posted.failure.nextStepHint, /tabId/)
    assert.match(posted.error, /could not resolve an active http\/https browser tab/)
  } finally {
    harness.restore()
  }
})

test("a hung content-script call reports a structured uncertain timeout", async () => {
  const harness = createDispatcherHarness({
    tabsById: { 7001: { id: 7001, url: "https://example.test/", title: "Example" } },
    contentToolResponses: {
      yunti_scroll: () => {
        throw new Error("Timed out probing content script for tabId 7001")
      },
    },
  })
  try {
    const session = {
      browserSessionId: "yunti-page-7001-local",
      kind: "page",
      tabId: 7001,
      userId: "local",
      url: "https://example.test/",
    }
    harness.sessionsByTab.set(7001, session)
    await harness.dispatcher.executeToolRequest(7001, session, {
      id: "request-timeout",
      tool: "yunti_scroll",
      arguments: { deltaY: 400 },
      route: { tabId: 7001 },
    })
    const posted = harness.posted.at(-1)
    assert.equal(posted.ok, false)
    assert.equal(posted.failure.code, "EXTENSION_TOOL_TIMEOUT")
    assert.equal(posted.failure.resultUncertain, true)
    assert.equal(posted.failure.retryBudget, 0)
    assert.equal(posted.failure.recoveryAction, "verify_state_before_retry")
    assert.match(posted.failure.nextStepHint, /may or may not have applied/)
  } finally {
    harness.restore()
  }
})

test("a missing content-script route reports a recoverable structured failure", async () => {
  const harness = createDispatcherHarness({
    tabsById: { 8001: { id: 8001, url: "https://example.test/", title: "Example" } },
    contentToolResponses: {
      yunti_scroll: () => {
        throw new Error("Could not establish connection. Receiving end does not exist.")
      },
    },
  })
  try {
    const session = {
      browserSessionId: "yunti-page-8001-local",
      kind: "page",
      tabId: 8001,
      userId: "local",
      url: "https://example.test/",
    }
    harness.sessionsByTab.set(8001, session)
    await harness.dispatcher.executeToolRequest(8001, session, {
      id: "request-no-receiver",
      tool: "yunti_scroll",
      arguments: { deltaY: 400 },
      route: { tabId: 8001 },
    })

    const posted = harness.posted.at(-1)
    assert.equal(posted.ok, false)
    assert.equal(posted.failure.code, "CONTENT_SCRIPT_UNAVAILABLE")
    assert.equal(posted.failure.recoverable, true)
    assert.equal(posted.failure.recoveryHint.nextAction, "yunti_list_browser_targets")
    assert.match(posted.failure.nextStepHint, /recovers content-script routes on demand/i)
  } finally {
    harness.restore()
  }
})
 
// --- Snapshot uid actionability (P2) ---

test("take_snapshot resolves viewport rects so snapshot uids can drive actions", async () => {
  const harness = createDispatcherHarness({
    cdpResponses: [
      {
        nodes: [
          {
            role: { value: "button" },
            name: { value: "Save" },
            backendDOMNodeId: 41,
            properties: [],
          },
          {
            role: { value: "textbox" },
            name: { value: "Name" },
            backendDOMNodeId: 42,
            properties: [],
          },
        ],
      },
      { result: { value: JSON.stringify({ x: 0, y: 120 }) } },
      { model: { border: [10, 240, 110, 240, 110, 280, 10, 280] } },
      { model: { border: [200, 240, 320, 240, 320, 272, 200, 272] } },
      {},
      { result: { value: JSON.stringify({ x: 0, y: 120 }) } },
      { model: { border: [10, 240, 110, 240, 110, 280, 10, 280] } },
    ],
  })
  try {
    const session = {
      browserSessionId: "yunti-page-9001-local",
      kind: "page",
      tabId: 9001,
      userId: "local",
      url: "https://example.test/",
    }
    harness.sessionsByTab.set(9001, session)

    const snapshot = await harness.dispatcher.executeToolRequest(9001, session, {
      id: "request-snapshot",
      tool: "yunti_take_snapshot",
      arguments: {},
      route: { tabId: 9001 },
    })
    assert.equal(snapshot, undefined)

    const posted = harness.posted.at(-1)
    assert.equal(posted.ok, true)
    const elements = posted.result.elements
    assert.equal(elements.length, 2)
    // Document-space y (240) minus scrollY (120) => viewport y 120.
    assert.deepEqual(elements[0].rect, { x: 10, y: 120, width: 100, height: 40 })
    assert.deepEqual(elements[1].rect, { x: 200, y: 120, width: 120, height: 32 })
    assert.equal(
      harness.cdpCommands.filter((command) => command.method === "DOM.getBoxModel").length,
      2
    )

    // Now a click by a snapshot uid must dispatch instead of failing with
    // UID_COORDINATES_UNAVAILABLE.
    const clickSession = { ...session }
    await harness.dispatcher.executeToolRequest(9001, clickSession, {
      id: "request-snapshot-click",
      tool: "yunti_click",
      arguments: { uid: elements[0].uid },
      route: { tabId: 9001 },
    })
    const clickPost = harness.posted.at(-1)
    assert.equal(clickPost.ok, true)
    assert.equal(clickPost.result.ok, true)
    assert.equal(clickPost.result.uid, elements[0].uid)
    assert.equal(clickPost.result.x, 60)
    assert.equal(clickPost.result.y, 140)
    assert.equal(
      harness.sentMessages.at(-1).message.arguments.x,
      60
    )
  } finally {
    harness.restore()
  }
})

test("snapshot nodes without a layout box keep no rect and fail cleanly on use", async () => {
  const harness = createDispatcherHarness({
    cdpResponses: [
      {
        nodes: [
          {
            role: { value: "button" },
            name: { value: "Detached" },
            backendDOMNodeId: 77,
            properties: [],
          },
        ],
      },
      { result: { value: JSON.stringify({ x: 0, y: 0 }) } },
      { error: { message: "Could not compute box model." } },
    ],
  })
  try {
    const session = {
      browserSessionId: "yunti-page-9002-local",
      kind: "page",
      tabId: 9002,
      userId: "local",
      url: "https://example.test/",
    }
    harness.sessionsByTab.set(9002, session)

    await harness.dispatcher.executeToolRequest(9002, session, {
      id: "request-snapshot-boxless",
      tool: "yunti_take_snapshot",
      arguments: {},
      route: { tabId: 9002 },
    })
    const posted = harness.posted.at(-1)
    assert.equal(posted.ok, true)
    assert.equal(posted.result.elements[0].rect, undefined)

    await harness.dispatcher.executeToolRequest(9002, session, {
      id: "request-boxless-click",
      tool: "yunti_click",
      arguments: { uid: posted.result.elements[0].uid },
      route: { tabId: 9002 },
    })
    const clickPost = harness.posted.at(-1)
    assert.equal(clickPost.ok, true)
    assert.equal(clickPost.result.ok, false)
    assert.equal(clickPost.result.code, "UID_COORDINATES_UNAVAILABLE")
    assert.equal(clickPost.result.recoverable, true)
  } finally {
    harness.restore()
  }
})
