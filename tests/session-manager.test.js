import test from "node:test"
import assert from "node:assert/strict"
import { createSessionManager as createRuntimeSessionManager } from "../extension/session-manager.js"
import { invalidateSettingsCache } from "../extension/settings.js"

const testManagers = new Set()

function createSessionManager(options) {
  const manager = createRuntimeSessionManager(options)
  testManagers.add(manager)
  return manager
}

function installChromeMock(options = {}) {
  const tabs = options.tabs || []
  const messages = []
  const scripts = []
  const styles = []
  const requests = []
  const stored = { ...(options.storage || {}) }
  const session = { ...(options.sessionStorage || {}) }
  let platformInfoCalls = 0
  const reachableTabs = new Set(options.reachableTabs || [])
  const hangingTabs = new Set(options.hangingTabs || [])
  const pollEvents = [...(options.pollEvents || [])]
  const hangingInjectionTabs = new Set(options.hangingInjectionTabs || [])
  const updatedTabs = []
  const previousChrome = globalThis.chrome
  const previousFetch = globalThis.fetch
  // The settings snapshot is cached per service worker; drop it so each mocked
  // test starts from its own storage instead of a previous test's snapshot.
  invalidateSettingsCache()
  globalThis.fetch = async (url, init = {}) => {
    requests.push({
      url: String(url),
      method: init.method || "GET",
      body: init.body ? JSON.parse(init.body) : null,
    })
    if (String(url).includes("/extension/poll")) {
      if (pollEvents.length > 0) {
        const event = pollEvents.shift()
        return {
          ok: true,
          json: async () => event,
        }
      }
      return new Promise((resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
          once: true,
        })
      })
    }
    return {
      ok: true,
      json: async () => ({ ok: true }),
    }
  }
  globalThis.chrome = {
    runtime: {
      getManifest: () => ({ version: "0.2.4" }),
      getPlatformInfo: async () => {
        platformInfoCalls += 1
        return { os: "win" }
      },
    },
    storage: {
      local: {
        get: async () => ({
          bridgeUrl: "http://127.0.0.1:48887",
          bridgeToken: "",
          localUserName: "local",
          localUserId: "local",
          platformMatches: ["*"],
          ...stored,
        }),
        set: async (patch) => {
          Object.assign(stored, patch)
        },
      },
      session: {
        get: async (keys) => {
          if (keys == null) return { ...session }
          const list = Array.isArray(keys) ? keys : [keys]
          const out = {}
          for (const key of list) {
            if (Object.prototype.hasOwnProperty.call(session, key)) out[key] = session[key]
          }
          return out
        },
        set: async (patch) => {
          Object.assign(session, patch)
        },
        remove: async (keys) => {
          for (const key of Array.isArray(keys) ? keys : [keys]) delete session[key]
        },
      },
    },
    tabs: {
      query: async (query = {}) => {
        if (query.active) {
          return tabs.filter(
            (tab) => tab.active && (!query.windowId || tab.windowId === query.windowId)
          )
        }
        return tabs
      },
      get: async (tabId) => {
        const tab = tabs.find((item) => item.id === tabId)
        if (!tab) throw new Error(`No tab ${tabId}`)
        return tab
      },
      sendMessage: async (tabId, message) => {
        messages.push({ tabId, message })
        if (hangingTabs.has(tabId)) return new Promise(() => {})
        if (!reachableTabs.has(tabId)) throw new Error("Could not establish connection")
        return { ok: true }
      },
      update: async (tabId, patch) => {
        updatedTabs.push({ tabId, patch })
        if (patch.active) {
          const target = tabs.find((tab) => tab.id === tabId)
          for (const tab of tabs) {
            if (target && tab.windowId === target.windowId) tab.active = tab.id === tabId
          }
        }
        return tabs.find((tab) => tab.id === tabId) || null
      },
    },
    scripting: {
      insertCSS: async (details) => {
        styles.push(details)
        if (hangingInjectionTabs.has(details.target.tabId)) {
          hangingInjectionTabs.delete(details.target.tabId)
          return new Promise(() => {})
        }
      },
      executeScript: async (details) => {
        scripts.push(details)
      },
    },
  }
  return {
    messages,
    requests,
    scripts,
    session,
    stored,
    styles,
    updatedTabs,
    platformInfoCalls: () => platformInfoCalls,
    restore() {
      for (const manager of testManagers) manager.stop()
      testManagers.clear()
      globalThis.chrome = previousChrome
      globalThis.fetch = previousFetch
      invalidateSettingsCache()
    },
  }
}

