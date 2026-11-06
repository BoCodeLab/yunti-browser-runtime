const statusEl = document.querySelector("#status")
const bridgeUrlEl = document.querySelector("#bridgeUrl")
const bridgeTokenEl = document.querySelector("#bridgeToken")
const platformMatchesEl = document.querySelector("#platformMatches")
const advancedSettingsEl = document.querySelector("#advancedSettings")
const defaultBridgeUrl = "http://127.0.0.1:48887"
document.querySelector("#save").addEventListener("click", save)
document.querySelector("#refresh").addEventListener("click", refresh)
document.querySelector("#traceStart").addEventListener("click", startTrace)
document.querySelector("#traceStop").addEventListener("click", stopTrace)
document.querySelector("#traceCopy").addEventListener("click", copyTracePath)
document.querySelector("#traceAgent").addEventListener("click", copyAgentPrompt)

let tracePath = ""
let traceSavedId = ""
let traceBusy = false
let traceStopping = false
let traceRefreshing = false
void refreshTrace()
void restoreLastTrace()
setInterval(() => {
  if (!document.hidden) void refreshTrace()
}, 2000)

function renderRecent({ traceId = "", path = "", actions = 0, requests = 0 } = {}) {
  const empty = document.querySelector("#recentEmpty")
  const detail = document.querySelector("#recentDetail")
  const card = document.querySelector("#recentCard")
  if (!traceId) {
    if (empty) empty.hidden = false
    if (detail) detail.hidden = true
    card?.classList.remove("has-recording")
    return
  }
  traceSavedId = traceId
  tracePath = path || ""
  if (empty) empty.hidden = true
  if (detail) detail.hidden = false
  card?.classList.add("has-recording")
  card?.classList.remove("is-empty")
  const idPill = document.querySelector("#traceIdPill")
  const pathPill = document.querySelector("#tracePath")
  const meta = document.querySelector("#traceMeta")
  if (idPill) idPill.textContent = traceId
  if (pathPill) {
    pathPill.textContent = path || "（本次未返回路径）"
    pathPill.title = path || ""
  }
  if (meta) meta.textContent = `动作 ${actions} 个 / 请求 ${requests} 个`
  const copyBtn = document.querySelector("#traceCopy")
  const agentBtn = document.querySelector("#traceAgent")
  if (copyBtn) copyBtn.hidden = !tracePath
  if (agentBtn) agentBtn.hidden = !traceSavedId
}

async function restoreLastTrace() {
  try {
    const stored = await chrome.storage.local.get("yuntiTraceLast")
    const last = stored?.yuntiTraceLast
    if (!last?.traceId || traceSavedId) return
    const actions = last.actionCount ?? last.counts?.actions ?? 0
    const requests = last.requestCount ?? last.counts?.requests ?? 0
    renderRecent({ traceId: last.traceId, path: last.path || "", actions, requests })
  } catch {}
}

async function startTrace() {
  traceBusy = true
  setTraceStatus("正在开始录制...")
  const result = await send({
    type: "yunti_trace_control",
    action: "start",
    options: {
      scope: document.querySelector("#traceScope").value,
      screenshots: document.querySelector("#traceScreenshots").checked,
      includeBodies: document.querySelector("#traceBodies").checked,
      includeRequestHeaders: true,
      includeResponseHeaders: true,
    },
  }, 20000)
  if (!result.ok) {
    traceBusy = false
    setTraceStatus(`开始失败：${result.error || "未知错误"}`)
    return
  }
  traceBusy = false
  renderTrace(result)
}

async function stopTrace() {
  traceBusy = true
  traceStopping = true
  setTraceStatus("正在停止并打包...")
  const result = await send({ type: "yunti_trace_control", action: "stop" }, 30000)
  traceBusy = false
  traceStopping = false
  if (!result.ok) {
    setTraceStatus(`停止失败：${result.error || "未知错误"}`)
    return
  }
  tracePath = result.path || ""
  traceSavedId = result.traceId || ""
  renderRecent({
    traceId: result.traceId || "",
    path: result.path || "",
    actions: result.actionCount || 0,
    requests: result.requestCount || 0,
  })
  setTraceStatus("录制已保存")
}

async function copyAgentPrompt() {
  if (!traceSavedId) return
  const prompt = `我录制了一段操作演示，traceId=${traceSavedId}。请调用 yunti_trace_digest({traceId:"${traceSavedId}"}) 读取我的操作步骤、目标 DOM 与接口请求；需要某一步细节时用 yunti_trace_step。`
  try {
    await navigator.clipboard.writeText(prompt)
    setTraceStatus("已复制给 Agent 的指令，粘贴到对话里即可")
  } catch {
    setTraceStatus("复制失败，请手动复制 traceId：" + traceSavedId)
  }
}

