export const DIAGNOSTICS_VERSION = "observe-stages-v1"

const STAGES = [
  "execution_start", "route_start", "route_ready", "message_sent", "content_received",
  "candidates_start", "candidates_done", "describe_start", "describe_done",
  "scroll_scan_start", "scroll_candidates_done", "scroll_scan_done", "content_done",
  "message_replied", "bridge_post_start",
]
const CONTENT_STAGES = new Set(STAGES.slice(4, 13))
const COUNT_KEYS = ["candidateCount", "returnedElements", "scrollCandidateCount", "scrollableCount"]

// Only stages, finite counters and local durations cross the diagnostic channel.
// There is deliberately no place for URLs, DOM text, field values or credentials.
export function createOperationDiagnostics({ now = () => performance.now(), limit = 100 } = {}) {
  const active = new Map()

  function begin(operationId, tabId) {
    const startedAt = now()
    const stages = []
    const counts = {}
    let lastRank = -1, lastProgressAt = startedAt, lastStage = "execution_start"
    let sequence = 0, contentElapsedMs = 0, documentTimeOrigin = null, closed = false

    function mark(stage, details = {}, source = "background") {
      if (closed || !STAGES.includes(stage)) return false
      const at = now()
      const elapsedMs = Math.max(0, Math.round(at - startedAt))
      const sourceElapsedMs = source === "content" ? details.elapsedMs : elapsedMs
      const previous = stages.findLast((entry) => entry.source === source)
      if (!stages.some((entry) => entry.stage === stage)) {
        stages.push({ stage, source, elapsedMs, sourceElapsedMs,
          durationMs: Math.max(0, Math.round(sourceElapsedMs - (previous?.sourceElapsedMs || 0))) })
      }
      const rank = STAGES.indexOf(stage)
      if (rank >= lastRank) {
        lastRank = rank
        lastStage = stage
        lastProgressAt = at
      }
      for (const key of COUNT_KEYS) {
        const value = details.counts?.[key]
        if (Number.isSafeInteger(value) && value >= 0 && value <= 10_000_000) counts[key] = value
      }
      return true
    }

    function accept(message, sender) {
      if (closed || message?.operationId !== operationId || sender?.tab?.id !== tabId || sender.frameId !== 0) return false
      if (!CONTENT_STAGES.has(message.stage) || !Number.isInteger(message.sequence) || message.sequence <= sequence || message.sequence > 32) return false
      if (!Number.isFinite(message.elapsedMs) || message.elapsedMs < contentElapsedMs || message.elapsedMs > 120_000) return false
      if (!Number.isFinite(message.documentTimeOrigin) || message.documentTimeOrigin <= 0) return false
      if (documentTimeOrigin !== null && documentTimeOrigin !== message.documentTimeOrigin) return false
      documentTimeOrigin = message.documentTimeOrigin
      sequence = message.sequence
      contentElapsedMs = message.elapsedMs
      return mark(message.stage, message, "content")
    }

    const operation = {
      mark,
      accept,
      snapshot: () => ({
        diagnosticsVersion: DIAGNOSTICS_VERSION, operationId, lastStage,
        elapsedMs: Math.max(0, Math.round(now() - startedAt)),
        lastProgressAgeMs: Math.max(0, Math.round(now() - lastProgressAt)),
        documentTimeOrigin, stages: stages.map((entry) => ({ ...entry })), counts: { ...counts },
      }),
      close: () => { closed = true; if (active.get(operationId) === operation) active.delete(operationId) },
    }
    active.get(operationId)?.close()
    while (active.size >= limit) active.values().next().value.close()
    active.set(operationId, operation)
    mark("execution_start")
    return operation
  }

  return {
    begin,
    receive: (message, sender) => active.get(message?.operationId)?.accept(message, sender) || false,
    clear: () => { for (const operation of active.values()) operation.close() },
  }
}