test("ensureAllTabsRegistered injects content scripts into existing http pages", async () => {
  const mock = installChromeMock({
    tabs: [
      { id: 1, url: "https://example.test/", title: "Example", windowId: 1 },
      { id: 2, url: "chrome://extensions/", title: "Extensions", windowId: 1 },
    ],
  })
  try {
    const manager = createSessionManager()
    const result = await manager.ensureAllTabsRegistered({ reason: "test" })

    assert.equal(result.checked, 2)
    assert.equal(result.recovered, 1)
    assert.equal(result.skipped, 1)
    assert.deepEqual(mock.styles.map((item) => item.files), [["content.css"]])
    assert.deepEqual(mock.scripts.map((item) => item.files), [
      ["dom-observer.js"],
      ["content.js"],
    ])
    assert.equal(mock.messages.filter((item) => item.tabId === 1).length, 2)
  } finally {
    mock.restore()
  }
})

test("content script probe timeout recovers an Edge tab whose sendMessage never settles", async () => {
  const mock = installChromeMock({
    hangingTabs: [8],
    tabs: [{ id: 8, url: "https://example.test/edge", title: "Edge", windowId: 1 }],
  })
  try {
    const manager = createSessionManager({ contentScriptProbeTimeoutMs: 10 })
    const result = await manager.ensureTabRegistered(8, { reason: "edge_probe_timeout" })

    assert.equal(result.ok, true)
    assert.equal(result.injected, true)
    assert.deepEqual(mock.scripts.map((item) => item.files), [
      ["dom-observer.js"],
      ["content.js"],
    ])
  } finally {
    mock.restore()
  }
})

test("sleeping Edge tab is temporarily activated when background injection stalls", async () => {
  const mock = installChromeMock({
    hangingInjectionTabs: [8],
    tabs: [
      { id: 7, active: true, url: "https://example.test/active", windowId: 1 },
      { id: 8, active: false, url: "https://example.test/sleeping", windowId: 1 },
    ],
  })
  try {
    const manager = createSessionManager({ contentScriptInjectionTimeoutMs: 10 })
    const result = await manager.ensureTabRegistered(8, { reason: "edge_sleeping_tab" })

    assert.equal(result.ok, true)
    assert.equal(result.injected, true)
    assert.deepEqual(mock.updatedTabs, [
      { tabId: 8, patch: { active: true } },
      { tabId: 7, patch: { active: true } },
    ])
    assert.equal(mock.scripts.length, 2)
  } finally {
    mock.restore()
  }
})

test("registerBrowserController maintains a browser-level route without a tab", async () => {
  const mock = installChromeMock()
  try {
    const manager = createSessionManager()
    const result = await manager.registerBrowserController("test")

    assert.equal(result.ok, true)
    assert.equal(result.session.kind, "browser_controller")
    assert.equal(result.session.tabId, null)
    assert.equal(result.session.windowId, null)
    assert.ok(result.session.browserSessionId.startsWith("yunti-browser-"))
    assert.equal(mock.stored.browserControllerId, result.session.browserSessionId)
    await new Promise((resolve) => setImmediate(resolve))

    const registerRequests = mock.requests.filter((request) =>
      request.url.endsWith("/sessions/register")
    )
    assert.ok(registerRequests.length >= 1)
    assert.equal(registerRequests[0].body.kind, "browser_controller")
    assert.equal(registerRequests[0].body.tabId, null)
    assert.equal(registerRequests[0].body.capabilities.singleControllerTransport, true)
    assert.deepEqual(registerRequests[0].body.liveTabIds, [])
    assert.ok(
      mock.requests.some((request) =>
        request.url.includes("/extension/poll?browserSessionId=")
      )
    )
  } finally {
    mock.restore()
  }
})

test("concurrent controller recovery creates one controller id and one poll loop", async () => {
  const mock = installChromeMock()
  try {
    const manager = createSessionManager()
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, index) => manager.registerBrowserController(`race_${index}`))
    )
    await new Promise((resolve) => setImmediate(resolve))

    assert.equal(new Set(results.map((result) => result.session.browserSessionId)).size, 1)
    assert.equal(
      new Set(
        mock.requests
          .filter((request) => request.url.includes("/extension/poll"))
          .map((request) => request.url)
      ).size,
      1
    )
    assert.equal(
      mock.requests.filter((request) => request.url.includes("/extension/poll")).length,
      1
    )
  } finally {
    mock.restore()
  }
})

