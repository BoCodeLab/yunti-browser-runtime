import { createCdpController } from "./cdp.js"
import { installNetworkMonitor } from "./network-monitor.js"
import { createSessionManager } from "./session-manager.js"
import { createToolDispatcher } from "./tool-handlers.js"
import { createHumanTraceRecorder } from "./human-trace-recorder.js"
import { createVideoRecorder } from "./video-recorder.js"
import { installSettingsCacheInvalidation } from "./settings.js"

const BRIDGE_RECOVERY_ALARM_NAME = "yunti_bridge_recovery"
const FAST_RECOVERY_DELAYS_MS = [1000, 3000, 8000, 15000, 30000]

const sessionManager = createSessionManager()
// A restarted MV3 worker has no in-memory tool state. Report any persisted
// in-flight request as uncertain before the controller registers again, so the
// caller gets a structured failure instead of a bare bridge timeout.
void sessionManager.recoverInterruptedTools().catch(() => null)
const videoRecorder = createVideoRecorder()
const {
  forwardConsoleEvent,
  postBridge,
  sessionsByTab,
} = sessionManager

const cdp = createCdpController({
  sessionsByTab,
  postBridge,
  forwardConsoleEvent,
})

const { detachCdpTab, installCdpEventForwarder } = cdp
const humanTraceRecorder = createHumanTraceRecorder({ cdp, sessionsByTab, postBridge })
const { executeToolRequest } = createToolDispatcher({
  sessionsByTab,
  postBridge,
  ensureTabRegistered: sessionManager.ensureTabRegistered,
  cdp,
  sessionManager,
  videoRecorder,
  humanTraceRecorder,
  getPlatformMatches: sessionManager.getPlatformMatches,
  getCaptureDiagnostics: sessionManager.getCaptureDiagnostics,
})

sessionManager.setToolRequestHandler(executeToolRequest)

const networkMonitor = installNetworkMonitor({
  sessionsByTab,
  postBridge,
  getPlatformMatches: sessionManager.getPlatformMatches,
})
if (networkMonitor?.getCaptureDiagnostics) {
  sessionManager.setCaptureDiagnosticsProvider(networkMonitor.getCaptureDiagnostics)
}
installCdpEventForwarder()
installSettingsCacheInvalidation()

chrome.tabs.onRemoved.addListener((tabId) => {
  void detachCdpTab(tabId, null, "tab_removed").catch(() => {})
  void sessionManager.forgetTab(tabId, "tab_removed").catch(() => {})
})

chrome.tabs.onActivated.addListener(({ tabId }) => {
  void sessionManager.activateTab(tabId)
  void sessionManager.ensureTabRegistered(tabId, { reason: "tab_activated" }).catch(() => {})
})

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status !== "complete") return
  void sessionManager.ensureTabRegistered(tabId, {
    tab,
    reason: "tab_updated_complete",
  }).catch(() => {})
})

chrome.runtime.onInstalled.addListener(() => {
  recoverBrowserController("extension_installed")
})

chrome.runtime.onStartup.addListener(() => {
  recoverBrowserController("browser_startup")
})

chrome.storage?.onChanged?.addListener((changes, areaName) => {
  if (areaName !== "local") return
  if (!changes.bridgeUrl && !changes.bridgeToken && !changes.localUserId) return
  recoverBrowserController("bridge_settings_changed")
})

chrome.alarms?.onAlarm?.addListener((alarm) => {
  if (alarm?.name !== BRIDGE_RECOVERY_ALARM_NAME) return
  recoverBrowserController("bridge_recovery_alarm")
})

// The offscreen recorder posts its finished blob back here. This listener only
// settles the pending stop promise, so it never answers the message itself.
chrome.runtime.onMessage.addListener((message) => {
  if (message?.type === "yunti_recording_done") {
    videoRecorder.handleOffscreenMessage(message)
  }
  return false
})

// Human demonstration events are captured by the content script and routed to
// the trace recorder; they do not need a bridge round trip.
chrome.runtime.onMessage.addListener((message, sender) => {
  if (message?.type === "yunti_human_action" && humanTraceRecorder.isRecording()) {
    humanTraceRecorder.handleActionMessage(message, sender)
  }
  return false
})

// Popup controls for the human demonstration recorder. The popup talks to the
// service worker directly so recording never needs an agent or the bridge.
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type !== "yunti_trace_control") return false
  void handleHumanTraceControl(message).then(sendResponse, (error) =>
    sendResponse({ ok: false, error: error?.message || String(error) })
  )
  return true
})

async function handleHumanTraceControl(message) {
  if (message.action === "start") return humanTraceRecorder.start(message.options || {})
  if (message.action === "stop") return humanTraceRecorder.stop()
  const status = humanTraceRecorder.status()
  if (status.recording) return status
  const { yuntiTraceLast } = await chrome.storage.local.get("yuntiTraceLast")
  return { ...status, last: yuntiTraceLast || null }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // Handled by the trace-control listener above; the generic session router
  // would otherwise answer "unknown message" first and win the response race.
  if (message?.type === "yunti_trace_control") return false
  void sessionManager.handleMessage(message, sender).then(sendResponse, (error) =>
    sendResponse({ ok: false, error: error?.message || String(error) })
  )
  return true
})

function recoverBrowserController(reason) {
  void sessionManager.registerBrowserController(reason).catch(() => {})
}

function scheduleBridgeRecovery() {
  if (chrome.alarms?.create) {
    chrome.alarms.create(BRIDGE_RECOVERY_ALARM_NAME, {
      delayInMinutes: 0.5,
      periodInMinutes: 0.5,
    })
  }
  for (const delayMs of FAST_RECOVERY_DELAYS_MS) {
    setTimeout(() => recoverBrowserController(`bridge_recovery_fast_${delayMs}`), delayMs)
  }
}

recoverBrowserController("background_started")
scheduleBridgeRecovery()
