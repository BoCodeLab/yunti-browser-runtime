// Service-worker side of task recording. It owns offscreen document lifecycle,
// the tabCapture stream id, the pending stop promise and the download call. The
// media pipeline itself lives in offscreen.js (MediaRecorder needs a document).

import {
  MAX_RECORDING_BYTES,
  normalizeRecordingStart,
  shouldStopForSize,
  formatRecordingResult,
} from "./recording-state.js"

const OFFSCREEN_PATH = "offscreen.html"
const STOP_TIMEOUT_MS = 35_000

export function createVideoRecorder({ chromeApi = globalThis.chrome } = {}) {
  let active = null
  let pendingStop = null
  let lastResult = null

  async function ensureOffscreenDocument() {
    if (chromeApi.offscreen?.hasDocument) {
      const exists = await chromeApi.offscreen.hasDocument().catch(() => false)
      if (exists) return
    }
    try {
      await chromeApi.offscreen.createDocument({
        url: OFFSCREEN_PATH,
        reasons: ["USER_MEDIA"],
        justification: "Record a browser task tab for human review.",
      })
    } catch (error) {
      const message = error?.message || String(error)
      if (!/single offscreen|already exists/i.test(message)) throw error
    }
  }

  async function post(message) {
    return chromeApi.runtime.sendMessage(message)
  }

  async function start({ tabId, maxDurationMs, filename } = {}) {
    if (active) {
      const error = new Error("YUNTI_RECORDING_ACTIVE: stop the current recording before starting another one.")
      error.code = "YUNTI_RECORDING_ACTIVE"
      throw error
    }
    const targetTabId = Number(tabId)
    if (!Number.isFinite(targetTabId) || targetTabId <= 0) {
      throw new Error("yunti_record_video start requires a concrete tab")
    }
    if (typeof chromeApi.tabCapture?.getMediaStreamId !== "function") {
      const error = new Error("YUNTI_VIDEO_UNSUPPORTED: this browser does not expose chrome.tabCapture.")
      error.code = "YUNTI_VIDEO_UNSUPPORTED"
      throw error
    }
    const options = normalizeRecordingStart({ maxDurationMs, filename })
    await ensureOffscreenDocument()
    let streamId
    try {
      streamId = await chromeApi.tabCapture.getMediaStreamId({ targetTabId })
    } catch (cause) {
      // Chrome only grants tabCapture after the extension was invoked on that
      // tab (activeTab). The raw error is opaque, so surface the recovery step.
      const error = new Error(
        `YUNTI_VIDEO_REQUIRES_INVOCATION: Chrome requires the extension to be invoked on the target tab before capturing it. Click the Yunti toolbar icon on that tab once, keep it active, then retry. (${cause?.message || cause})`
      )
      error.code = "YUNTI_VIDEO_REQUIRES_INVOCATION"
      error.structuredFailure = {
        code: "YUNTI_VIDEO_REQUIRES_INVOCATION",
        retryable: true,
        retryBudget: 1,
        recoveryAction: "invoke_extension_on_tab_then_retry",
        resultUncertain: false,
        recoverable: true,
        recoveryHint: {
          reason: "activeTab-permission-required",
          nextAction: "click-toolbar-icon-on-tab",
          recommendedTools: ["yunti_record_video"],
        },
      }
      throw error
    }
    lastResult = null
    let resolveDone
    const done = new Promise((resolve) => {
      resolveDone = resolve
    })
    pendingStop = { promise: done, resolve: resolveDone }
    active = { tabId: targetTabId, startedAt: Date.now(), ...options }
    const response = await post({
      type: "yunti_offscreen_start",
      streamId,
      maxDurationMs: options.maxDurationMs,
      maxBytes: MAX_RECORDING_BYTES,
    })
    if (!response?.ok) {
      active = null
      pendingStop = null
      throw new Error(response?.error || "The offscreen recorder refused to start.")
    }
    return {
      ok: true,
      recording: true,
      tabId: targetTabId,
      maxDurationMs: options.maxDurationMs,
      filename: options.filename,
      startedAt: new Date(active.startedAt).toISOString(),
    }
  }

  async function stop() {
    if (!active || !pendingStop) {
      const error = new Error("YUNTI_RECORDING_NOT_ACTIVE: there is no recording to stop.")
      error.code = "YUNTI_RECORDING_NOT_ACTIVE"
      throw error
    }
    const stopPromise = pendingStop
    const startedAt = active.startedAt
    active = null
    await post({ type: "yunti_offscreen_stop" })
    const completed = await Promise.race([
      stopPromise.promise,
      new Promise((resolve) => setTimeout(() => resolve({ ok: false, error: "recording stop timed out" }), STOP_TIMEOUT_MS)),
    ])
    if (!completed?.ok) {
      throw new Error(`YUNTI_RECORDING_FAILED: ${completed?.error || "the recorder did not return a file"}`)
    }
    if (shouldStopForSize(completed.bytes, MAX_RECORDING_BYTES) && !completed.truncated) {
      completed.truncated = true
    }
    let downloadId = null
    try {
      downloadId = await chromeApi.downloads.download({
        url: completed.dataUrl,
        filename: completed.filename || "yunti-recording.webm",
        saveAs: false,
      })
    } catch (error) {
      const failed = new Error(`YUNTI_RECORDING_DOWNLOAD_FAILED: ${error?.message || String(error)}`)
      failed.code = "YUNTI_RECORDING_DOWNLOAD_FAILED"
      throw failed
    }
    lastResult = formatRecordingResult({
      bytes: completed.bytes,
      truncated: completed.truncated,
      durationMs: Date.now() - startedAt,
      downloadId,
      filename: completed.filename,
    })
    return lastResult
  }

  function handleOffscreenMessage(message) {
    if (message?.type !== "yunti_recording_done") return false
    if (pendingStop?.resolve) pendingStop.resolve(message)
    pendingStop = null
    return true
  }

  return {
    start,
    stop,
    handleOffscreenMessage,
    getLastResult: () => lastResult,
    isRecording: () => Boolean(active),
  }
}