test("controller polling continues while a browser tool is still executing", async () => {
  const mock = installChromeMock({
    pollEvents: [{ type: "tool_request", id: "edge-hang", tool: "yunti_observe_page" }],
  })
  try {
    const manager = createSessionManager({ controllerToolTimeoutMs: 10 })
    manager.setToolRequestHandler(() => new Promise(() => {}))
    await manager.registerBrowserController("edge_tool_hang")
    await new Promise((resolve) => setTimeout(resolve, 200))

    assert.ok(
      mock.requests.filter((request) => request.url.includes("/extension/poll")).length >= 2
    )
    const timeoutResult = mock.requests.find(
      (request) => request.url.endsWith("/extension/result") && request.body.requestId === "edge-hang"
    )
    assert.equal(timeoutResult?.body.ok, false)
    assert.match(timeoutResult?.body.error || "", /timed out inside the extension/)
  } finally {
    mock.restore()
  }
})

test("yunti_new_page gets a watchdog that covers its internal registration wait", async () => {
  const mock = installChromeMock({
    pollEvents: [{ type: "tool_request", id: "new-page-slow", tool: "yunti_new_page" }],
  })
  try {
    const manager = createSessionManager({
      controllerToolTimeoutMs: 400,
      controllerToolWatchdogMs: 100,
    })
    manager.setToolRequestHandler(async (_tabId, session, event) => {
      await new Promise((resolve) => setTimeout(resolve, 250))
      await fetch("http://127.0.0.1:48887/extension/result", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          browserSessionId: session.browserSessionId,
          requestId: event.id,
          ok: true,
          result: { created: true, ready: false },
        }),
      })
      return { created: true, ready: false }
    })
    await manager.registerBrowserController("new_page_watchdog")
    await new Promise((resolve) => setTimeout(resolve, 600))

    const results = mock.requests.filter((request) => request.url.endsWith("/extension/result"))
    assert.equal(results.length, 1)
    assert.equal(results[0].body.requestId, "new-page-slow")
    assert.equal(results[0].body.ok, true)
  } finally {
    mock.restore()
  }
})

test("a restarted service worker reports a persisted in-flight tool as uncertain", async () => {
  const mock = installChromeMock({
    sessionStorage: {
      yuntiInflightTools: {
        "restart-1": {
          requestId: "restart-1",
          tool: "yunti_evaluate_script",
          browserSessionId: "yunti-page-restart",
          queuedAt: "2026-12-04T08:00:00.000Z",
        },
      },
    },
  })
  try {
    const manager = createSessionManager()
    const result = await manager.recoverInterruptedTools()
    assert.equal(result.recovered, 1)
    const posted = mock.requests.find((request) => request.url.endsWith("/extension/result"))
    assert.equal(posted.body.requestId, "restart-1")
    assert.equal(posted.body.ok, false)
    assert.equal(posted.body.failure.code, "EXTENSION_RESTARTED_DURING_TOOL")
    assert.equal(posted.body.failure.resultUncertain, true)
    assert.deepEqual(mock.session.yuntiInflightTools, {})
  } finally {
    mock.restore()
  }
})

test("an executing tool stays persisted until its result settles", async () => {
  let release
  const mock = installChromeMock({
    pollEvents: [{ type: "tool_request", id: "inflight-1", tool: "yunti_evaluate_script", route: { tabId: 1 } }],
  })
  try {
    const manager = createSessionManager()
    manager.setToolRequestHandler(async () => {
      await new Promise((resolve) => {
        release = resolve
      })
      return { value: 1 }
    })
    await manager.registerBrowserController("inflight")
    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.equal(mock.session.yuntiInflightTools?.["inflight-1"]?.tool, "yunti_evaluate_script")
    release()
    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.equal(mock.session.yuntiInflightTools?.["inflight-1"], undefined)
  } finally {
    mock.restore()
  }
})

