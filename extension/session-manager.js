import {
  DEFAULT_BRIDGE_URL,
  bridgeHeaders,
  getSettings,
  invalidateSettingsCache,
  isPlatformUrl,
  normalizeBaseUrl,
  normalizeBridgeToken,
  normalizePlatformMatches,
  platformLabelForUrl,
} from "./settings.js"
import { createSessionStore } from "./session-store.js"
import { createOperationDiagnostics, DIAGNOSTICS_VERSION } from "./operation-diagnostics.js"

const DEFAULT_CONTENT_SCRIPT_PROBE_TIMEOUT_MS = 1500
const DEFAULT_CONTENT_SCRIPT_INJECTION_TIMEOUT_MS = 3000
const DEFAULT_CONTROLLER_TOOL_TIMEOUT_MS = 25_000
// MV3 service workers are terminated after 30s without an extension API call.
// Keep the worker alive while a tool is executing; if Chrome still terminates
// it, the persisted in-flight record lets the next worker answer the bridge.
const DEFAULT_SW_KEEPALIVE_INTERVAL_MS = 20_000
const INFLIGHT_TOOLS_STORAGE_KEY = "yuntiInflightTools"
// new_page waits up to 10s for the new tab's content runtime, after Chrome has
// already spent time creating the tab and injecting scripts. Keep its watchdog
// above that internal wait so a slow page reports ready:false instead of being
// killed by the generic 12s watchdog.
const NEW_PAGE_TOOL_WATCHDOG_MS = 20_000
const DEFAULT_CONTROLLER_POLL_STALL_TIMEOUT_MS = 45_000
// Re-register the controller on every Nth poll instead of every poll. Each
// registration costs a chrome.tabs.query + a bridge round trip + a hub session
// sweep, and the bridge TTL (90s) is far larger than the poll cycle, so a
// 5-cycle cadence keeps the heartbeat comfortably fresh while removing one
// network round trip from the critical path of most tool calls.
const DEFAULT_CONTROLLER_REGISTER_INTERVAL = 5
export const EXTENSION_PROTOCOL_VERSION = 1

