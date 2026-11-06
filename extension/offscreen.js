// Offscreen recorder document. MediaRecorder needs a document context, so the
// service worker hands it a tabCapture stream id and receives one data URL back
// when recording stops. Everything is bounded by duration and byte limits.

import { pickRecordingMimeType } from "./recording-state.js"

let recorder = null
let chunks = []
let startedAt = 0
let totalBytes = 0
let truncated = false
let timer = null

function base64FromBytes(bytes) {
  let binary = ""
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000))
  }
  return btoa(binary)
}

async function startRecording(message) {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: false,
    video: {
      mandatory: {
        chromeMediaSource: "tab",
        chromeMediaSourceId: String(message.streamId || ""),
      },
    },
  })
  const chosen = pickRecordingMimeType((mime) => MediaRecorder.isTypeSupported(mime))
  const mimeType = chosen.mimeType
  const extension = chosen.extension
  recorder = new MediaRecorder(stream, { mimeType })
  chunks = []
  totalBytes = 0
  truncated = false
  startedAt = Date.now()
  recorder.ondataavailable = (event) => {
    if (!event.data || !event.data.size) return
    totalBytes += event.data.size
    chunks.push(event.data)
    if (totalBytes >= Number(message.maxBytes || 20 * 1024 * 1024) && recorder.state === "recording") {
      truncated = true
      recorder.stop()
    }
  }
  recorder.onstop = async () => {
    clearTimeout(timer)
    for (const track of stream.getTracks()) track.stop()
    try {
      const blob = new Blob(chunks, { type: recorder.mimeType || "video/webm" })
      const bytes = new Uint8Array(await blob.arrayBuffer())
      await chrome.runtime.sendMessage({
        type: "yunti_recording_done",
        ok: true,
        filename: `yunti-recording-${Date.now()}.${extension}`,
        mimeType: blob.type || "video/webm",
        dataUrl: `data:${blob.type || "video/webm"};base64,${base64FromBytes(bytes)}`,
        bytes: bytes.length,
        truncated,
        durationMs: Date.now() - startedAt,
      })
    } catch (error) {
      await chrome.runtime.sendMessage({
        type: "yunti_recording_done",
        ok: false,
        error: error?.message || String(error),
      })
    } finally {
      recorder = null
    }
  }
  recorder.start(1000)
  timer = setTimeout(() => {
    if (recorder?.state === "recording") recorder.stop()
  }, Number(message.maxDurationMs || 30_000))
  return { ok: true }
}

function stopRecording() {
  if (recorder?.state === "recording") {
    recorder.stop()
    return { ok: true }
  }
  return { ok: false, error: "no recording is active" }
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === "yunti_offscreen_start") {
    startRecording(message).then(sendResponse, (error) =>
      sendResponse({ ok: false, error: error?.message || String(error) })
    )
    return true
  }
  if (message?.type === "yunti_offscreen_stop") {
    sendResponse(stopRecording())
    return false
  }
  return false
})