test("an executing tool keeps the service worker awake and stops when idle", async () => {
  let release
  const mock = installChromeMock({
    pollEvents: [{ type: "tool_request", id: "keepalive-1", tool: "yunti_evaluate_script", route: { tabId: 1 } }],
  })
  try {
    const manager = createSessionManager({ swKeepaliveIntervalMs: 20 })
    manager.setToolRequestHandler(async () => {
      await new Promise((resolve) => {
        release = resolve
      })
      return { value: 1 }
    })
    await manager.registerBrowserController("keepalive")
    await new Promise((resolve) => setTimeout(resolve, 200))
    const during = mock.platformInfoCalls()
    assert.ok(during >= 1, `expected keepalive calls while executing, got ${during}`)
    release()
    await new Promise((resolve) => setTimeout(resolve, 100))
    const afterStop = mock.platformInfoCalls()
    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.equal(mock.platformInfoCalls(), afterStop)
  } finally {
    mock.restore()
  }
})

test("a declared wait receives its budget even when the generic watchdog is shorter", async () => {
  const mock = installChromeMock({ pollEvents: [{ type: "tool_request", id: "long-wait", tool: "yunti_wait_for", arguments: { text: "ready", timeoutMs: 100 }, route: { tabId: 1 }, deadlineAt: Date.now() + 2000 }] })
  try {
    const manager = createSessionManager({ controllerToolWatchdogMs: 5, controllerToolTimeoutMs: 2000 })
    let completed = false
    manager.setToolRequestHandler(async () => { await new Promise(resolve => setTimeout(resolve, 35)); completed = true })
    await manager.registerBrowserController("declared_wait")
    await new Promise(resolve => setTimeout(resolve, 65))
    assert.equal(completed, true)
    assert.equal(mock.requests.filter(r => r.url.endsWith("/extension/result")).length, 0)
  } finally { mock.restore() }
})

test("controller tool queue serializes per page instead of blocking other tabs", async () => {
  const started = []
  const finished = []
  const mock = installChromeMock({
    pollEvents: [
      {
        type: "tool_request",
        id: "wait-a",
        tool: "yunti_wait_for",
        route: { tabId: 1 },
        deadlineAt: Date.now() + 5000,
      },
      {
        type: "tool_request",
        id: "click-b",
        tool: "yunti_click",
        route: { tabId: 2 },
        deadlineAt: Date.now() + 5000,
      },
      {
        type: "tool_request",
        id: "click-a",
        tool: "yunti_click",
        route: { tabId: 1 },
        deadlineAt: Date.now() + 5000,
      },
    ],
  })
  try {
    const manager = createSessionManager({ controllerToolTimeoutMs: 5000 })
    manager.setToolRequestHandler(async (_tabId, _session, event) => {
      started.push(event.id)
      if (event.id === "wait-a") await new Promise((resolve) => setTimeout(resolve, 60))
      finished.push(event.id)
    })
    await manager.registerBrowserController("per_page_queue")
    await new Promise((resolve) => setTimeout(resolve, 160))

    assert.ok(
      finished.indexOf("click-b") < finished.indexOf("wait-a"),
      `page B work must finish while page A waits, got finished=${finished.join(",")}`
    )
    assert.ok(
      started.indexOf("click-a") > started.indexOf("wait-a"),
      `same-page work must stay ordered, got started=${started.join(",")}`
    )
    assert.ok(
      finished.indexOf("click-a") > finished.indexOf("wait-a"),
      `same-page work must not overtake the wait, got finished=${finished.join(",")}`
    )
    assert.equal(finished.at(-1), "click-a")
  } finally {
    mock.restore()
  }
})

test("controller tool queue keeps unresolved page work exclusive against tab work", async () => {
  const started = []
  const finished = []
  const mock = installChromeMock({
    pollEvents: [
      {
        type: "tool_request",
        id: "wait-a",
        tool: "yunti_wait_for",
        route: { tabId: 1 },
        deadlineAt: Date.now() + 5000,
      },
      {
        type: "tool_request",
        id: "observe-unresolved",
        tool: "yunti_observe_page",
        route: {},
        deadlineAt: Date.now() + 5000,
      },
      {
        type: "tool_request",
        id: "click-b",
        tool: "yunti_click",
        route: { tabId: 2 },
        deadlineAt: Date.now() + 5000,
      },
    ],
  })
  try {
    const manager = createSessionManager({ controllerToolTimeoutMs: 5000 })
    manager.setToolRequestHandler(async (_tabId, _session, event) => {
      started.push(event.id)
      if (event.id === "wait-a") await new Promise((resolve) => setTimeout(resolve, 60))
      finished.push(event.id)
    })
    await manager.registerBrowserController("exclusive_lane")
    await new Promise((resolve) => setTimeout(resolve, 200))

    assert.deepEqual(started, ["wait-a", "observe-unresolved", "click-b"], `started=${started.join(",")}`)
    assert.ok(
      finished.indexOf("wait-a") < finished.indexOf("observe-unresolved"),
      `unresolved page work must wait for in-flight tab work, got finished=${finished.join(",")}`
    )
    assert.ok(
      finished.indexOf("observe-unresolved") < finished.indexOf("click-b"),
      `later tab work must wait for unresolved page work, got finished=${finished.join(",")}`
    )
  } finally {
    mock.restore()
  }
})

