// Recording policy: duration and size limits are enforced on both sides of the
// offscreen/SW boundary so a long recording cannot pin memory or produce a
// multi-hundred-megabyte message that never reaches the download call.

export const MAX_RECORDING_MS = 30_000
export const MAX_RECORDING_BYTES = 20 * 1024 * 1024

// Prefer MP4/AVC when the browser can encode it (Chrome 126+ on many builds),
// then fall back to WebM. Feature detection stays in the page/offscreen layer;
// this list keeps the decision testable.
export const RECORDING_MIME_CANDIDATES = Object.freeze([
  { mimeType: "video/mp4;codecs=avc1.42E01E", extension: "mp4" },
  { mimeType: "video/mp4", extension: "mp4" },
  { mimeType: "video/webm;codecs=vp8", extension: "webm" },
  { mimeType: "video/webm", extension: "webm" },
])

export function pickRecordingMimeType(isTypeSupported = () => false) {
  for (const candidate of RECORDING_MIME_CANDIDATES) {
    try {
      if (isTypeSupported(candidate.mimeType)) return candidate
    } catch {
      // Ignore a flaky isTypeSupported and keep trying the next candidate.
    }
  }
  return { mimeType: "video/webm", extension: "webm" }
}

export function recordingExtension(mimeType) {
  return /mp4/i.test(String(mimeType || "")) ? "mp4" : "webm"
}

export function normalizeRecordingStart(args = {}) {
  const requested = Number(args.maxDurationMs)
  const maxDurationMs = Number.isFinite(requested) && requested > 0
    ? Math.max(1000, Math.min(MAX_RECORDING_MS, Math.floor(requested)))
    : MAX_RECORDING_MS
  const base = String(args.filename || `yunti-recording-${Date.now()}`).trim()
  const filename = base.endsWith(".webm") ? base : `${base}.webm`
  return { maxDurationMs, filename: sanitizeFilename(filename) }
}

export function sanitizeFilename(value) {
  const cleaned = String(value || "yunti-recording.webm")
    .replace(/[\\/:*?"<>|]+/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, 120)
  return cleaned || "yunti-recording.webm"
}

export function shouldStopForSize(bytes, maxBytes = MAX_RECORDING_BYTES) {
  return Number(bytes) >= maxBytes
}

export function formatRecordingResult({ bytes, truncated, durationMs, downloadId, filename } = {}) {
  return {
    ok: true,
    saved: true,
    filename: String(filename || ""),
    downloadId: downloadId ?? null,
    bytes: Math.max(0, Math.floor(Number(bytes) || 0)),
    durationMs: Math.max(0, Math.floor(Number(durationMs) || 0)),
    truncated: Boolean(truncated),
    ...(truncated
      ? { nextStepHint: "The recording hit the 20 MB or 30 s cap and was stopped early. Record a shorter segment." }
      : {}),
  }
}