export function createSessionManager(options = {}) {
  const contentScriptProbeTimeoutMs = normalizeTimeout(
    options.contentScriptProbeTimeoutMs,
    DEFAULT_CONTENT_SCRIPT_PROBE_TIMEOUT_MS
  )
  const contentScriptInjectionTimeoutMs = normalizeTimeout(
    options.contentScriptInjectionTimeoutMs,
    DEFAULT_CONTENT_SCRIPT_INJECTION_TIMEOUT_MS
  )
  const controllerToolTimeoutMs = normalizeTimeout(
    options.controllerToolTimeoutMs,
    DEFAULT_CONTROLLER_TOOL_TIMEOUT_MS
  )
  const swKeepaliveIntervalMs = normalizeTimeout(
    options.swKeepaliveIntervalMs,
    DEFAULT_SW_KEEPALIVE_INTERVAL_MS
  )
  const controllerPollStallTimeoutMs = normalizeTimeout(
    options.controllerPollStallTimeoutMs,
    DEFAULT_CONTROLLER_POLL_STALL_TIMEOUT_MS
  )
  const controllerRegisterInterval = Math.max(
    1,
    Number(options.controllerRegisterInterval) || DEFAULT_CONTROLLER_REGISTER_INTERVAL
  )
  // Per-operation watchdog: the longest a single browser tool may hold its lane
  // before the queue is allowed to move on. Kept below controllerToolTimeoutMs
  // so the agent gets a bounded, structured answer instead of a bare timeout.
  const controllerToolWatchdogMs = normalizeTimeout(
    options.controllerToolWatchdogMs,
    12_000
  )
  // If a request has already waited this long behind an unfinished operation,
  // answer immediately with YUNTI_TAB_BUSY instead of queueing another timeout.
  const controllerToolQueueWaitTimeoutMs = normalizeTimeout(
    options.controllerToolQueueWaitTimeoutMs,
    Math.max(2_000, Math.min(8_000, Math.round(controllerToolTimeoutMs / 3)))
  )
  // Session store owns isolated windows and borrow bookkeeping. Load it in the
  // background so a restarted service worker reconciles its journal before the
  // first page registration tries to attribute a tab to a session.
  const sessionStore = options.sessionStore || createSessionStore({ chromeApi: chrome })
  void sessionStore.load().catch(() => null)
  const sessionsByTab = new Map()
  // Timestamp of the last trusted human input per tab. Cooperation is a hard
  // guard, not a suggestion: a write that races the person using the page is
  // rejected so the agent can re-observe instead of fighting them.
  const humanInputByTab = new Map()
  // CDP-dispatched input produces trusted DOM events. While the extension is
  // performing an agent action, those events must not be mistaken for a person.
  const agentInputUntilByTab = new Map()
  const pendingTabRecovery = new Map()
  const lastInjectionAtByTab = new Map()
  let controllerPoller = null
  let controllerPollerRoute = ""
  let controllerPollerLastProgressAt = 0
  const tabToolQueues = new Map()
  const activeToolOperations = new Set()
  const operationDiagnostics = createOperationDiagnostics()
  let exclusiveToolLane = Promise.resolve()
  let browserToolLane = Promise.resolve()
  let controllerSession = null
  let browserControllerIdPromise = null
  let cachedPlatformMatches = null
  let toolRequestHandler = null
  let captureDiagnosticsProvider = null
  let stopped = false
  let swKeepaliveTimer = null

  function getPlatformMatches() {
    return cachedPlatformMatches
  }

  function setCaptureDiagnosticsProvider(provider) {
    captureDiagnosticsProvider = typeof provider === "function" ? provider : null
  }

  function getCaptureDiagnostics() {
    if (!captureDiagnosticsProvider) return null
    try {
      const value = captureDiagnosticsProvider()
      return value && typeof value === "object" ? value : null
    } catch {
      return null
    }
  }

  function setToolRequestHandler(handler) {
    toolRequestHandler = typeof handler === "function" ? handler : null
  }

  // In-flight tool bookkeeping lives in session storage so a restarted MV3
  // service worker can answer the bridge with a structured failure instead of
  // leaving the caller to wait out its full timeout.
  function inflightStorageArea() {
    return chrome.storage?.session || null
  }

  async function readInflightTools() {
    const area = inflightStorageArea()
    if (!area?.get) return {}
    const stored = await area.get([INFLIGHT_TOOLS_STORAGE_KEY])
    const value = stored?.[INFLIGHT_TOOLS_STORAGE_KEY]
    return value && typeof value === "object" && !Array.isArray(value) ? value : {}
  }

  async function writeInflightTools(map) {
    const area = inflightStorageArea()
    if (!area?.set) return
    await area.set({ [INFLIGHT_TOOLS_STORAGE_KEY]: map })
  }

  // Persist and clear can race when several tabs execute concurrently. Serialize
  // read-modify-write mutations so one tool's entry cannot be lost by another.
  let inflightMutation = Promise.resolve()
  function mutateInflightTools(mutator) {
    const run = inflightMutation.then(async () => {
      const map = await readInflightTools()
      mutator(map)
      await writeInflightTools(map)
    })
    inflightMutation = run.catch(() => {})
    return run.catch(() => {})
  }

  async function persistInflightTool(session, event) {
    await mutateInflightTools((map) => {
      map[String(event.id)] = {
        requestId: String(event.id),
        tool: String(event.tool || "unknown"),
        browserSessionId: String(session.browserSessionId || ""),
        queuedAt: new Date().toISOString(),
      }
    })
  }

  async function clearInflightTool(requestId) {
    await mutateInflightTools((map) => {
      delete map[String(requestId)]
    })
  }

  async function recoverInterruptedTools() {
    await inflightMutation.catch(() => {})
    const map = await readInflightTools().catch(() => ({}))
    const entries = Object.values(map).filter((entry) => entry && entry.requestId)
    if (!entries.length) return { recovered: 0 }
    // Clear before posting so a second recovery pass cannot duplicate results.
    await writeInflightTools({}).catch(() => {})
    for (const entry of entries) {
      const message =
        `EXTENSION_RESTARTED_DURING_TOOL: the extension service worker restarted while ${entry.tool || "a browser tool"} was executing. ` +
        "The browser may or may not have applied it; verify page state before retrying."
      await postBridge("/extension/result", {
        browserSessionId: entry.browserSessionId,
        requestId: entry.requestId,
        ok: false,
        error: message,
        failure: {
          code: "EXTENSION_RESTARTED_DURING_TOOL",
          retryable: false,
          retryBudget: 0,
          resultUncertain: true,
          recoveryAction: "verify_state_before_retry",
          action: entry.tool,
          diagnostics: { phase: "service-worker-restart", startedAt: entry.queuedAt },
        },
      }).catch(() => {})
    }
    return { recovered: entries.length }
  }

  // Best-effort MV3 keepalive: an extension API call resets the service worker
  // idle timer. The persisted in-flight record is the correctness fallback if
  // Chrome terminates the worker anyway.
  function updateServiceWorkerKeepalive() {
    const active = activeToolOperations.size > 0
    if (active && !swKeepaliveTimer && typeof chrome.runtime?.getPlatformInfo === "function") {
      swKeepaliveTimer = setInterval(() => {
        try {
          const pending = chrome.runtime.getPlatformInfo()
          if (pending?.catch) pending.catch(() => {})
        } catch {}
      }, swKeepaliveIntervalMs)
      swKeepaliveTimer.unref?.()
    } else if (!active && swKeepaliveTimer) {
      clearInterval(swKeepaliveTimer)
      swKeepaliveTimer = null
    }
  }

  async function forgetTab(tabId, reason = "tab_removed") {
    const session = sessionsByTab.get(tabId)
    sessionsByTab.delete(tabId)
    // Remember the tab as closed so a later Chrome tab-id reuse cannot silently
    // inherit the previous handle: the next time this id appears it gets a new
    // generation and therefore a different, never-reused pageHandleId. This is
    // recorded even for a tab that was never registered, because the heartbeat
    // already advertises handles for unregistered live tabs.
    await rememberTabGeneration(tabId, tabGenerationFor(tabId), { closed: true }).catch(() => null)
    if (!session) return { ok: true, removed: false, tabId }
    await postBridge("/sessions/unregister", {
      browserSessionId: session.browserSessionId,
      userId: session.userId || "",
      reason,
    }).catch(() => null)
    return { ok: true, removed: true, tabId, browserSessionId: session.browserSessionId }
  }

  // --- Stable page handle identity -------------------------------------
  // A handle identifies one live tab in one browser instance and must survive
  // navigation, reload, content-script reinjection, MV3 worker suspension,
  // extension reconnect, and Bridge restart. It only encodes those two opaque
  // identities plus a reuse generation, never URL, title, or origin.

  const TAB_GENERATIONS_KEY = "yuntiTabGenerations"
  const MAX_TRACKED_TAB_IDS = 800
  const tabGenerations = new Map()
  let tabGenerationLoad = null
  let tabGenerationPersist = Promise.resolve()

  function tabGenerationFor(tabId) {
    return tabGenerations.get(Number(tabId))?.generation || 1
  }

  function pageHandleFor(tabId, browserInstanceId) {
    const suffix = handleSuffix(browserInstanceId)
    const generation = tabGenerationFor(tabId)
    return `yunti-tab-${suffix}-${Number(tabId)}-${generation}`
  }

  function handleSuffix(value) {
    return String(value || "")
      .replace(/^yunti-browser-/, "")
      .replace(/^yunti-page-\d+-/, "")
      .replace(/[^a-zA-Z0-9_-]/g, "") || "local"
  }

  async function loadTabGenerations() {
    if (!tabGenerationLoad) {
      tabGenerationLoad = (async () => {
        const stored = await chrome.storage.local
          .get([TAB_GENERATIONS_KEY])
          .catch(() => ({}))
        const raw = stored?.[TAB_GENERATIONS_KEY]
        if (!raw || typeof raw !== "object") return tabGenerations
        for (const [key, entry] of Object.entries(raw)) {
          const numeric = Number(key)
          if (!Number.isFinite(numeric)) continue
          const generation = Number(entry?.generation)
          tabGenerations.set(numeric, {
            generation: Number.isFinite(generation) && generation > 0 ? generation : 1,
            closed: Boolean(entry?.closed),
          })
        }
        return tabGenerations
      })()
    }
    return tabGenerationLoad
  }

  async function persistTabGenerations() {
    const entries = [...tabGenerations.entries()]
      .sort((a, b) => b[1].generation - a[1].generation)
      .slice(0, MAX_TRACKED_TAB_IDS)
    if (entries.length < tabGenerations.size) {
      tabGenerations.clear()
      for (const [tabId, entry] of entries) tabGenerations.set(tabId, entry)
    }
    tabGenerationPersist = tabGenerationPersist
      .catch(() => null)
      .then(() =>
        chrome.storage.local
          .set({ [TAB_GENERATIONS_KEY]: Object.fromEntries(entries) })
          .catch(() => null)
      )
    return tabGenerationPersist
  }

  async function rememberTabGeneration(tabId, generation, { closed = false } = {}) {
    const key = Number(tabId)
    if (!Number.isFinite(key) || key <= 0) return generation
    await loadTabGenerations()
    tabGenerations.set(key, { generation, closed })
    await persistTabGenerations()
    return generation
  }

  // Assigns the generation for a tab that is being (re)registered. A tab id that
  // was recorded as closed is a reuse and gets a fresh generation.
  async function ensureTabGeneration(tabId) {
    const key = Number(tabId)
    if (!Number.isFinite(key) || key <= 0) return 1
    await loadTabGenerations()
    const existing = tabGenerations.get(key)
    if (!existing) {
      tabGenerations.set(key, { generation: 1, closed: false })
      await persistTabGenerations()
      return 1
    }
    if (existing.closed) {
      const next = existing.generation + 1
      tabGenerations.set(key, { generation: next, closed: false })
      await persistTabGenerations()
      return next
    }
    return existing.generation
  }

  // Read-only handle map for the controller heartbeat. It must not write storage
  // on every heartbeat, so unknown tab ids assume generation 1 and are corrected
  // when the tab is actually registered.
  async function tabHandlesForTabs(tabIds, browserInstanceId) {
    await loadTabGenerations()
    const handles = {}
    for (const tabId of Array.isArray(tabIds) ? tabIds : []) {
      const key = Number(tabId)
      if (!Number.isFinite(key) || key <= 0) continue
      handles[String(key)] = pageHandleFor(key, browserInstanceId)
    }
    return handles
  }

  async function registerBrowserController(reason = "heartbeat") {
    if (stopped) return { ok: false, reason: "stopped" }
    // A controller (re)registration is a settings-change boundary: the bridge
    // URL or token may have just been edited, so never serve a cached snapshot.
    invalidateSettingsCache()
    const settings = await getSettings()
    cachedPlatformMatches = settings.platformMatches
    const browserSessionId = await getBrowserControllerId()
    const browserInstanceId = browserSessionId
    const liveTabIds = await currentLiveTabIds()
    const inventoryCapturedAt = new Date().toISOString()
    if (stopped) return { ok: false, reason: "stopped" }
    const tabHandles = await tabHandlesForTabs(liveTabIds, browserInstanceId).catch(() => ({}))
    const session = {
      browserSessionId,
      kind: "browser_controller",
      userId: settings.localUserId || "",
      displayName: settings.localUserName || "",
      tabId: null,
      windowId: null,
      url: "browser://yunti-runtime",
      title: "Yunti Browser Runtime",
      browserInstanceId,
      liveTabIds,
      inventoryCapturedAt,
      tabHandles,
      client: normalizeClientInfo(getBackgroundClientInfo(browserInstanceId)),
      protocolVersion: EXTENSION_PROTOCOL_VERSION,
      capabilities: {
        singleControllerTransport: true,
        onDemandPageRecovery: true,
        stablePageSessionIds: true,
        multiBrowserController: true,
        stablePageHandle: true,
        observationDiagnosticsVersion: DIAGNOSTICS_VERSION,
      },
      auth: {
        state: "browser_controller",
        loggedIn: true,
        reason,
        checkedAt: new Date().toISOString(),
        checkedBy: "background_controller",
      },
      registeredAt: controllerSession?.registeredAt || new Date().toISOString(),
    }
    controllerSession = session
    await postBridge("/sessions/register", session).catch(() => null)
    startControllerPolling(session, await getSettings())
    return { ok: true, session }
  }

  async function getBrowserControllerId() {
    if (!browserControllerIdPromise) {
      browserControllerIdPromise = (async () => {
        const stored = await chrome.storage.local.get(["browserControllerId"])
        const existing = String(stored.browserControllerId || "").trim()
        if (existing) return existing
        const id = `yunti-browser-${crypto.randomUUID ? crypto.randomUUID() : Date.now()}`
        await chrome.storage.local.set({ browserControllerId: id }).catch(() => {})
        return id
      })()
    }
    return browserControllerIdPromise
  }

  async function currentLiveTabIds() {
    try {
      const tabs = await chrome.tabs.query({})
      return tabs
        .map((tab) => Number(tab.id))
        .filter((tabId) => Number.isFinite(tabId) && tabId > 0)
    } catch {
      return null
    }
  }

  function startControllerPolling(session, settings) {
    if (stopped) return
    const routeKey = `${settings.bridgeUrl}|${session.browserSessionId}`
    const pollerIsResponsive =
      controllerPoller &&
      controllerPollerRoute === routeKey &&
      Date.now() - controllerPollerLastProgressAt < controllerPollStallTimeoutMs
    if (pollerIsResponsive) return
    if (controllerPoller) {
      controllerPoller.abort()
      controllerPoller = null
    }
    const controller = new AbortController()
    controllerPoller = controller
    controllerPollerRoute = routeKey
    controllerPollerLastProgressAt = Date.now()
    const loop = async () => {
      let cyclesSinceRegister = controllerRegisterInterval
      while (!controller.signal.aborted) {
        try {
          const liveTabIds = await currentLiveTabIds()
          if (controller.signal.aborted) break
          if (controllerSession) {
            controllerSession.liveTabIds = liveTabIds
            controllerSession.inventoryCapturedAt = new Date().toISOString()
            controllerSession.tabHandles = await tabHandlesForTabs(
              liveTabIds,
              controllerSession.browserInstanceId || session.browserInstanceId
            ).catch(() => controllerSession.tabHandles || {})
          }
          if (cyclesSinceRegister >= controllerRegisterInterval) {
            cyclesSinceRegister = 0
            await postBridge("/sessions/register", controllerSession || session).catch(() => null)
          }
          cyclesSinceRegister += 1
          const settings = await getSettings()
          if (controller.signal.aborted) break
          cachedPlatformMatches = settings.platformMatches
          const currentRouteKey = `${settings.bridgeUrl}|${session.browserSessionId}`
          if (currentRouteKey !== controllerPollerRoute) {
            controller.abort()
            void registerBrowserController("controller_route_changed").catch(() => {})
            break
          }
          const url = `${settings.bridgeUrl}/extension/poll?browserSessionId=${encodeURIComponent(
            session.browserSessionId
          )}&timeoutMs=25000`
          const response = await fetch(url, {
            signal: boundedPollSignal(controller.signal, 35_000),
            headers: bridgeHeaders(settings),
          })
          const event = await response.json()
          controllerPollerLastProgressAt = Date.now()
          if (event?.type === "tool_request" && toolRequestHandler) {
            queueControllerToolRequest(controllerSession || session, event)
          }
        } catch {
          if (!controller.signal.aborted) {
            controllerPollerLastProgressAt = Date.now()
            await delay(1500)
          }
        }
      }
      if (controllerPoller === controller) {
        controllerPoller = null
        controllerPollerRoute = ""
      }
    }
    void loop()
  }

  // Read-only browser inventory tools that never touch a page execution context.
  // They may run alongside page work.
  const PARALLEL_BROWSER_TOOLS = new Set([
    "yunti_list_browser_targets",
    "yunti_list_pages",
    "yunti_get_browser_target",
    "yunti_new_page",
    "yunti_list_downloads",
  ])

  // Three-lane execution model. Before this change one global promise chain
  // serialized every browser tool in the whole controller, so a single
  // yunti_wait_for on one tab could delay click/fill/observe on every other tab.
  //
  // - tab:<id>: requests with a resolved live tab. Same tab stays ordered,
  //   different tabs run in parallel.
  // - exclusive: page tools without a resolved tab (the extension then falls
  //   back to the active tab) and raw CDP without a resolved tab. These may
  //   touch any page, so they wait for all in-flight tab work and block later
  //   tab work until they finish.
  // - browser: inventory-only tools. No page barrier in either direction.
  function controllerToolQueueKey(event = {}) {
    const route = event.route || {}
    const tabId = Number(route.tabId)
    if (Number.isFinite(tabId) && tabId > 0) return `tab:${tabId}`
    if (PARALLEL_BROWSER_TOOLS.has(event.tool)) return "browser"
    return "exclusive"
  }

  function queueControllerToolRequest(session, event) {
    const queueKey = controllerToolQueueKey(event)
    const tabTail = tabToolQueues.get(queueKey)
    const queuedAt = Date.now()
    const operation = new AbortController()
    const persistence = persistInflightTool(session, event)
    let executionStarted = false, queueExpired = false
    let executionStartedAt = 0, effectiveTimeoutMs = 0, diagnostic = null
    const publishFailure = async (error, phase) => {
      const posted = !stopped && postBridge("/extension/result", {
        browserSessionId: session.browserSessionId, requestId: event.id, ok: false,
        error: error?.message || String(error),
        failure: {
          code: phase === "queue" ? error.code || "YUNTI_TOOL_QUEUE_TIMEOUT" : "EXTENSION_TOOL_TIMEOUT",
          retryable: phase === "queue", retryBudget: phase === "queue" ? 1 : 0,
          resultUncertain: phase !== "queue",
          recoveryAction: phase === "queue" ? "retry_once_after_lane_is_ready" : "verify_state_before_retry",
          diagnostics: {
            ...diagnostic?.snapshot(),
            operationId: event.id, phase,
            queuedMs: (executionStartedAt || Date.now()) - queuedAt,
            executedMs: executionStartedAt ? Date.now() - executionStartedAt : 0,
            effectiveTimeoutMs, mayStillBeRunning: phase !== "queue",
          },
        },
      }).catch(() => {})
      await persistence.catch(() => {})
      await clearInflightTool(event.id)
      return posted
    }
    const queueTimer = setTimeout(() => {
      if (!executionStarted && !stopped) {
        queueExpired = true
        const code = Number.isFinite(Number(event.deadlineAt)) && Date.now() >= Number(event.deadlineAt) ? "YUNTI_TOOL_QUEUE_TIMEOUT" : "YUNTI_TAB_BUSY"
        const error = new Error(`${code}: browser tool request timed out in the queue before execution: ${event.tool}`)
        error.code = code
        void publishFailure(error, "queue")
      }
    }, Math.min(controllerToolQueueWaitTimeoutMs, Number.isFinite(Number(event.deadlineAt)) ? Math.max(1, Number(event.deadlineAt) - Date.now()) : controllerToolQueueWaitTimeoutMs))
    queueTimer?.unref?.()
    let startAfter
    if (queueKey === "exclusive") {
      startAfter = Promise.all([
        exclusiveToolLane.catch(() => {}),
        Promise.allSettled([...tabToolQueues.values()]),
      ]).then(() => {})
    } else if (queueKey === "browser") {
      startAfter = browserToolLane.catch(() => {})
    } else {
      startAfter = Promise.all([
        (tabTail || Promise.resolve()).catch(() => {}),
        exclusiveToolLane.catch(() => {}),
      ]).then(() => {})
    }
    const next = startAfter.then(async () => {
      clearTimeout(queueTimer)
      if (stopped || queueExpired) {
        await persistence.catch(() => {})
        void clearInflightTool(event.id)
        return
      }
      try {
        if (Number.isFinite(Number(event.deadlineAt)) && Number(event.deadlineAt) <= Date.now()) {
          throw new Error(`Browser tool request timed out before execution: ${event.tool || "unknown"}`)
        }
        // Fast fail instead of stacking another full timeout when the lane is
        // still draining a stuck operation. One wedged page operation used to
        // make every queued request on that tab burn its whole budget and
        // report an unactionable timeout.
        const waitedMs = Date.now() - queuedAt
        if (waitedMs >= controllerToolQueueWaitTimeoutMs) {
          throw new Error(
            `YUNTI_TAB_BUSY ${event.tool || "unknown"} waited ${waitedMs}ms behind an unfinished operation on the same tab. ` +
              `retryable=true retryBudget=1 recoveryAction=verify_page_state_then_retry`
          )
        }
        const deadlineAt = Number(event.deadlineAt)
        const remainingMs = Number.isFinite(deadlineAt)
          ? deadlineAt - Date.now()
          : controllerToolTimeoutMs
        const declaredMs = ["yunti_wait_for", "yunti_evaluate_script"].includes(event.tool)
          ? Math.max(0, Number(event.arguments?.timeoutMs) || 0)
          : event.tool === "yunti_trace_stop"
            ? 20_000
            : 0
        const budgetMs = Math.min(Math.max(controllerToolTimeoutMs, declaredMs + 2000), remainingMs)
        await persistence
        executionStarted = true
        executionStartedAt = Date.now()
        if (event.tool === "yunti_observe_page") {
          diagnostic = operationDiagnostics.begin(event.id, Number(event.route?.tabId))
        }
        const toolSpecificWatchdogMs =
          event.tool === "yunti_new_page" ? NEW_PAGE_TOOL_WATCHDOG_MS : 0
        effectiveTimeoutMs = Math.min(
          budgetMs,
          Math.max(controllerToolWatchdogMs, declaredMs ? declaredMs + 1000 : 0, toolSpecificWatchdogMs)
        )
        activeToolOperations.add(operation)
        updateServiceWorkerKeepalive()
        // The one-shot watchdog bounds how long this request holds the lane,
        // even when the underlying page operation never settles. Resolution is
        // signalled here so the queue can drain; the abandoned operation is
        // discarded when its (late) result arrives.
        await withTimeout(
          toolRequestHandler(null, session, { ...event, signal: operation.signal, operationDiagnostics: diagnostic }),
          effectiveTimeoutMs,
          `Browser tool execution timed out inside the extension: ${event.tool || "unknown"}`,
          operation.signal
        )
      } catch (error) {
        operation.abort()
        await publishFailure(error, executionStarted ? "execution" : "queue")
      } finally {
        diagnostic?.close()
        activeToolOperations.delete(operation)
        updateServiceWorkerKeepalive()
        void clearInflightTool(event.id)
      }
    })
    if (queueKey === "exclusive") {
      exclusiveToolLane = next.catch(() => {})
    } else if (queueKey === "browser") {
      browserToolLane = next.catch(() => {})
    } else {
      tabToolQueues.set(queueKey, next)
      void next
        .catch(() => {})
        .finally(() => {
          if (tabToolQueues.get(queueKey) === next) tabToolQueues.delete(queueKey)
        })
    }
  }

  // Stops the single controller transport. Used when the controller route is
  // torn down (browser unloaded, settings changed, or an embedding host shutting
  // the worker down) so a pending long poll cannot keep the worker alive.
  function stopControllerPolling() {
    if (controllerPoller) {
      controllerPoller.abort()
      controllerPoller = null
    }
    controllerPollerRoute = ""
    return { ok: true }
  }

  async function activateTab(tabId) {
    const session = sessionsByTab.get(tabId)
    if (!session) return
    await postBridge("/sessions/activate", {
      browserSessionId: session.browserSessionId,
      userId: session.userId || "",
    }).catch(() => {})
  }

  async function ensureAllTabsRegistered(options = {}) {
    const settings = await getSettings()
    cachedPlatformMatches = settings.platformMatches
    const tabs = await chrome.tabs.query({})
    const results = await Promise.allSettled(
      tabs.map((tab) => ensureTabRegistered(tab.id, { ...options, tab, settings }))
    )
    return {
      ok: true,
      reason: options.reason || "manual",
      checked: tabs.length,
      recovered: results.filter((result) => result.value?.registered || result.value?.injected)
        .length,
      skipped: results.filter((result) => result.value?.skipped).length,
      failed: results.filter((result) => result.status === "rejected" || result.value?.ok === false)
        .length,
    }
  }

  async function ensureTabRegistered(tabId, options = {}) {
    if (!Number.isFinite(Number(tabId))) {
      return { ok: false, skipped: true, reason: "missing_tab_id" }
    }
    const key = Number(tabId)
    if (pendingTabRecovery.has(key)) return pendingTabRecovery.get(key)
    const promise = recoverTabRegistration(key, options).finally(() => {
      pendingTabRecovery.delete(key)
    })
    pendingTabRecovery.set(key, promise)
    return promise
  }

  // Chrome's Memory Saver discards idle tabs. A discarded tab cannot host the
  // content script, but it is recoverable: reload it in place (never activate
  // the user's tab) and wait for the load to settle before deciding it is
  // unsupported. Returning a failure here is what made "click a background tab"
  // look like a broken browser rather than a sleeping page.
  async function wakeDiscardedTab(tabId, { timeoutMs = 10_000, pollMs = 100 } = {}) {
    if (typeof chrome.tabs.reload !== "function") {
      return { ok: false, error: "chrome.tabs.reload is unavailable in this browser build" }
    }
    try {
      await chrome.tabs.reload(tabId)
    } catch (error) {
      return { ok: false, error: error?.message || String(error) }
    }
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      await delay(pollMs)
      const tab = await chrome.tabs.get(tabId).catch(() => null)
      if (!tab) return { ok: false, error: `tab ${tabId} disappeared while waking` }
      if (!tab.discarded && tab.status === "complete") return { ok: true, tab, woke: true }
    }
    return { ok: false, error: `tab ${tabId} was discarded and did not finish waking within ${timeoutMs}ms` }
  }

  async function recoverTabRegistration(tabId, options = {}) {
    const settings = options.settings || (await getSettings())
    cachedPlatformMatches = settings.platformMatches
    let tab = options.tab || (await chrome.tabs.get(tabId).catch(() => null))
    if (tab?.discarded) {
      const wake = await wakeDiscardedTab(tabId)
      if (!wake.ok) {
        return {
          ok: false,
          reason: "discarded_wake_failed",
          code: "YUNTI_TAB_DISCARDED",
          error: wake.error,
          recoverable: true,
          nextStepHint:
            "The tab was discarded by Chrome to save memory and did not wake. Open or reload it once, then retry; disabling Memory Saver for this profile also prevents it.",
        }
      }
      tab = wake.tab
    }
    if (!isInjectableTab(tab, settings)) {
      return { ok: true, skipped: true, reason: "unsupported_tab" }
    }
    if (sessionsByTab.has(tabId)) {
      const refreshed = await refreshTabRegistration(tabId).catch(() => null)
      if (refreshed?.ok) {
        return {
          ok: true,
          registered: true,
          reason: "already_registered",
          session: refreshed.session || sessionsByTab.get(tabId) || null,
        }
      }
      sessionsByTab.delete(tabId)
    }
    const ping = await refreshTabRegistration(tabId).catch((error) => ({
      ok: false,
      error: error?.message || String(error),
    }))
    if (ping?.ok) {
      return {
        ok: true,
        registered: true,
        reason: "content_script_present",
        session: ping.session || sessionsByTab.get(tabId) || null,
      }
    }
    const lastInjectionAt = lastInjectionAtByTab.get(tabId) || 0
    if (Date.now() - lastInjectionAt < 5000) {
      for (let attempt = 0; attempt < 10 && !sessionsByTab.has(tabId); attempt += 1) {
        await delay(25)
      }
      const refreshed = sessionsByTab.has(tabId)
        ? null
        : await refreshTabRegistration(tabId).catch(() => null)
      const session = refreshed?.session || sessionsByTab.get(tabId) || null
      return session
        ? { ok: true, registered: true, reason: "recent_injection_completed", session }
        : {
            ok: false,
            reason: "registration_pending",
            error: "The content script was injected but has not registered the page yet.",
          }
    }
    const injected = await injectContentScripts(tabId).catch((error) => ({
      ok: false,
      error: error?.message || String(error),
    }))
    if (!injected?.ok) {
      return { ok: false, reason: "inject_failed", error: injected?.error || "inject failed" }
    }
    lastInjectionAtByTab.set(tabId, Date.now())
    for (let attempt = 0; attempt < 10 && !sessionsByTab.has(tabId); attempt += 1) {
      await delay(25)
    }
    if (!sessionsByTab.has(tabId)) {
      const refreshed = await refreshTabRegistration(tabId).catch(() => null)
      if (refreshed?.session) sessionsByTab.set(tabId, refreshed.session)
    }
    return {
      ok: true,
      injected: true,
      reason: options.reason || "auto_recovery",
      session: sessionsByTab.get(tabId) || null,
    }
  }

  function isInjectableTab(tab, settings) {
    if (!tab?.id) return false
    // Discarded tabs are woken by recoverTabRegistration before this runs; a
    // discarded tab that reaches here could not be woken, and the caller already
    // receives YUNTI_TAB_DISCARDED instead of the misleading "unsupported_tab".
    return isPlatformUrl(tab.url, settings)
  }

  async function refreshTabRegistration(tabId) {
    return withTimeout(
      chrome.tabs.sendMessage(tabId, { type: "yunti_refresh_registration" }),
      contentScriptProbeTimeoutMs,
      `Timed out probing content script for tabId ${tabId}`
    )
  }

  async function injectContentScripts(tabId) {
    if (!chrome.scripting?.executeScript) {
      return { ok: false, error: "chrome.scripting permission is unavailable" }
    }
    try {
      await performContentScriptInjection(tabId)
      return { ok: true }
    } catch (error) {
      if (!isTimeoutError(error)) throw error
      return injectAfterTemporaryActivation(tabId, error)
    }
  }

  async function performContentScriptInjection(tabId) {
    if (chrome.scripting.insertCSS) {
      await withTimeout(
        chrome.scripting.insertCSS({
          target: { tabId },
          files: ["content.css"],
        }),
        contentScriptInjectionTimeoutMs,
        `Timed out inserting content CSS into tabId ${tabId}`
      )
    }
    await withTimeout(
      chrome.scripting.executeScript({
        target: { tabId },
        files: ["dom-observer.js"],
      }),
      contentScriptInjectionTimeoutMs,
      `Timed out injecting DOM observer into tabId ${tabId}`
    )
    await withTimeout(
      chrome.scripting.executeScript({
        target: { tabId },
        files: ["content.js"],
      }),
      contentScriptInjectionTimeoutMs,
      `Timed out injecting content runtime into tabId ${tabId}`
    )
  }

  async function injectAfterTemporaryActivation(tabId, originalError) {
    if (!chrome.tabs?.update) throw originalError
    const targetTab = await chrome.tabs.get(tabId).catch(() => null)
    if (!targetTab?.windowId) throw originalError
    const activeTabs = await chrome.tabs.query({ active: true, windowId: targetTab.windowId })
    const previousActiveTabId = Number(activeTabs[0]?.id) || null
    if (previousActiveTabId === tabId) throw originalError

    await chrome.tabs.update(tabId, { active: true })
    try {
      await delay(150)
      await performContentScriptInjection(tabId)
      return { ok: true, temporarilyActivated: true }
    } finally {
      if (previousActiveTabId) {
        await chrome.tabs.update(previousActiveTabId, { active: true }).catch(() => {})
      }
    }
  }

  async function handleMessage(message, sender) {
    switch (message?.type) {
      case "yunti_tool_progress":
        return { ok: operationDiagnostics.receive(message, sender) }
      case "yunti_content_ready":
        return registerContentSession(sender.tab, message.page)
      case "yunti_is_supported_page":
        return checkSupportedPage(message.page)
      case "yunti_panel_get_state":
        return getPanelState()
      case "yunti_panel_save_settings":
        await chrome.storage.local.set({
          localUserName: "local",
          localUserId: "local",
          bridgeUrl: normalizeBaseUrl(
            message.settings?.bridgeUrl || DEFAULT_BRIDGE_URL
          ),
          bridgeToken: normalizeBridgeToken(message.settings?.bridgeToken || ""),
          agentType: "browser_agent",
          platformMatches: normalizePlatformMatches(
            message.settings?.platformMatches
          ),
        })
        return getPanelState()
      case "yunti_panel_refresh_active":
        return refreshActiveTab()
      case "yunti_human_input": {
        const tabId = Number(sender?.tab?.id)
        if (Number.isFinite(tabId) && tabId > 0) {
          const agentUntil = agentInputUntilByTab.get(tabId) || 0
          if (Date.now() < agentUntil) return { ok: true, ignored: "agent-input" }
          humanInputByTab.set(tabId, Date.now())
          while (humanInputByTab.size > 50) {
            humanInputByTab.delete(humanInputByTab.keys().next().value)
          }
        }
        return { ok: true }
      }
      default:
        return { ok: false, error: `unknown message: ${message?.type}` }
    }
  }

  async function registerContentSession(tab, page) {
    const settings = await getSettings()
    cachedPlatformMatches = settings.platformMatches
    if (!tab?.id || !isPlatformUrl(page?.url, settings)) {
      return { ok: false, error: "not an Yunti tab" }
    }
    const browserControllerId = await getBrowserControllerId()
    const controllerRouteKey = `${settings.bridgeUrl}|${browserControllerId}`
    if (!controllerPoller || controllerPollerRoute !== controllerRouteKey) {
      await registerBrowserController("page_registration")
    }
    const tabGeneration = await ensureTabGeneration(tab.id).catch(() => 1)
    const pageHandleId = pageHandleFor(tab.id, browserControllerId)
    const browserSessionId =
      sessionsByTab.get(tab.id)?.browserSessionId ||
      stablePageSessionId(tab.id, browserControllerId, tabGeneration)
    await sessionStore.load().catch(() => null)
    const owningSession = sessionStore.sessionForTab(tab.id)
    const session = {
      browserSessionId,
      pageHandleId,
      tabGeneration,
      sessionId: owningSession?.sessionId || "",
      kind: "page",
      userId: settings.localUserId || "",
      displayName: settings.localUserName || "",
      tabId: tab.id,
      windowId: tab.windowId,
      url: page.url,
      title: page.title || tab.title || platformLabelForUrl(page.url),
      active: Boolean(tab.active),
      browserInstanceId: browserControllerId,
      browserControllerSessionId: browserControllerId,
      client: normalizeClientInfo({
        ...getBackgroundClientInfo(browserControllerId),
        ...(page.client || {}),
      }),
      protocolVersion: EXTENSION_PROTOCOL_VERSION,
      auth: normalizePageAuth(page.auth, "content_script_register"),
      registeredAt: new Date().toISOString(),
    }
    sessionsByTab.set(tab.id, session)
    await rememberTabGeneration(tab.id, tabGeneration).catch(() => null)
    await postBridge("/sessions/register", session).catch(() => null)
    return { ok: true, session, settings }
  }

  async function checkSupportedPage(page) {
    const settings = await getSettings()
    cachedPlatformMatches = settings.platformMatches
    return {
      ok: true,
      supported: isPlatformUrl(page?.url, settings),
      settings,
    }
  }

  function forwardConsoleEvent(session, tabId, method, params = {}) {
    let level = "log"
    let text = ""
    let source = "console-api"
    let stackTrace = ""
    let args = []
    let url = ""
    let lineNumber = null
    let columnNumber = null

    if (method === "Runtime.consoleAPICalled") {
      source = "console-api"
      level = String(params.type || "log").toLowerCase()
      args = (params.args || []).slice(0, 20).map((arg) => {
        if (arg.type === "string") return String(arg.value || "").slice(0, 500)
        if (arg.type === "number" || arg.type === "boolean") {
          return String(arg.value).slice(0, 500)
        }
        if (arg.type === "undefined") return "undefined"
        if (arg.type === "null") return "null"
        if (arg.type === "object" && arg.description) return String(arg.description).slice(0, 500)
        return String(arg.type || "unknown").slice(0, 500)
      })
      text = args.filter((arg) => typeof arg === "string").join(" ") || args.join(" ")
      stackTrace = formatConsoleStackTrace(params.stackTrace)
    } else if (method === "Log.entryAdded") {
      source = "other"
      const entry = params.entry || {}
      level = String(entry.level || "verbose").toLowerCase()
      text = String(entry.text || "").slice(0, 2000)
      url = entry.url || ""
      lineNumber = entry.lineNumber ?? null
      columnNumber = entry.columnNumber ?? null
      if (entry.stackTrace) stackTrace = formatConsoleStackTrace(entry.stackTrace)
    }

    return {
      browserSessionId: session.browserSessionId,
      tabId,
      level,
      text: text.slice(0, 2000),
      source,
      stackTrace,
      args,
      url,
      lineNumber,
      columnNumber,
      timestamp: new Date().toISOString(),
    }
  }

  async function postBridge(path, body) {
    const settings = await getSettings()
    cachedPlatformMatches = settings.platformMatches
    const url = `${settings.bridgeUrl}${path}`
    const options = {
      method: "POST",
      headers: bridgeHeaders(settings),
      body: JSON.stringify(body),
    }
    try {
      const response = await fetch(url, options)
      if (!response.ok) throw new Error(`bridge HTTP ${response.status}`)
      return response.json()
    } catch (error) {
      // A connection-level failure means the request never reached the bridge,
      // so replaying it cannot duplicate a side effect. HTTP error responses are
      // not retried: the bridge may already have accepted the payload.
      if (!/fetch failed|network|ECONNREFUSED|socket|aborted/i.test(error?.message || "")) {
        throw error
      }
      let lastError = error
      for (let attempt = 0; attempt < 2; attempt++) {
        await delay(250 * (attempt + 1))
        try {
          const retry = await fetch(url, options)
          if (!retry.ok) throw new Error(`bridge HTTP ${retry.status}`)
          return retry.json()
        } catch (retryError) {
          lastError = retryError
          if (!/fetch failed|network|ECONNREFUSED|socket|aborted/i.test(retryError?.message || "")) break
        }
      }
      throw lastError
    }
  }

  async function getPanelState() {
    const settings = await getSettings()
    cachedPlatformMatches = settings.platformMatches
    const [activeTab] = await chrome.tabs.query({
      active: true,
      currentWindow: true,
    })
    const activeSession = activeTab?.id
      ? sessionsByTab.get(activeTab.id) || null
      : null
    let bridge = null
    try {
      const userId = encodeURIComponent(settings.localUserId || "")
      const healthUrl = userId
        ? `${settings.bridgeUrl}/health?userId=${userId}`
        : `${settings.bridgeUrl}/health`
      // The popup is a UI surface: never let an unresponsive bridge hold its
      // initial state request open indefinitely. A short timeout lets the
      // popup render with "Bridge 未连接" instead of appearing frozen.
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 1_500)
      try {
        const response = await fetch(healthUrl, {
          headers: bridgeHeaders(settings),
          signal: controller.signal,
        })
        bridge = await response.json()
      } finally {
        clearTimeout(timer)
      }
    } catch {
      bridge = { ok: false, unreachable: true }
    }
    return {
      ok: true,
      settings,
      activeTab: activeTab
        ? {
            id: activeTab.id,
            url: activeTab.url,
            title: activeTab.title,
            windowId: activeTab.windowId,
          }
        : null,
      activeSession,
      bridge,
    }
  }

  async function refreshActiveTab() {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
    if (!tab?.id) return { ok: false, error: "no active tab" }
    await ensureTabRegistered(tab.id, { tab, reason: "popup_refresh" }).catch(() => null)
    return getPanelState()
  }

  function stop() {
    for (const operation of activeToolOperations) operation.abort()
    if (swKeepaliveTimer) {
      clearInterval(swKeepaliveTimer)
      swKeepaliveTimer = null
    }
    operationDiagnostics.clear()
    stopped = true
    controllerPoller?.abort()
    controllerPoller = null
    controllerPollerRoute = ""
    controllerSession = null
    tabToolQueues.clear()
    exclusiveToolLane = Promise.resolve()
    browserToolLane = Promise.resolve()
  }

  return {
    sessionsByTab,
    activateTab,
    ensureAllTabsRegistered,
    ensureTabGeneration,
    ensureTabRegistered,
    forgetTab,
    forwardConsoleEvent,
    getCaptureDiagnostics,
    getPlatformMatches,
    handleMessage,
    pageHandleFor,
    postBridge,
    recoverInterruptedTools,
    registerBrowserController,
    setCaptureDiagnosticsProvider,
    setToolRequestHandler,
    stop,
    stopControllerPolling,
    tabGenerationFor,
    tabHandlesForTabs,
    // Session lifecycle and borrow bookkeeping (A batch).
    startSession: sessionStore.startSession,
    listSessions: sessionStore.listSessions,
    sessionStatus: sessionStore.status,
    stopSession: sessionStore.stopSession,
    borrowTab: sessionStore.borrowTab,
    returnTab: sessionStore.returnTab,
    sessionForTab: sessionStore.sessionForTab,
    validateSessionAccess: sessionStore.validateTabAccess,
    recentHumanInput: (tabId) => humanInputByTab.get(Number(tabId)) || 0,
    markAgentInput: (tabId, durationMs = 1500) => {
      const id = Number(tabId)
      if (!Number.isFinite(id) || id <= 0) return { ok: false }
      agentInputUntilByTab.set(id, Date.now() + Math.max(250, Number(durationMs) || 1500))
      while (agentInputUntilByTab.size > 50) {
        agentInputUntilByTab.delete(agentInputUntilByTab.keys().next().value)
      }
      return { ok: true }
    },
    clearHumanInput: (tabId) => {
      if (tabId === undefined) humanInputByTab.clear()
      else humanInputByTab.delete(Number(tabId))
      return { ok: true }
    },
    wakeDiscardedTab,
    getSessionStore: () => sessionStore,
  }
}