test("controller drops a browser request whose bridge deadline has expired", async () => {
  const mock = installChromeMock({
    pollEvents: [{
      type: "tool_request",
      id: "expired-controller-request",
      tool: "yunti_click",
      deadlineAt: Date.now() - 1,
    }],
  })
  try {
    const manager = createSessionManager()
    manager.setToolRequestHandler(async () => {
      throw new Error("handler should not run for an expired request")
    })
    await manager.registerBrowserController("expired_request")
    await new Promise((resolve) => setImmediate(resolve))
    const result = mock.requests.find((request) =>
      request.url.endsWith("/extension/result") && request.body.requestId === "expired-controller-request"
    )
    assert.equal(result?.body.ok, false)
    assert.match(result?.body.error || "", /timed out before execution/i)
  } finally {
    mock.restore()
  }
})

test("controller recovery replaces a poller that stopped making progress", async () => {
  const mock = installChromeMock()
  try {
    const manager = createSessionManager({ controllerPollStallTimeoutMs: 10 })
    await manager.registerBrowserController("initial")
    await new Promise((resolve) => setTimeout(resolve, 15))
    await manager.registerBrowserController("watchdog")
    await new Promise((resolve) => setImmediate(resolve))

    assert.equal(
      mock.requests.filter((request) => request.url.includes("/extension/poll")).length,
      2
    )
  } finally {
    mock.restore()
  }
})

test("page sessions use stable ids and do not create per-tab long polls", async () => {
  const tabs = Array.from({ length: 30 }, (_, index) => ({
    id: index + 1,
    active: index === 0,
    url: `https://example.test/page-${index + 1}`,
    title: `Page ${index + 1}`,
    windowId: 1,
  }))
  const mock = installChromeMock({
    tabs,
    storage: { browserControllerId: "yunti-browser-stable-controller" },
  })
  try {
    const manager = createSessionManager()
    const firstRegistrations = []
    for (const tab of tabs) {
      firstRegistrations.push(await manager.handleMessage({
        type: "yunti_content_ready",
        page: { url: tab.url, title: tab.title },
      }, { tab }))
    }

    assert.equal(firstRegistrations.length, 30)
    assert.equal(firstRegistrations[0].session.browserSessionId, "yunti-page-1-stable-controller")
    assert.equal(firstRegistrations[29].session.browserSessionId, "yunti-page-30-stable-controller")
    assert.equal(
      mock.requests.filter((request) => request.url.includes("/extension/poll")).length,
      1
    )

    const restartedManager = createSessionManager()
    const restarted = await restartedManager.handleMessage({
      type: "yunti_content_ready",
      page: { url: tabs[0].url, title: tabs[0].title },
    }, { tab: tabs[0] })
    assert.equal(restarted.session.browserSessionId, firstRegistrations[0].session.browserSessionId)
  } finally {
    mock.restore()
  }
})

test("registerBrowserController restarts polling when bridge URL changes", async () => {
  const mock = installChromeMock()
  try {
    const manager = createSessionManager()
    await manager.registerBrowserController("initial")
    await new Promise((resolve) => setImmediate(resolve))

    await globalThis.chrome.storage.local.set({ bridgeUrl: "http://127.0.0.1:49999" })
    await manager.registerBrowserController("bridge_changed")
    await new Promise((resolve) => setImmediate(resolve))

    assert.ok(
      mock.requests.some((request) =>
        request.url.startsWith("http://127.0.0.1:48887/extension/poll?")
      )
    )
    assert.ok(
      mock.requests.some((request) =>
        request.url.startsWith("http://127.0.0.1:49999/extension/poll?")
      )
    )
  } finally {
    mock.restore()
  }
})

