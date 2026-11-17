import { PAGE_SCOPED_TOOLS, ROUTED_DIAGNOSTIC_TOOLS } from "./tools.js"

export const ROUTE_ENFORCEMENT_ENV = "YUNTI_BROWSER_REQUIRE_ROUTE"

export function routeEnforcementEnabled() {
  return String(process.env[ROUTE_ENFORCEMENT_ENV] || "").trim() === "1"
}

function hasValue(value) {
  return value !== undefined && value !== null && String(value).trim() !== ""
}

export function hasExplicitPageRoute(args = {}) {
  if (hasValue(args?.pageHandleId)) return true
  if (hasValue(args?.sessionId)) return true
  if (hasValue(args?.browserSessionId)) return true
  if (hasValue(args?.targetId) || hasValue(args?.params?.targetId)) return true
  const tabId = Number(args?.tabId)
  return Number.isInteger(tabId) && tabId > 0
}

function routeRequiredError(tool, nextStepHint) {
  const error = new Error(
    `YUNTI_ROUTE_REQUIRED: ${tool} requires an explicit page route because ${ROUTE_ENFORCEMENT_ENV}=1. ${nextStepHint} retryable=false retryBudget=0`
  )
  error.structuredFailure = {
    code: "YUNTI_ROUTE_REQUIRED",
    retryable: false,
    retryBudget: 0,
    recoveryAction: "list_targets_then_retry",
    resultUncertain: false,
    recoverable: true,
    recoveryHint: {
      reason: "route-enforcement",
      nextAction: "list_targets_then_retry",
      recommendedTools: ["yunti_list_browser_targets", "yunti_observe_page"],
    },
    nextStepHint,
  }
  return error
}

// Fail closed instead of silently falling back to the person's active tab.
// Call this at every entry point that can dispatch a browser tool: the stdio
// MCP server (per client), the bridge hub (shared owner), and bridge-local
// diagnostics.
export function enforceRequiredRoute(tool, args = {}) {
  if (!routeEnforcementEnabled()) return
  const name = String(tool || "")
  if (ROUTED_DIAGNOSTIC_TOOLS.has(name)) {
    if (args?.allSessions === true) return
    if (hasValue(args?.browserSessionId)) return
    throw routeRequiredError(
      name,
      "Pass browserSessionId, or allSessions:true for every page session, from yunti_list_browser_targets."
    )
  }
  if (!PAGE_SCOPED_TOOLS.has(name)) return
  if (hasExplicitPageRoute(args)) return
  throw routeRequiredError(
    name,
    "Pass pageHandleId (preferred), or sessionId, browserSessionId, tabId, or targetId from yunti_list_browser_targets."
  )
}