function stablePageSessionId(tabId, browserControllerId, tabGeneration = 1) {
  const controllerSuffix = String(browserControllerId || "")
    .replace(/^yunti-browser-/, "")
    .replace(/[^a-zA-Z0-9_-]/g, "")
  const generationSuffix = Number(tabGeneration) > 1 ? `-g${Number(tabGeneration)}` : ""
  return `yunti-page-${tabId}-${controllerSuffix || "local"}${generationSuffix}`
}

function formatConsoleStackTrace(stackTrace) {
  if (!stackTrace?.callFrames) return ""
  return stackTrace.callFrames
    .map(
      (frame) =>
        `${frame.functionName || "(anonymous)"} (${frame.url || ""}:${frame.lineNumber}:${frame.columnNumber})`
    )
    .join("\n")
}

function normalizePageAuth(auth, source = "unknown") {
  if (!auth || typeof auth !== "object") {
    return {
      state: "missing_from_content_script",
      loggedIn: false,
      reason: "Content script did not report page state; Yunti will try automatic registration recovery before asking for a page refresh",
      checkedAt: new Date().toISOString(),
      checkedBy: source,
    }
  }
  return {
    state: String(auth.state || "unknown"),
    loggedIn: Boolean(auth.loggedIn),
    reason: String(auth.reason || ""),
    checkedAt: auth.checkedAt || new Date().toISOString(),
    checkedBy: String(auth.checkedBy || source),
    status: auth.status ?? null,
    apiAuthError: auth.apiAuthError || "",
    userName: auth.userName ? String(auth.userName).slice(0, 120) : "",
  }
}

