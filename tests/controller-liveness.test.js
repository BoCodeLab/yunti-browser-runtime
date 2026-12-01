import test from "node:test"
import assert from "node:assert/strict"
import { BridgeHub } from "../mcp/server.js"

function registerController(hub, id = "controller-1") {
  hub.registerSession({
    browserSessionId: id,
    userId: "local",
    kind: "browser_controller",
    browserInstanceId: "b1",
    liveTabIds: [11],
  })
}

test("a request no controller poll can receive fails fast as controller-unresponsive", async () => {
  const hub = new BridgeHub({ controllerDeliveryGraceMs: 100 })
  registerController(hub)

  const startedAt = Date.now()
  await assert.rejects(
    hub.callTool("yunti_list_browser_targets", { userId: "local" }, 5000),
    (error) => {
      assert.equal(error.structuredFailure?.code, "YUNTI_CONTROLLER_UNRESPONSIVE")
      assert.equal(error.structuredFailure?.retryable, true)
      assert.equal(error.structuredFailure?.retryBudget, 1)
      return true
    }
  )
  const elapsed = Date.now() - startedAt
  assert.ok(elapsed < 2000, `expected a fast failure, took ${elapsed}ms`)
  assert.equal(hub.controllerNoPollerCount, 1)
  assert.equal(hub.pendingRequests.size, 0)
  assert.equal(hub.sessions.get("controller-1").queue.length, 0)
  assert.equal(
    hub.activityEvents.at(-1)?.status,
    "no-poller",
    "the fast failure is recorded in activity"
  )
})

test("a waiting controller poll receives the request instead of the fast failure", async () => {
  const hub = new BridgeHub({ controllerDeliveryGraceMs: 100 })
  registerController(hub)

  const pollPromise = hub.poll("controller-1", 1000)
  const call = hub.callTool("yunti_list_browser_targets", { userId: "local" }, 5000)
  const event = await pollPromise
  assert.equal(event.type, "tool_request")
  assert.equal(event.tool, "yunti_list_browser_targets")

  hub.submitResult({
    browserSessionId: "controller-1",
    requestId: event.id,
    ok: true,
    result: { pages: [] },
  })
  await call
  assert.equal(hub.controllerNoPollerCount, 0)
})

test("a poll arriving inside the delivery grace picks up the queued request", async () => {
  const hub = new BridgeHub({ controllerDeliveryGraceMs: 1000 })
  registerController(hub)

  const call = hub.callTool("yunti_list_browser_targets", { userId: "local" }, 5000)
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.equal(hub.sessions.get("controller-1").queue.length, 1)

  const event = await hub.poll("controller-1", 1000)
  assert.equal(event.type, "tool_request")
  hub.submitResult({
    browserSessionId: "controller-1",
    requestId: event.id,
    ok: true,
    result: { pages: [] },
  })
  await call
  assert.equal(hub.controllerNoPollerCount, 0)
})

test("a late result after the fast failure is ignored", async () => {
  const hub = new BridgeHub({ controllerDeliveryGraceMs: 100 })
  registerController(hub)

  const call = hub.callTool("yunti_list_browser_targets", { userId: "local" }, 5000)
  const requestId = [...hub.pendingRequests.keys()][0]
  await assert.rejects(call, /YUNTI_CONTROLLER_UNRESPONSIVE/)

  const late = hub.submitResult({
    browserSessionId: "controller-1",
    requestId,
    ok: true,
    result: { pages: [] },
  })
  assert.equal(late.accepted, false)
})

test("controller poll timing is recorded for diagnostics", async () => {
  const hub = new BridgeHub({ controllerDeliveryGraceMs: 100 })
  registerController(hub)

  const first = hub.poll("controller-1", 50)
  await first
  const session = hub.sessions.get("controller-1")
  assert.ok(session.lastPollerSeenAt > 0)
  await new Promise((resolve) => setTimeout(resolve, 20))
  const second = hub.poll("controller-1", 50)
  await second
  assert.ok(session.pollerGapMs > 0)
})