async function copyTracePath() {
  if (!tracePath) return
  try {
    await navigator.clipboard.writeText(tracePath)
    setTraceStatus("产物路径已复制")
  } catch {
    setTraceStatus("复制失败，请手动选择路径文本")
  }
}

async function refreshTrace() {
  if (traceRefreshing) return
  traceRefreshing = true
  try {
    const result = await send({ type: "yunti_trace_control", action: "status" })
    if (!result.ok) return
    renderTrace(result)
    if (!result.recording && result.last && !traceSavedId) {
      renderRecent({
        traceId: result.last.traceId,
        path: result.last.path || "",
        actions: result.last.actionCount ?? result.last.counts?.actions ?? 0,
        requests: result.last.requestCount ?? result.last.counts?.requests ?? 0,
      })
    }
  } finally {
    traceRefreshing = false
  }
}

function renderTrace(result) {
  if (traceBusy || traceStopping) return
  const badge = document.querySelector("#recBadge")
  if (badge) {
    badge.classList.toggle("live", Boolean(result.recording))
    badge.innerHTML = result.recording ? "<i></i>REC" : "<i></i>待机"
  }
  const startBtn = document.querySelector("#traceStart")
  const stopBtn = document.querySelector("#traceStop")
  if (result.recording) {
    startBtn.disabled = true
    stopBtn.disabled = false
    const counts = result.counts || {}
    setTraceStatus(
      `录制中 · 动作 ${counts.actions || 0} · 请求 ${counts.requests || 0} · 截图 ${counts.screenshots || 0}\n${result.traceId}`
    )
  } else {
    startBtn.disabled = false
    stopBtn.disabled = true
    if (!tracePath && document.querySelector("#traceStatus").textContent === "未在录制") return
    if (!tracePath) setTraceStatus("未在录制")
  }
}

function setTraceStatus(text) {
  document.querySelector("#traceStatus").textContent = text
}

void refresh()

async function refresh() {
  const state = await send({ type: "yunti_panel_get_state" }, 5000)
  if (!state.ok) {
    setStatus(state.error || "状态读取失败")
    return
  }
  renderSettings(state.settings || {})
  setStatus(statusText(state))
}

async function save() {
  const state = await send({
    type: "yunti_panel_save_settings",
    settings: {
      bridgeUrl: bridgeUrlEl.value,
      bridgeToken: bridgeTokenEl.value,
      platformMatches: platformMatchesEl.value,
    },
  })
  if (!state.ok) {
    setStatus(state.error || "保存失败")
    return
  }
  renderSettings(state.settings || {})
  setStatus("设置已保存。扩展会自动尝试重新注册可访问页面。")
}

function renderSettings(settings) {
  bridgeUrlEl.value = settings.bridgeUrl || defaultBridgeUrl
  bridgeTokenEl.value = settings.bridgeToken || ""
  const platformMatches = Array.isArray(settings.platformMatches)
    ? settings.platformMatches
    : ["*"]
  advancedSettingsEl.open =
    Boolean(settings.bridgeToken) ||
    (settings.bridgeUrl && settings.bridgeUrl !== defaultBridgeUrl) ||
    platformMatches.some((pattern) => pattern !== "*")
  platformMatchesEl.value = platformMatches.join("\n")
}

function statusText(state) {
  if (state.activeSession) {
    return `页面已连接\n${state.activeSession.title || state.activeSession.url}`
  }
  if (!state.bridge?.ok) {
    return "Bridge 未连接。请确认 Agent MCP 已启动，或运行 yunti-browser-runtime bridge。"
  }
  return "默认无需设置。打开任意 http/https 页面后会自动连接。"
}

function setStatus(text) {
  statusEl.textContent = text
}

function send(message, timeoutMs = 3000) {
  // A missing/busy service worker must not leave the popup stuck on a pending
  // promise; surface a retryable error after a short budget instead.
  return Promise.race([
    Promise.resolve()
      .then(() => chrome.runtime.sendMessage(message))
      .catch((error) => ({ ok: false, error: error?.message || String(error) })),
    new Promise((resolve) =>
      setTimeout(
        () => resolve({ ok: false, error: "扩展后台无响应（超时），请重试" }),
        Math.max(500, Number(timeoutMs) || 3000)
      )
    ),
  ])
}
