import test from "node:test"
import assert from "node:assert/strict"
import { BridgeHub, handleJsonRpc } from "../mcp/server.js"
import { hasExplicitPageRoute } from "../mcp/route-policy.js"

const ROUTE_ENV = "YUNTI_BROWSER_REQUIRE_ROUTE"

function withRouteEnforcement(value, fn) {
  return async () => {
    const previous = process.env[ROUTE_ENV]
    if (value === undefined) delete process.env[ROUTE_ENV]
    else process.env[ROUTE_ENV] = value
    try {
      await fn()
    } finally {
      if (previous === undefined) delete process.env[ROUTE_ENV]
      else process.env[ROUTE_ENV] = previous
    }
  }
}

async function completeNext(hub, sessionId, call) {
  const event = await hub.poll(sessionId, 1000)
  assert.equal(event.type, "tool_request")
  hub.submitResult({
    browserSessionId: sessionId,
    requestId: event.id,
    ok: true,
    result: { ok: true },
  })
  return { event, result: await call }
}

test("route field recognition treats only concrete page routes as explicit", () => {
  assert.equal(hasExplicitPageRoute({ pageHandleId: "yunti-tab-1-a-1" }), true)
  assert.equal(hasExplicitPageRoute({ sessionId: "s1" }), true)
  assert.equal(hasExplicitPageRoute({ browserSessionId: "page-1" }), true)
  assert.equal(hasExplicitPageRoute({ tabId: 12 }), true)
  assert.equal(hasExplicitPageRoute({ targetId: "tab-12" }), true)
  assert.equal(hasExplicitPageRoute({ params: { targetId: "tab-12" } }), true)
  assert.equal(hasExplicitPageRoute({ userId: "local" }), false)
  assert.equal(hasExplicitPageRoute({ tabId: 0 }), false)
  assert.equal(hasExplicitPageRoute({ pageHandleId: "   " }), false)
})

test(
  "route enforcement fails closed for a page tool with no route",
  withRouteEnforcement("1", async () => {
    const hub = new BridgeHub()
    hub.registerSession({ browserSessionId: "page-1", userId: "local", tabId: 11, active: true })
    assert.equal(hub.activeSessionByUser.get("local"), "page-1")

    await assert.rejects(
      hub.callTool("yunti_observe_page", { userId: "local" }, 500),
      (error) => {
        assert.equal(error.structuredFailure?.code, "YUNTI_ROUTE_REQUIRED")
        assert.equal(error.structuredFailure?.retryBudget, 0)
        return true
      }
    )

    const call = hub.callTool(
      "yunti_observe_page",
      { browserSessionId: "page-1", userId: "local" },
      1000
    )
    const { event } = await completeNext(hub, "page-1", call)
    assert.equal(event.tool, "yunti_observe_page")
    assert.equal(event.route.tabId, 11)
  })
)

test(
  "sessionId is an explicit route for page tools",
  withRouteEnforcement("1", async () => {
    const hub = new BridgeHub()
    hub.registerSession({
      browserSessionId: "page-1",
      userId: "local",
      tabId: 11,
      sessionId: "s1",
      active: true,
    })

    const call = hub.callTool("yunti_observe_page", { sessionId: "s1", userId: "local" }, 1000)
    const { event } = await completeNext(hub, "page-1", call)
    assert.equal(event.tool, "yunti_observe_page")
    assert.equal(event.route.tabId, 11)
  })
)

test(
  "browser-level tools stay exempt from route enforcement",
  withRouteEnforcement("1", async () => {
    const hub = new BridgeHub()
    hub.registerSession({
      browserSessionId: "controller-1",
      userId: "local",
      kind: "browser_controller",
      browserInstanceId: "b1",
      liveTabIds: [11],
    })

    const call = hub.callTool("yunti_list_browser_targets", { userId: "local" }, 1000)
    const event = await hub.poll("controller-1", 1000)
    assert.equal(event.tool, "yunti_list_browser_targets")
    hub.submitResult({
      browserSessionId: "controller-1",
      requestId: event.id,
      ok: true,
      result: { pages: [] },
    })
    await call
  })
)

test(
  "routed diagnostics require browserSessionId or allSessions",
  withRouteEnforcement("1", async () => {
    const hub = new BridgeHub()
    hub.registerSession({ browserSessionId: "page-1", userId: "local", tabId: 11, active: true })

    await assert.rejects(
      hub.callBridgeLocalTool("yunti_get_network_log", { userId: "local" }),
      /YUNTI_ROUTE_REQUIRED/
    )

    const routed = await hub.callBridgeLocalTool("yunti_get_network_log", {
      userId: "local",
      browserSessionId: "page-1",
    })
    assert.equal(routed.total, 0)

    const all = await hub.callBridgeLocalTool("yunti_get_network_log", {
      userId: "local",
      allSessions: true,
    })
    assert.equal(all.total, 0)
  })
)

test(
  "stdio preflight rejects an un-routed page call before dispatch",
  withRouteEnforcement("1", async () => {
    const hub = new BridgeHub()
    hub.registerSession({ browserSessionId: "page-1", userId: "local", tabId: 11, active: true })

    const response = await handleJsonRpc(
      {
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: { name: "yunti_observe_page", arguments: { userId: "local" } },
      },
      { mode: "owner", hub }
    )
    assert.equal(response.result.isError, true)
    assert.equal(response.result.structuredContent.code, "YUNTI_ROUTE_REQUIRED")

    const hints = await handleJsonRpc(
      {
        jsonrpc: "2.0",
        id: 8,
        method: "tools/call",
        params: { name: "yunti_get_tool_usage_hints", arguments: {} },
      },
      { mode: "owner", hub }
    )
    assert.ok(hints.result.structuredContent)
  })
)

test(
  "legacy active-tab fallback still works when enforcement is off",
  withRouteEnforcement(undefined, async () => {
    const hub = new BridgeHub()
    hub.registerSession({ browserSessionId: "page-1", userId: "local", tabId: 11, active: true })

    const call = hub.callTool("yunti_observe_page", { userId: "local" }, 1000)
    const { event } = await completeNext(hub, "page-1", call)
    assert.equal(event.tool, "yunti_observe_page")
  })
)