function normalizeClientInfo(client) {
  const value = client && typeof client === "object" ? client : {}
  return {
    family: normalizeBrowserFamily(value.family || value.userAgent),
    extensionVersion: String(value.extensionVersion || "").slice(0, 80),
    protocolVersion: Number(value.protocolVersion) || null,
    browserInstanceId: String(value.browserInstanceId || "").slice(0, 160),
    userAgent: String(value.userAgent || "").slice(0, 500),
    platform: String(value.platform || "").slice(0, 120),
    language: String(value.language || "").slice(0, 80),
  }
}

function getBackgroundClientInfo(browserInstanceId = "") {
  return {
    extensionVersion: chrome.runtime?.getManifest?.().version || "",
    protocolVersion: EXTENSION_PROTOCOL_VERSION,
    browserInstanceId,
    userAgent: String(globalThis.navigator?.userAgent || ""),
    platform: String(globalThis.navigator?.platform || ""),
    language: String(globalThis.navigator?.language || ""),
  }
}

function normalizeBrowserFamily(value) {
  const text = String(value || "").toLowerCase()
  if (text === "edge" || /edg\//i.test(text)) return "edge"
  if (text === "chrome" || /chrome\//i.test(text) || /chromium\//i.test(text)) {
    return "chrome"
  }
  if (text === "brave" || /brave\//i.test(text)) return "brave"
  if (text === "opera" || /opr\//i.test(text)) return "opera"
  if (text === "firefox" || /firefox\//i.test(text)) return "firefox"
  if (text === "safari" || /safari\//i.test(text)) return "safari"
  return "unknown"
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function normalizeTimeout(value, fallback) {
  const timeoutMs = Number(value)
  return Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : fallback
}

// A long poll can hang forever if the bridge stops answering. Bound each fetch
// so a stuck request cannot leave the controller without a poller; the poll
// loop catches the abort and retries after a short delay.
function boundedPollSignal(outerSignal, timeoutMs) {
  if (typeof AbortSignal?.timeout === "function" && typeof AbortSignal?.any === "function") {
    return AbortSignal.any([outerSignal, AbortSignal.timeout(timeoutMs)])
  }
  return outerSignal
}

function isTimeoutError(error) {
  return /timed out/i.test(error?.message || String(error || ""))
}

async function withTimeout(promise, timeoutMs, message, signal = null) {
  let timer = null
  let onAbort
  try {
    return await Promise.race([
      Promise.resolve(promise),
      ...(signal ? [new Promise((_, reject) => {
        onAbort = () => reject(new Error("Browser tool operation stopped; already dispatched effects are not undone"))
        signal.addEventListener("abort", onAbort, { once: true })
        if (signal.aborted) onAbort()
      })] : []),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs)
      }),
    ])
  } finally {
    clearTimeout(timer)
    if (onAbort) signal.removeEventListener("abort", onAbort)
  }
}
