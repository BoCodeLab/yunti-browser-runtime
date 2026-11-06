// Bridge owner watch: a proxy-mode MCP process must not forward forever to a
// dead port. If the current owner disappears (it was another agent's process,
// or the bridge-only service stopped), this watcher probes /health and, after
// consecutive failures, tries to become the owner itself. The first successful
// election wins; the loser keeps retrying harmlessly.

export function createOwnerWatch({
  host = "127.0.0.1",
  port,
  bridgeToken = "",
  intervalMs = 5_000,
  failuresBeforeTakeover = 2,
  startOwner,
  onOwner = () => {},
  onError = () => {},
  fetchImpl = globalThis.fetch,
  setTimeoutImpl = setTimeout,
  clearTimeoutImpl = clearTimeout,
} = {}) {
  let timer = null
  let stopped = false
  let running = false
  let failures = 0

  function healthUrl() {
    const probeHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host
    return `http://${probeHost}:${port}/health`
  }

  async function isBridgeReachable() {
    try {
      const response = await fetchImpl(healthUrl(), {
        headers: bridgeToken ? { "x-yunti-browser-token": bridgeToken } : {},
      })
      return Boolean(response?.ok)
    } catch {
      return false
    }
  }

  async function checkNow() {
    if (stopped || running) return { skipped: true }
    running = true
    try {
      if (await isBridgeReachable()) {
        failures = 0
        return { reachable: true, failures }
      }
      failures += 1
      if (failures < Math.max(1, Number(failuresBeforeTakeover) || 1)) {
        return { reachable: false, failures, takeover: false }
      }
      const next = await startOwner()
      if (next?.mode === "owner" && next.hub) {
        stopped = true
        failures = 0
        onOwner(next)
        return { reachable: false, failures: 0, takeover: true, bridge: next }
      }
      // Another process won the bind race or a transient start failure happened.
      failures = 1
      return { reachable: false, failures, takeover: false }
    } catch (error) {
      onError(error)
      failures = 1
      return { reachable: false, failures, takeover: false, error }
    } finally {
      running = false
      if (!stopped) schedule()
    }
  }

  function schedule() {
    if (stopped) return
    timer = setTimeoutImpl(() => {
      void checkNow()
    }, Math.max(250, Number(intervalMs) || 1000))
  }

  return {
    start() {
      if (stopped) return false
      if (!timer) schedule()
      return true
    },
    stop() {
      stopped = true
      if (timer) clearTimeoutImpl(timer)
      timer = null
    },
    checkNow,
    state() {
      return { stopped, failures, running }
    },
  }
}
