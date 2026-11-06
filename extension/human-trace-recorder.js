// Human demonstration recorder. It attaches to every recorded tab, mirrors raw
// network traffic (headers and request/response bodies included), captures each
// human action with its target DOM subtree and a screenshot, and streams the
// bundle to the bridge artifact store on stop.

import {
  buildHar,
  buildTraceManifest,
  buildTraceReport,
  createTraceId,
  domDocument,
} from "./trace-format.js"

const STORAGE_KEY = "yuntiTraceRecording"
const MAX_ACTIONS = 3000
const MAX_REQUESTS = 8000
const MAX_DOM_CHARS = 256_000
const MAX_BODY_CHARS = 2_000_000
const MAX_SCREENSHOTS = 1500

function bytesToBase64(bytes) {
  let binary = ""
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000))
  }
  return btoa(binary)
}

function utf8ToBase64(text) {
  return bytesToBase64(new TextEncoder().encode(String(text ?? "")))
}

function truncateText(value, limit = MAX_BODY_CHARS) {
  if (value === undefined || value === null) return undefined
  const text = String(value)
  if (text.length <= limit) return text
  return `${text.slice(0, limit)}\n...[truncated ${text.length - limit} chars]`
}

export function createHumanTraceRecorder({
  chromeApi = globalThis.chrome,
  cdp,
  sessionsByTab,
  postBridge,
  now = () => Date.now(),
  random = () => Math.random(),
} = {}) {
  const { ensureCdpAttached, chromeDebuggerSendCommand, detachCdpTab } = cdp
  let trace = null
  let actionChain = Promise.resolve()
  const bodyTasks = new Set()

  function isRecording() {
    return Boolean(trace)
  }

  async function injectCapture(tabId) {
    try {
      await chromeApi.scripting.executeScript({
        target: { tabId, allFrames: true },
        files: ["human-events.js"],
      })
      return true
    } catch {
      return false
    }
  }

  async function attachTab(tab) {
    const tabId = Number(tab?.id)
    if (!Number.isFinite(tabId) || tabId <= 0) return false
    if (!/^https?:/i.test(String(tab.url || ""))) return false
    try {
      await ensureCdpAttached(tabId, "1.3")
      await chromeDebuggerSendCommand({ tabId }, "Network.enable", {}, { timeoutMs: 5_000 })
      void injectCapture(tabId)
      trace.attachedTabs.add(tabId)
      trace.tabs.set(tabId, {
        tabId,
        windowId: tab.windowId,
        url: tab.url || "",
        title: tab.title || "",
      })
      return true
    } catch (error) {
      trace.skippedTabs.push({ tabId, error: error?.message || String(error) })
      return false
    }
  }

  async function start(options = {}) {
    if (trace) {
      const error = new Error("YUNTI_TRACE_ACTIVE: stop the current trace before starting another one.")
      error.code = "YUNTI_TRACE_ACTIVE"
      throw error
    }
    const scope = options.scope === "current" ? "current" : "all"
    const traceId = createTraceId(new Date(now()), random)
    trace = {
      traceId,
      startedAt: new Date(now()).toISOString(),
      startedAtMs: now(),
      options: {
        scope,
        screenshots: options.screenshots !== false,
        includeBodies: options.includeBodies !== false,
        includeHeaders: options.includeHeaders !== false,
        includeRequestHeaders: options.includeRequestHeaders !== false,
        includeResponseHeaders: options.includeResponseHeaders !== false,
        passwordValues: true,
      },
      actions: [],
      requests: [],
      requestMap: new Map(),
      attachedTabs: new Set(),
      skippedTabs: [],
      tabs: new Map(),
      screenshots: 0,
      truncated: { actions: false, requests: false, screenshots: false, bodies: false },
      currentStepId: null,
      nextStepNumber: 0,
      lastActionAtMs: 0,
      stopped: false,
    }
    // "current" means the active tab of the last focused window. querying all
    // tabs and filtering active picks up one active tab per window, which can
    // silently record a different window.
    const allTabs = scope === "current"
      ? await chromeApi.tabs.query({ active: true, lastFocusedWindow: true })
      : await chromeApi.tabs.query({})
    const candidates = scope === "current"
      ? allTabs.filter((tab) => tab.active && /^https?:/i.test(String(tab.url || "")))
      : allTabs
    await chromeApi.storage.local.set({
      [STORAGE_KEY]: {
        traceId,
        startedAt: trace.startedAt,
        screenshots: trace.options.screenshots,
      },
    })
    // Attaching every tab sequentially can exceed the tool watchdog when the
    // browser has many tabs. Attach with bounded concurrency and return after a
    // short grace period; remaining attachments finish in the background.
    let cursor = 0
    const workers = Array.from({ length: Math.min(6, candidates.length) }, async () => {
      while (cursor < candidates.length) {
        const tab = candidates[cursor]
        cursor += 1
        await attachTab(tab)
      }
    })
    const attachAll = Promise.all(workers)
    trace.attachAll = attachAll
    await Promise.race([attachAll, new Promise((resolve) => setTimeout(resolve, 3000))])
    for (const [tabId, tab] of trace.tabs) {
      trace.actions.push({
        stepId: nextStepId(),
        ts: trace.startedAt,
        action: "context",
        context: true,
        url: tab.url,
        title: tab.title,
        tabId,
        target: { selector: "", tag: "", text: tab.title },
        ancestors: [],
        requestIds: [],
      })
    }
    return {
      ok: true,
      recording: true,
      traceId,
      startedAt: trace.startedAt,
      scope,
      tabs: [...trace.tabs.values()],
      skippedTabs: trace.skippedTabs,
      pendingTabs: Math.max(0, candidates.length - trace.tabs.size - trace.skippedTabs.length),
      options: trace.options,
      ...(trace.tabs.size ? {} : { warning: "No http(s) tab was attached. Close DevTools / the old 0.2.9 Yunti extension, then retry." }),
    }
  }

  function nextStepId() {
    trace.nextStepNumber += 1
    return `s${String(trace.nextStepNumber).padStart(4, "0")}`
  }

  function handleDebuggerEvent(source, method, params = {}) {
    if (!trace || trace.stopped) return
    const tabId = Number(source?.tabId)
    if (!tabId || !trace.attachedTabs.has(tabId)) return
    if (method === "Network.requestWillBeSent") return onRequestWillBeSent(tabId, params)
    if (method === "Network.requestWillBeSentExtraInfo") return onRequestExtraInfo(tabId, params)
    if (method === "Network.responseReceived") return onResponseReceived(tabId, params)
    if (method === "Network.loadingFinished") return onLoadingFinished(tabId, params)
    if (method === "Network.loadingFailed") return onLoadingFailed(tabId, params)
  }

  function requestRecord(tabId, requestId) {
    return trace.requestMap.get(`${tabId}:${requestId}`)
  }

  function onRequestWillBeSent(tabId, params) {
    if (trace.requests.length >= MAX_REQUESTS) {
      trace.truncated.requests = true
      return
    }
    const request = params.request || {}
    const record = {
      tabId,
      requestId: params.requestId,
      url: request.url || "",
      method: request.method || "GET",
      resourceType: params.type || "",
      frameId: params.frameId ?? null,
      initiator: params.initiator?.type || "",
      requestHeaders: trace.options.includeRequestHeaders ? { ...(request.headers || {}) } : {},
      requestBody: null,
      responseHeaders: {},
      status: 0,
      statusText: "",
      responseMimeType: request.mimeType || "",
      responseBody: null,
      responseBodyBase64: false,
      redirectURL: params.redirectResponse?.url || "",
      startedAt: new Date(now()).toISOString(),
      startedAtMs: now(),
      durationMs: 0,
      stepId: trace.currentStepId,
    }
    trace.requestMap.set(`${tabId}:${params.requestId}`, record)
    trace.requests.push(record)
    if (record.requestBody == null && request.postData != null) {
      record.requestBody = truncateText(request.postData)
    }
  }

  function onRequestExtraInfo(tabId, params) {
    const record = requestRecord(tabId, params.requestId)
    if (!record || !trace.options.includeRequestHeaders) return
    record.requestHeaders = { ...(params.headers || {}), ...record.requestHeaders }
  }

  function onResponseReceived(tabId, params) {
    const record = requestRecord(tabId, params.requestId)
    if (!record) return
    const response = params.response || {}
    record.status = Number(response.status) || 0
    record.statusText = response.statusText || ""
    record.responseMimeType = response.mimeType || record.responseMimeType
    if (trace.options.includeResponseHeaders) {
      record.responseHeaders = { ...(response.headers || {}) }
    }
  }

  function onLoadingFinished(tabId, params) {
    const record = requestRecord(tabId, params.requestId)
    if (!record) return
    record.durationMs = Math.max(0, now() - record.startedAtMs)
    const task = captureBodies(tabId, params.requestId, record).finally(() => {
      bodyTasks.delete(task)
    })
    bodyTasks.add(task)
  }

  function onLoadingFailed(tabId, params) {
    const record = requestRecord(tabId, params.requestId)
    if (!record) return
    record.durationMs = Math.max(0, now() - record.startedAtMs)
    record.error = params.errorText || "loading failed"
  }

  async function captureBodies(tabId, requestId, record) {
    if (trace.options.includeBodies) {
      try {
        const body = await chromeDebuggerSendCommand(
          { tabId },
          "Network.getResponseBody",
          { requestId },
          { timeoutMs: 5_000 }
        )
        if (body?.body !== undefined) {
          if (body.base64Encoded) {
            record.responseBody = body.body
            record.responseBodyBase64 = true
          } else {
            record.responseBody = truncateText(body.body)
          }
        }
      } catch {}
    }
    if (record.requestBody == null) {
      try {
        const post = await chromeDebuggerSendCommand(
          { tabId },
          "Network.getRequestPostData",
          { requestId },
          { timeoutMs: 5_000 }
        )
        if (post?.postData) record.requestBody = truncateText(post.postData)
      } catch {}
    }
  }

  async function captureScreenshot(tabId, action) {
    if (!trace.options.screenshots || trace.screenshots >= MAX_SCREENSHOTS) {
      if (trace.screenshots >= MAX_SCREENSHOTS) trace.truncated.screenshots = true
      return null
    }
    // Only user interactions need a screenshot. Scroll panels are huge, and
    // navigate/open actions fire while the next document is still blank.
    if (!["click", "fill", "select", "key", "submit"].includes(action.action)) return null
    // Capture through the extension API instead of CDP Page.captureScreenshot:
    // on Windows the debugger capture occasionally flashes the page white
    // (compositor surface readback), which users see as flicker. captureVisibleTab
    // reads the already-visible tab the person is operating.
    const tab = trace.tabs.get(tabId)
    const windowId = Number(tab?.windowId)
    if (!Number.isFinite(windowId)) return null
    try {
      const [active] = await chromeApi.tabs.query({ windowId, active: true })
      if (Number(active?.id) !== tabId) return null
      const dataUrl = await chromeApi.tabs.captureVisibleTab(windowId, { format: "jpeg", quality: 65 })
      const base64 = String(dataUrl || "").split(",")[1]
      if (!base64) return null
      trace.screenshots += 1
      return base64
    } catch (error) {
      trace.screenshotError = error?.message || String(error)
      return null
    }
  }

  function handleActionMessage(message, sender) {
    if (!trace || trace.stopped) return false
    if (message?.traceId && message.traceId !== trace.traceId) return false
    const raw = message?.action || {}
    const tabId = Number(sender?.tab?.id || raw.tabId)
    if (!Number.isFinite(tabId) || !trace.attachedTabs.has(tabId)) return false
    // A single scroll gesture can surface as several events from nested
    // scroll containers. Collapse consecutive identical positions so learning
    // data does not repeat the same step.
    const actionName = String(raw.action || "unknown")
    const previous = trace.actions.at(-1)
    if (
      actionName === "scroll" &&
      previous?.action === "scroll" &&
      previous.tabId === tabId &&
      previous.target?.selector === raw.target?.selector &&
      JSON.stringify(previous.scroll || {}) === JSON.stringify(raw.scroll || {}) &&
      Math.abs(now() - Date.parse(previous.ts)) < 500
    ) {
      trace.currentStepId = previous.stepId
      return true
    }
    const stepId = nextStepId()
    trace.currentStepId = stepId
    trace.lastActionAtMs = now()
    actionChain = actionChain
      .then(async () => {
        const action = {
          stepId,
          ts: raw.ts || new Date(now()).toISOString(),
          action: String(raw.action || "unknown"),
          url: raw.url || "",
          title: raw.title || "",
          frameUrl: raw.frameUrl || "",
          topFrame: raw.topFrame !== false,
          tabId,
          target: raw.target || {},
          ancestors: raw.ancestors || [],
          value: raw.value,
          inputType: raw.inputType,
          key: raw.key,
          modifiers: raw.modifiers,
          form: raw.form,
          scroll: raw.scroll,
          requestIds: [],
        }
        const screenshot = await captureScreenshot(tabId, action)
        if (screenshot) {
          action.screenshot = `screenshots/step-${stepId.slice(1)}.jpg`
          action._screenshot = screenshot
        }
        action.dom = `dom/step-${stepId.slice(1)}.html`
        trace.actions.push(action)
        if (trace.actions.length >= MAX_ACTIONS) trace.truncated.actions = true
      })
      .catch(() => {})
    return true
  }

  function handleTabUpdated(tabId, changeInfo, tab) {
    if (!trace || trace.stopped || !tab) return
    if (!/^https?:/i.test(String(tab.url || ""))) return
    if (!trace.attachedTabs.has(tabId)) {
      void attachTab(tab)
      return
    }
    const known = trace.tabs.get(tabId)
    trace.tabs.set(tabId, { tabId, windowId: tab.windowId, url: tab.url || "", title: tab.title || "" })
    if (changeInfo.url && known?.url !== changeInfo.url) {
      // Queue navigations behind pending content-script actions so step ids
      // stay in wall-clock order (navigate events used to overtake clicks).
      actionChain = actionChain
        .then(() => {
          if (!trace || trace.stopped) return
          const stepId = nextStepId()
          trace.currentStepId = stepId
          trace.actions.push({
            stepId,
            ts: new Date(now()).toISOString(),
            action: "navigate",
            url: changeInfo.url,
            title: tab.title || "",
            tabId,
            target: { selector: "", tag: "", text: tab.title || "" },
            ancestors: [],
            requestIds: [],
            dom: null,
            screenshot: null,
          })
        })
        .catch(() => {})
    }
  }

  function handleTabCreated(tab) {
    if (!trace || trace.stopped) return
    void attachTab(tab)
  }

  function handleTabRemoved(tabId) {
    if (!trace || trace.stopped) return
    trace.attachedTabs.delete(tabId)
    trace.tabs.delete(tabId)
  }

  function assignRequestSteps() {
    // Correlate inside the same tab: a request from tab A must not be attached
    // to the latest action of tab B (that made background tabs pollute steps).
    const actions = [...trace.actions].sort((left, right) => Date.parse(left.ts) - Date.parse(right.ts))
    const byTab = new Map()
    for (const action of actions) {
      if (!byTab.has(action.tabId)) byTab.set(action.tabId, [])
      byTab.get(action.tabId).push(action)
    }
    for (const request of trace.requests) {
      const scoped = byTab.get(request.tabId) || []
      let stepId = null
      for (const action of scoped) {
        if (Date.parse(action.ts) <= request.startedAtMs) stepId = action.stepId
        else break
      }
      request.stepId = stepId
      if (stepId) {
        const action = trace.actions.find((item) => item.stepId === stepId)
        if (action) action.requestIds.push(request.requestId)
      }
    }
  }

  async function upload(traceId, name, base64) {
    // Bridge JSON bodies are limited; append large artifacts in chunks so a
    // multi-megabyte HAR or screenshot cannot stall or be rejected.
    const chunkSize = 1_000_000
    let offset = 0
    let bytes = 0
    while (offset < base64.length) {
      const chunk = base64.slice(offset, offset + chunkSize)
      const result = await Promise.race([
        postBridge("/extension/trace-artifact", {
          traceId,
          name,
          dataBase64: chunk,
          append: offset > 0,
        }),
        new Promise((_resolve, reject) =>
          setTimeout(() => reject(new Error("trace artifact upload timed out")), 10_000)
        ),
      ])
      bytes += Number(result?.bytes) || 0
      offset += chunk.length
    }
    return { bytes }
  }

  async function stop() {
    if (!trace || trace.stopped) {
      const error = new Error("YUNTI_TRACE_NOT_ACTIVE: there is no recording to stop.")
      error.code = "YUNTI_TRACE_NOT_ACTIVE"
      throw error
    }
    trace.stopped = true
    const current = trace
    await chromeApi.storage.local.set({ [STORAGE_KEY]: null }).catch(() => {})
    if (current.attachAll) {
      await Promise.race([
        current.attachAll.catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, 5000)),
      ])
    }
    await actionChain.catch(() => {})
    await Promise.allSettled([...bodyTasks])
    assignRequestSteps()

    for (const action of current.actions.filter((item) => item.action !== "open" && item.action !== "navigate")) {
      action.dom = action.dom || `dom/step-${action.stepId.slice(1)}.html`
    }
    const ndjson = current.actions
      .map((action) => {
        const { _screenshot, ...rest } = action
        return JSON.stringify({
          ...rest,
          target: { ...action.target, outerHTML: undefined },
          ancestors: undefined,
        })
      })
      .join("\n")

    const domFiles = current.actions
      .filter((action) => action.dom)
      .map((action) => ({
        name: action.dom,
        text: domDocument(action),
      }))

    const screenshotFiles = []
    for (const action of current.actions) {
      if (!action.screenshot || !action._screenshot) continue
      screenshotFiles.push({ name: action.screenshot, base64: action._screenshot })
      delete action._screenshot
    }

    const har = buildHar({
      traceId: current.traceId,
      startedAt: current.startedAt,
      requests: current.requests,
    })
    const endedAt = new Date(now()).toISOString()
    const manifest = buildTraceManifest({
      traceId: current.traceId,
      startedAt: current.startedAt,
      endedAt,
      options: current.options,
      tabs: [...current.tabs.values()],
      actions: current.actions,
      requests: current.requests,
      truncated: current.truncated,
    })
    const report = buildTraceReport({
      traceId: current.traceId,
      startedAt: current.startedAt,
      endedAt,
      actions: current.actions,
      requests: current.requests,
    })

    try {
      await upload(current.traceId, "actions.ndjson", utf8ToBase64(ndjson))
      await upload(current.traceId, "network.har", utf8ToBase64(JSON.stringify(har)))
      for (const file of domFiles) await upload(current.traceId, file.name, utf8ToBase64(file.text))
      for (const file of screenshotFiles) await upload(current.traceId, file.name, file.base64)
      const finalized = await postBridge("/extension/trace-finalize", {
        traceId: current.traceId,
        manifest,
        report,
      })
      await chromeApi.storage.local.set({
        yuntiTraceLast: {
          traceId: current.traceId,
          path: finalized?.path || null,
          endedAt,
          counts: manifest.counts,
          actionCount: current.actions.length,
          requestCount: current.requests.length,
        },
      }).catch(() => {})
      trace = null
      return {
        ok: true,
        saved: true,
        traceId: current.traceId,
        path: finalized?.path || null,
        files: finalized?.files ?? null,
        bytes: finalized?.bytes ?? null,
        counts: manifest.counts,
        actionCount: current.actions.length,
        requestCount: current.requests.length,
        tabs: [...current.tabs.values()],
        truncated: current.truncated,
      }
    } finally {
      for (const tabId of current.attachedTabs) {
        try {
          await detachCdpTab(tabId, null, "trace_recorded")
        } catch {}
      }
      trace = null
    }
  }

  function status() {
    if (!trace) return { ok: true, recording: false }
    return {
      ok: true,
      recording: true,
      traceId: trace.traceId,
      startedAt: trace.startedAt,
      durationMs: now() - trace.startedAtMs,
      tabs: [...trace.tabs.values()],
      counts: { actions: trace.actions.length, requests: trace.requests.length, screenshots: trace.screenshots },
      screenshotError: trace.screenshotError || null,
      truncated: trace.truncated,
    }
  }

  function installListeners() {
    chromeApi.debugger?.onEvent?.addListener((source, method, params) => {
      if (String(method || "").startsWith("Network.")) handleDebuggerEvent(source, method, params)
    })
    chromeApi.tabs?.onUpdated?.addListener((tabId, changeInfo, tab) => handleTabUpdated(tabId, changeInfo, tab))
    chromeApi.tabs?.onCreated?.addListener((tab) => handleTabCreated(tab))
    chromeApi.tabs?.onRemoved?.addListener((tabId) => handleTabRemoved(tabId))
  }

  installListeners()

  return {
    start,
    stop,
    status,
    isRecording,
    handleActionMessage,
    handleDebuggerEvent,
  }
}