test("ensureAllTabsRegistered does not inject when content script answers", async () => {
  const mock = installChromeMock({
    reachableTabs: [1],
    tabs: [{ id: 1, url: "https://example.test/", title: "Example", windowId: 1 }],
  })
  try {
    const manager = createSessionManager()
    const result = await manager.ensureAllTabsRegistered({ reason: "test" })

    assert.equal(result.checked, 1)
    assert.equal(result.recovered, 1)
    assert.equal(mock.styles.length, 0)
    assert.equal(mock.scripts.length, 0)
    assert.equal(mock.messages.length, 1)
  } finally {
    mock.restore()
  }
})

test("refreshActiveTab falls back to injection when active tab is not registered", async () => {
  const mock = installChromeMock({
    tabs: [{ id: 7, active: true, url: "https://example.test/", title: "Example", windowId: 1 }],
  })
  try {
    const manager = createSessionManager()
    const state = await manager.handleMessage({ type: "yunti_panel_refresh_active" }, {})

    assert.equal(state.ok, true)
    assert.equal(state.activeTab.id, 7)
    assert.deepEqual(mock.scripts.map((item) => item.files), [
      ["dom-observer.js"],
      ["content.js"],
    ])
  } finally {
    mock.restore()
  }
})
 
// --- Stable page handle identity ---

test("page handles are stable for a live tab and change when its id is reused", async () => {
  const stored = {}
  const tabs = [
    { id: 500, url: "https://example.test/", title: "Example", windowId: 1, active: true },
  ]
  const mock = installChromeMock({ tabs, storage: stored })
  try {
    const manager = createSessionManager()
    const controllerId = "yunti-browser-controller-abc"

    const firstGeneration = await manager.ensureTabGeneration(500)
    assert.equal(firstGeneration, 1)
    assert.equal(manager.pageHandleFor(500, controllerId), "yunti-tab-controller-abc-500-1")

    // A plain re-registration (navigation, reload, reinjection) must not change
    // the handle.
    const repeatGeneration = await manager.ensureTabGeneration(500)
    assert.equal(repeatGeneration, 1)
    assert.equal(manager.pageHandleFor(500, controllerId), "yunti-tab-controller-abc-500-1")

    // Closing the tab records it, and a later reuse of numeric id 500 gets a new
    // generation so the old handle can never be rebound.
    await manager.forgetTab(500, "tab_removed")
    const reusedGeneration = await manager.ensureTabGeneration(500)
    assert.equal(reusedGeneration, 2)
    assert.equal(manager.pageHandleFor(500, controllerId), "yunti-tab-controller-abc-500-2")
    assert.notEqual(
      manager.pageHandleFor(500, controllerId),
      "yunti-tab-controller-abc-500-1"
    )

    // The generation table survives a worker suspension via chrome.storage.
    const restored = createSessionManager()
    assert.equal(await restored.ensureTabGeneration(500), 2)
    assert.equal(restored.pageHandleFor(500, controllerId), "yunti-tab-controller-abc-500-2")
  } finally {
    mock.restore()
  }
})

test("controller heartbeats advertise a handle for every live tab", async () => {
  const mock = installChromeMock({
    tabs: [
      { id: 700, url: "https://example.test/a", title: "A", windowId: 1, active: true },
      { id: 701, url: "https://example.test/b", title: "B", windowId: 1, active: false },
    ],
  })
  const manager = createSessionManager()
  try {
    await manager.registerBrowserController("test")

    const handles = await manager.tabHandlesForTabs([700, 701], "yunti-browser-xyz")
    assert.equal(Object.keys(handles).length, 2)
    assert.match(handles["700"], /^yunti-tab-xyz-700-\d+$/)
    assert.match(handles["701"], /^yunti-tab-xyz-701-\d+$/)
    assert.notEqual(handles["700"], handles["701"])

    const registered = mock.requests.find(
      (request) => request.url.endsWith("/sessions/register") && request.body?.kind === "browser_controller"
    )
    assert.ok(registered)
    assert.equal(registered.body.capabilities.stablePageHandle, true)
    assert.equal(typeof registered.body.tabHandles, "object")
  } finally {
    manager.stopControllerPolling()
    mock.restore()
  }
})
