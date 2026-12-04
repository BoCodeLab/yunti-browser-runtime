import {
  planScrollSegments,
  computeOutputSize,
  assertCaptureBudget,
} from "./long-screenshot.js"
import { tableToMatrix, tablesToCsv, summarizeTables } from "./table-extract.js"
import { planRangePath, normalizeWheelDelta, normalizePoint } from "./input-primitives.js"

// Before running a caller expression, evaluate a side-effect-free probe. It
// tells a frozen renderer (probe does not answer; the expression was never
// sent) apart from a renderer that is alive but whose awaited Promise never
// settles (probe answers; the expression times out).
const CDP_LIVENESS_PROBE_EXPRESSION = "void 0"

// Tools the browser controller answers without a page. This set must stay in
// step with BROWSER_CONTROLLER_TOOLS in mcp/bridge-hub.js: a browser-level tool
// missing here is routed like a page tool, and then fails on whatever tab
// happens to be active rather than doing its job. yunti_list_downloads is
// browser-profile state and was missing here first.
// Session lifecycle is browser-level: it creates or closes a window, so it must
// never be routed to whatever tab happens to be active.
const BROWSER_CONTROLLER_TOOLS = new Set([
  "yunti_list_browser_targets",
  "yunti_list_pages",
  "yunti_get_browser_target",
  "yunti_cdp_send_command",
  "yunti_new_page",
  "yunti_list_downloads",
  "yunti_session_start",
  "yunti_session_list",
  "yunti_session_status",
  "yunti_session_stop",
  "yunti_borrow_tab",
  "yunti_return_tab",
  "yunti_request_help",
  "yunti_session_resume",
  "yunti_trace_start",
  "yunti_trace_status",
  "yunti_trace_stop",
])

// Writes that must yield when a person is actively using the same tab. Reads
// are unaffected; the guard exists to stop the agent from fighting the user.
const HUMAN_TAKEOVER_TOOLS = new Set([
  "yunti_click",
  "yunti_click_at",
  "yunti_hover",
  "yunti_fill",
  "yunti_fill_form",
  "yunti_select",
  "yunti_type_text",
  "yunti_press_key",
  "yunti_scroll",
  "yunti_drag",
  "yunti_upload_file",
  "yunti_navigate_page",
  "yunti_evaluate_script",
  "yunti_handle_dialog",
  "yunti_range_select",
  "yunti_wheel",
  "yunti_focus",
  "yunti_blur",
  "yunti_step",
])

export function createToolDispatcher({
  sessionsByTab,
  postBridge,
  ensureTabRegistered,
  cdp,
  sessionManager = null,
  videoRecorder = null,
  humanTraceRecorder = null,
  getPlatformMatches = null,
  getCaptureDiagnostics = null,
}) {
  const {
    chromeDebuggerSendCommand,
    delayCdp,
    detachCdpTab,
    ensureCdpAttached,
    getBrowserTarget,
    listBrowserTargets,
    sendCdpCommand,
    startPerformanceTrace,
    stopPerformanceTrace,
  } = cdp

  // Session tools are browser-level and must fail loudly if the runtime was
  // built without the session store (for example an extension half-upgraded
  // against a newer bridge) instead of silently degrading to page routing.
  async function runSessionTool(operation, tool) {
    if (!sessionManager) {
      const error = new Error(`${tool}: session support is unavailable in this extension build; reload the Yunti extension from the current package directory.`)
      error.code = "YUNTI_SESSION_UNAVAILABLE"
      throw error
    }
    return operation()
  }

  async function runVideoTool(tabId, args = {}) {
    if (!videoRecorder) {
      const error = new Error("YUNTI_VIDEO_UNAVAILABLE: this extension build has no recorder. Reload the Yunti extension from the current package directory.")
      error.code = "YUNTI_VIDEO_UNAVAILABLE"
      throw error
    }
    const action = String(args.action || "start").toLowerCase()
    if (action === "start") {
      return videoRecorder.start({
        tabId,
        maxDurationMs: args.maxDurationMs,
        filename: args.filename,
      })
    }
    if (action === "stop") return videoRecorder.stop()
    throw new Error("yunti_record_video action must be start or stop")
  }

  async function runTraceTool(operation, tool) {
    if (!humanTraceRecorder) {
      throw new Error(`${tool}: human trace recording is unavailable in this extension build; reload the Yunti extension.`)
    }
    return operation()
  }

  async function requestHelp(args = {}) {
    const message = String(args.message || "Human help requested").slice(0, 500)
    let badge = false
    try {
      await chrome.action?.setBadgeText?.({ text: "HELP" })
      await chrome.action?.setBadgeBackgroundColor?.({ color: "#d97706" })
      badge = true
    } catch {}
    return {
      ok: true,
      requested: true,
      message,
      badge,
      nextStepHint:
        "Complete the step in the page (login, verification, confirmation), then call yunti_session_resume and observe before continuing.",
    }
  }

  async function resumeSession() {
    sessionManager?.clearHumanInput?.()
    try {
      await chrome.action?.setBadgeText?.({ text: "" })
    } catch {}
    return { ok: true, resumed: true }
  }

  async function executeToolRequest(tabId, session, event) {
    const transportSession = session
    const startedAt = Date.now()
    let result
    let ok = true
    let error = null
    let failure = null
    // Interactions that can open alert/confirm/prompt/beforeunload modals.
    const pageOperation = DIALOG_RISK_TOOLS.has(event?.tool)
    let dialogOpened = null
    // Resolve the page route first, then run the tool itself inside a helper so
    // the result promise can be raced against the dialog signal.
    if (Number.isFinite(Number(event?.deadlineAt)) && Number(event.deadlineAt) <= Date.now()) {
      const timeoutMessage = `Browser tool request timed out before execution: ${event.tool || "unknown"}`
      await postBridge("/extension/result", {
        browserSessionId: transportSession.browserSessionId,
        requestId: event.id,
        ok: false,
        result: null,
        error: timeoutMessage,
        failure: classifyExtensionFailure(timeoutMessage, null, event.tool, tabId),
      }).catch(() => {})
      return
    }
    try {
      event.operationDiagnostics?.mark("route_start")
      const route = await resolveToolPageRoute(tabId, session, event)
      tabId = route.tabId
      session = route.session
      assertConcretePageRoute(tabId, session, event)
      event.operationDiagnostics?.mark("route_ready")
      // Opt-in session scoping: when the caller names a session, the target tab
      // must be one that session created or explicitly borrowed. Calls without
      // sessionId keep the legacy behaviour so existing scripts do not break.
      if (
        sessionManager &&
        event.arguments?.sessionId &&
        !BROWSER_CONTROLLER_TOOLS.has(event.tool)
      ) {
        sessionManager.validateSessionAccess({
          sessionId: event.arguments.sessionId,
          tabId,
        })
      }
      if (sessionManager && HUMAN_TAKEOVER_TOOLS.has(event.tool)) {
        const lastHumanInput = sessionManager.recentHumanInput(tabId)
        if (lastHumanInput && Date.now() - lastHumanInput < 1500) {
          const error = new Error(
            "YUNTI_HUMAN_TAKEOVER: the person using this tab acted within the last 1.5s. Wait for them to finish, call yunti_session_resume, then observe before continuing."
          )
          error.code = "YUNTI_HUMAN_TAKEOVER"
          error.structuredFailure = {
            code: "YUNTI_HUMAN_TAKEOVER",
            retryable: true,
            retryBudget: 1,
            recoveryAction: "wait_for_human_then_resume_and_observe",
            resultUncertain: false,
            recoverable: true,
            recoveryHint: {
              reason: "trusted-human-input",
              nextAction: "yunti_session_resume",
              recommendedTools: ["yunti_session_resume", "yunti_observe_page"],
            },
          }
          throw error
        }
      }
      if (sessionManager && HUMAN_TAKEOVER_TOOLS.has(event.tool)) {
        // Mask the trusted DOM events this action is about to generate so it
        // does not trip its own human-takeover guard.
        sessionManager.markAgentInput?.(tabId, 10_000)
      }
      if (event.arguments?.uid && event.arguments?.observationId && event.arguments.observationId !== pageUidStore.get(session.browserSessionId)?.observationId) {
        const error = new Error("YUNTI_OBSERVATION_STALE: observationId does not match the current page observation. Observe the explicitly selected page again.")
        error.code = "YUNTI_OBSERVATION_STALE"
        throw error
      }
    } catch (err) {
      ok = false
      error = err instanceof Error ? err.message : String(err)
      failure = classifyExtensionFailure(error, err, event.tool, tabId)
      if (event.operationDiagnostics) {
        failure.diagnostics = { ...failure.diagnostics, ...event.operationDiagnostics.snapshot() }
      }
      await postBridge("/extension/result", {
        browserSessionId: transportSession.browserSessionId,
        requestId: event.id,
        ok,
        result,
        error,
        failure,
      }).catch(() => {})
      return
    }
    const dispatch = async () => {
      if (event.tool === "yunti_capture_visible_tab") {
        try {
          const dataUrl = await chrome.tabs.captureVisibleTab(session.windowId, {
            format: "png",
          })
          result = {
            dataUrl,
            mimeType: "image/png",
            method: "tabs.captureVisibleTab",
            browserSessionId: session.browserSessionId,
            url: session.url,
            title: session.title || "",
            capturedAt: new Date().toISOString(),
          }
        } catch (permError) {
          // Fall back to CDP Page.captureScreenshot when activeTab
          // permission is not available (e.g. tool call via relay without
          // direct user interaction on the extension)
          await ensureCdpAttached(tabId, "1.3")
          const shot = await chromeDebuggerSendCommand(
            { tabId },
            "Page.captureScreenshot",
            { format: "png" }
          )
          const dataUrl = `data:image/png;base64,${shot?.data || ""}`
          result = {
            dataUrl,
            mimeType: "image/png",
            method: "cdp.Page.captureScreenshot",
            browserSessionId: session.browserSessionId,
            url: session.url,
            title: session.title || "",
            capturedAt: new Date().toISOString(),
          }
        }
        const capture = describeImageCapture(result.dataUrl, result.method)
        Object.assign(result, capture)
        if (capture.captureEmpty) {
          // capturVisibleTab follows the window's active tab; when the routed
          // tab is in the background it can come back empty. Fall back to CDP
          // so the caller gets pixels for the tab it actually asked about.
          try {
            await ensureCdpAttached(tabId, "1.3")
            const shot = await chromeDebuggerSendCommand({ tabId }, "Page.captureScreenshot", { format: "png" })
            const fallback = describeImageCapture(`data:image/png;base64,${shot?.data || ""}`, "cdp.Page.captureScreenshot")
            if (!fallback.captureEmpty) {
              result.dataUrl = `data:image/png;base64,${shot?.data || ""}`
              result.method = "cdp.Page.captureScreenshot"
              result.fallbackFrom = "tabs.captureVisibleTab"
              result.fallbackReason = "active_tab_capture_empty"
              Object.assign(result, fallback)
            } else {
              result.recoveryHint = {
                reason: "visible-tab-capture-empty",
                nextAction: "activate-tab-then-retry-or-use-take-screenshot",
                recommendedTools: ["yunti_take_screenshot", "yunti_cdp_send_command"],
                message:
                  "tabs.captureVisibleTab only captures the window's active tab; activate the routed tab (Target.activateTarget) or use yunti_take_screenshot for the routed tab.",
              }
            }
          } catch (error) {
            result.recoveryHint = {
              reason: "visible-tab-capture-empty",
              nextAction: "use-take-screenshot",
              message: `Empty visible-tab capture and the CDP fallback failed: ${error?.message || String(error)}`,
            }
          }
        }
      } else if (event.tool === "yunti_cdp_send_command") {
        result = await sendCdpCommand(tabId, session, event.arguments || {})
      } else if (event.tool === "yunti_enable_console_capture") {
        await ensureCdpAttached(tabId, "1.3", { domains: ["Page", "Runtime", "Log"] })
        const eventDelivery = await cdp.flushDiagnosticEvents()
        result = { enabled: true, browserSessionId: session.browserSessionId, tabId, eventDelivery }
      } else if (event.tool === "yunti_list_browser_targets" || event.tool === "yunti_list_pages") {
        result = await listBrowserTargets(session)
      } else if (event.tool === "yunti_list_downloads") {
        result = await listDownloads(session, event.arguments || {})
      } else if (event.tool === "yunti_get_browser_target") {
        result = await getBrowserTarget(session, event.arguments || {})
      } else if (event.tool === "yunti_cdp_detach") {
        result = await detachCdpTab(tabId, session, "tool_request")
      } else if (event.tool === "yunti_navigate_page") {
        result = await navigatePage(tabId, session, event.arguments || {})
      } else if (event.tool === "yunti_take_screenshot") {
        result = await takeScreenshot(tabId, session, event.arguments || {})
      } else if (event.tool === "yunti_evaluate_script") {
        result = await evaluateScript(tabId, session, event.arguments || {})
      } else if (event.tool === "yunti_take_snapshot") {
        result = await takeSnapshot(tabId, session, event.arguments || {})
      } else if (event.tool === "yunti_observe_page") {
        result = await observePage(tabId, session, event.arguments || {}, event)
      } else if (event.tool === "yunti_find_elements") {
        result = await findElements(tabId, session, event.arguments || {})
      } else if (event.tool === "yunti_click") {
        result = await clickByUid(tabId, session, event.arguments || {})
      } else if (event.tool === "yunti_hover") {
        result = await hoverByUid(tabId, session, event.arguments || {})
      } else if (event.tool === "yunti_fill") {
        result = await fillByUid(tabId, session, event.arguments || {})
      } else if (event.tool === "yunti_select") {
        result = await selectElement(tabId, session, event.arguments || {})
      } else if (event.tool === "yunti_fill_form") {
        result = await fillForm(tabId, session, event.arguments || {})
      } else if (event.tool === "yunti_wait_for") {
        result = await waitForCondition(tabId, session, event.arguments || {})
      } else if (event.tool === "yunti_handle_dialog") {
        result = await handleDialog(tabId, session, event.arguments || {})
      } else if (event.tool === "yunti_resize_page") {
        result = await resizePage(tabId, session, event.arguments || {})
      } else if (event.tool === "yunti_emulate") {
        result = await emulateDevice(tabId, session, event.arguments || {})
      } else if (event.tool === "yunti_performance_start_trace") {
        result = await startPerformanceTrace(tabId, session, event.arguments || {})
      } else if (event.tool === "yunti_performance_stop_trace") {
        result = await stopPerformanceTrace(tabId, session)
      } else if (event.tool === "yunti_session_start") {
        result = await runSessionTool(
          () =>
            sessionManager.startSession({
              name: event.arguments?.name,
              url: event.arguments?.url,
              active: event.arguments?.active,
              incognito: event.arguments?.incognito,
              userId: transportSession.userId,
              displayName: transportSession.displayName,
            }),
          event.tool
        )
        if (result?.tabId) {
          void ensureTabRegistered(result.tabId, {
            tabId: result.tabId,
            reason: "session_start",
          }).catch(() => null)
        }
      } else if (event.tool === "yunti_session_list") {
        result = await runSessionTool(async () => {
          const sessions = await sessionManager.listSessions()
          return { ok: true, sessions, count: sessions.length }
        }, event.tool)
      } else if (event.tool === "yunti_session_status") {
        result = await runSessionTool(
          () => sessionManager.sessionStatus({ sessionId: event.arguments?.sessionId }),
          event.tool
        )
      } else if (event.tool === "yunti_session_stop") {
        result = await runSessionTool(
          () => sessionManager.stopSession({ sessionId: event.arguments?.sessionId }),
          event.tool
        )
      } else if (event.tool === "yunti_borrow_tab") {
        result = await runSessionTool(
          () =>
            sessionManager.borrowTab({
              sessionId: event.arguments?.sessionId,
              tabId: event.arguments?.tabId,
              confirm: event.arguments?.confirm === true,
              reason: event.arguments?.reason,
            }),
          event.tool
        )
      } else if (event.tool === "yunti_return_tab") {
        result = await runSessionTool(
          () =>
            sessionManager.returnTab({
              sessionId: event.arguments?.sessionId,
              tabId: event.arguments?.tabId,
            }),
          event.tool
        )
      } else if (event.tool === "yunti_long_screenshot") {
        result = await longScreenshot(tabId, session, event.arguments || {})
      } else if (event.tool === "yunti_extract") {
        result = await extractTables(tabId, session, event.arguments || {})
      } else if (event.tool === "yunti_focus") {
        result = await focusOrBlurElement(tabId, session, event.arguments || {}, "focus")
      } else if (event.tool === "yunti_blur") {
        result = await focusOrBlurElement(tabId, session, event.arguments || {}, "blur")
      } else if (event.tool === "yunti_wheel") {
        result = await wheelPage(tabId, session, event.arguments || {})
      } else if (event.tool === "yunti_range_select") {
        result = await rangeSelect(tabId, session, event.arguments || {})
      } else if (event.tool === "yunti_save_observation") {
        result = saveObservation(session, event.arguments || {})
      } else if (event.tool === "yunti_step") {
        result = await runStep(tabId, session, event.arguments || {})
      } else if (event.tool === "yunti_request_help") {
        result = await requestHelp(event.arguments || {})
      } else if (event.tool === "yunti_session_resume") {
        result = await resumeSession()
      } else if (event.tool === "yunti_trace_start") {
        result = await runTraceTool(
          () => humanTraceRecorder.start(event.arguments || {}),
          event.tool
        )
      } else if (event.tool === "yunti_trace_status") {
        result = await runTraceTool(() => humanTraceRecorder.status(), event.tool)
      } else if (event.tool === "yunti_trace_stop") {
        result = await runTraceTool(() => humanTraceRecorder.stop(), event.tool)
      } else if (event.tool === "yunti_record_video") {
        result = await runVideoTool(tabId, event.arguments || {})
      } else if (event.tool === "yunti_new_page") {
        result = await newPage(session, event.arguments || {})
      } else if (event.tool === "yunti_close_page") {
        result = await closePage(tabId, session, event.arguments || {})
      } else if (event.tool === "yunti_drag") {
        result = await performDrag(tabId, session, event.arguments || {})
      } else if (event.tool === "yunti_upload_file") {
        result = await uploadFile(tabId, session, event.arguments || {})
      } else if (event.tool === "yunti_type_text") {
        result = await typeTextByUid(tabId, session, event.arguments || {})
      } else if (event.tool === "yunti_press_key") {
        result = await pressKeyByUid(tabId, session, event.arguments || {})
      } else if (event.tool === "yunti_scroll") {
        result = await scrollPage(tabId, session, event.arguments || {})
      } else {
        result = await chrome.tabs.sendMessage(tabId, {
          type: "yunti_execute_tool",
          tool: event.tool,
          arguments: event.arguments || {},
        })
      }
    }
    try {
      const dialog = await dispatchWithDialogWatch(dispatch, {
        enabled: pageOperation,
        tabId,
        slowAfterMs: DIALOG_SLOW_AFTER_MS,
      })
      // A modal can open and be auto-dismissed by the browser within a few
      // milliseconds (background/headless tabs), before the watch subscribes.
      // Report it anyway: the caller still needs to know a modal appeared.
      dialogOpened = dialog || dialogOpenedDuringCall(pageOperation, tabId, startedAt)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (/Could not establish connection|Receiving end does not exist/i.test(message) && event.tool !== "yunti_wait_for") {
        // The page session looked valid, but its content runtime was gone (a
        // navigation or Memory Saver discard between routing and sending). The
        // message was never delivered, so reinject once and retry the same call.
        await ensureTabRegistered(tabId, { reason: "content_retry" }).catch(() => null)
        try {
          const dialog = await dispatchWithDialogWatch(dispatch, {
            enabled: pageOperation,
            tabId,
            slowAfterMs: DIALOG_SLOW_AFTER_MS,
          })
          dialogOpened = dialog || dialogOpenedDuringCall(pageOperation, tabId, startedAt)
        } catch (retryError) {
          ok = false
          error = retryError instanceof Error ? retryError.message : String(retryError)
          failure = classifyExtensionFailure(error, retryError, event.tool, tabId)
        }
      } else {
        ok = false
        error = message
        failure = classifyExtensionFailure(error, err, event.tool, tabId)
      }
    }

    if (ok && dialogOpened) {
      // A click that opens a native modal never gets its completion message
      // back, because the modal freezes the renderer's JS thread. The CDP
      // Page.javascriptDialogOpening signal lets us answer the caller
      // immediately with an actionable, recoverable result instead of a
      // 12s-25s timeout.
      result = {
        ...(result && typeof result === "object" ? result : {}),
        action: event.tool,
        dialogOpened: true,
        dialog: {
          type: dialogOpened.type || "alert",
          hasMessage: Boolean(dialogOpened.message),
          openedAt: dialogOpened.openedAt || null,
          autoDismissed: Boolean(dialogOpened.autoDismissed),
        },
        resultUncertain: true,
        recoverable: true,
        ok: true,
        browserSessionId: transportSession.browserSessionId,
        nextStepHint: dialogOpened.autoDismissed
          ? "A native browser dialog opened during this action and was dismissed automatically. Verify the resulting page state before continuing."
          : "A native browser dialog opened and blocks this tab. Call yunti_handle_dialog with action accept|dismiss, then observe the page before continuing.",
        recoveryHint: {
          reason: "native-dialog-open",
          nextAction: dialogOpened.autoDismissed ? "observe-again" : "handle-then-observe",
          recommendedTools: dialogOpened.autoDismissed
            ? ["yunti_get_page_snapshot", "yunti_observe_page"]
            : ["yunti_handle_dialog", "yunti_get_page_snapshot"],
        },
      }
    }

    if (ok && CAPTURE_METADATA_TOOLS.has(event.tool)) {
      result = attachCaptureMetadata(result, event)
    }
    if (event.signal?.aborted) return
    if (event.operationDiagnostics) {
      event.operationDiagnostics.mark("bridge_post_start")
      const diagnostics = event.operationDiagnostics.snapshot()
      if (ok && result && typeof result === "object") result = { ...result, diagnostics }
      if (!ok) failure = { ...failure, diagnostics: { ...failure?.diagnostics, ...diagnostics } }
    }
    const resultBody = {
      browserSessionId: transportSession.browserSessionId,
      requestId: event.id,
      ok,
      result,
      error,
      failure,
    }
    try {
      await postBridge("/extension/result", resultBody)
    } catch (deliveryError) {
      // A result the bridge cannot accept (for example a body above its size
      // limit) used to be swallowed here, so the caller waited out its whole
      // tool budget and reported an uncertain timeout. Answer with a small,
      // structured failure instead; the bridge keeps the pending request only
      // until this second POST settles it.
      if (!ok) return
      const message =
        `RESULT_DELIVERY_FAILED: the bridge rejected the tool result (${deliveryError?.message || String(deliveryError)}). ` +
        "The tool may have executed; verify page state before retrying."
      await postBridge("/extension/result", {
        browserSessionId: transportSession.browserSessionId,
        requestId: event.id,
        ok: false,
        error: message,
        failure: {
          code: "RESULT_DELIVERY_FAILED",
          retryable: false,
          retryBudget: 0,
          resultUncertain: true,
          recoveryAction: "verify_state_before_retry",
          action: event.tool,
          diagnostics: event.operationDiagnostics?.snapshot?.() || {},
        },
      }).catch(() => {})
    }
  }

  // A thrown error used to collapse to a bare message, losing every machine
  // readable recovery hint. Classify it here so the MCP layer can keep
  // code/retryable/retryBudget/resultUncertain instead of reporting a generic
  // YUNTI_TOOL_ERROR.
  function classifyExtensionFailure(message, error, tool, resolvedTabId) {
    const text = String(message || "")
    const explicitCode = String(error?.code || "").trim()
    const base = {
      ok: false,
      code: explicitCode || "EXTENSION_TOOL_FAILED",
      action: tool || undefined,
      message: text,
      ...(error?.diagnostics ? { diagnostics: error.diagnostics } : {}),
    }
    if (error?.structuredFailure?.code) return { ...base, ...error.structuredFailure }
    if (/could not resolve an active http\/https browser tab/i.test(text)) {
      return {
        ...base,
        code: explicitCode || "CONTROLLER_PAGE_ROUTE_REQUIRED",
        recoverable: true,
        recoveryHint: {
          reason: "controller-route-has-no-page",
          decision: "list-targets-then-retry-with-tabId-or-page-session",
          nextAction: "yunti_list_browser_targets",
          recommendedTools: [
            "yunti_list_browser_targets",
            "yunti_observe_page",
            "yunti_select_page",
          ],
        },
        nextStepHint:
          "Pass the intended tabId or a registered page browserSessionId to this tool so the controller can resolve the concrete page.",
      }
    }
    if (/timed out/i.test(text)) {
      return {
        ...base,
        code: explicitCode || "EXTENSION_TOOL_TIMEOUT",
        recoverable: false,
        resultUncertain: true,
        retryable: false,
        retryBudget: 0,
        recoveryAction: "verify_state_before_retry",
        recoveryHint: {
          reason: "extension-side-timeout",
          decision: "verify-page-state-before-repeating-a-write",
          nextAction: "observe-again",
          recommendedTools: ["yunti_list_browser_targets", "yunti_observe_page"],
        },
        nextStepHint:
          "The browser may or may not have applied this action. Inspect the current page state before deciding whether another call is safe.",
      }
    }
    if (/Could not establish connection|Receiving end does not exist|No tab with id/i.test(text)) {
      return {
        ...base,
        code: explicitCode || "CONTENT_SCRIPT_UNAVAILABLE",
        recoverable: true,
        recoveryHint: {
          reason: "content-script-route-missing",
          decision: "refresh-targets-then-retry-the-same-page-once",
          nextAction: "yunti_list_browser_targets",
          recommendedTools: ["yunti_list_browser_targets", "yunti_observe_page"],
        },
        nextStepHint:
          "Yunti recovers content-script routes on demand. Retry the same page once; ask the user to refresh only if the browser explicitly blocks injection.",
      }
    }
    if (/Cannot close the last connected tab/i.test(text)) {
      return {
        ...base,
        code: explicitCode || "LAST_TAB_CLOSE_BLOCKED",
        recoverable: false,
        retryable: false,
        retryBudget: 0,
        recoveryAction: "inspect_error",
        nextStepHint:
          "Closing the last connected tab would drop the browser route. Close it through the browser UI or open another tab first.",
      }
    }
    return {
      ...base,
      recoverable: false,
      recoveryHint: {
        reason: "extension-tool-failed",
        decision: "inspect-error-and-current-page-state",
        nextAction: "yunti_observe_page",
        recommendedTools: ["yunti_get_page_snapshot", "yunti_observe_page"],
      },
      nextStepHint:
        "Inspect the page state before repeating the same call; a thrown extension error is not a transport failure.",
    }
  }

  // How long a dialog-risk interaction waits for the CDP dialog signal before
  // falling back to the normal completion path.
  const DIALOG_WATCH_TIMEOUT_MS = 3_000
  // Fast tools must not pay the dialog watch; only start watching once the
  // operation has been running this long without finishing.
  const DIALOG_SLOW_AFTER_MS = 500
  const CAPTURE_METADATA_TOOLS = new Set([
    "yunti_list_console_messages",
    "yunti_list_network_requests",
    "yunti_get_network_log",
  ])
  const DIALOG_RISK_TOOLS = new Set([
    "yunti_click",
    "yunti_click_at",
    "yunti_hover",
    "yunti_type_text",
    "yunti_press_key",
    "yunti_drag",
    "yunti_upload_file",
    "yunti_navigate_page",
    "yunti_evaluate_script",
  ])

  async function awaitDialogOpen(tabId, enabled) {
    if (!enabled || typeof cdp?.waitForDialogOpen !== "function") return null
    return cdp.waitForDialogOpen(tabId, DIALOG_WATCH_TIMEOUT_MS).catch(() => null)
  }

  // A modal opened by the page freezes the renderer, so the tool's completion
  // message may never arrive. Race the dialog signal against the operation
  // itself, starting the watch only after the operation proves slow, so fast
  // tools take exactly their normal path while a blocked tool answers as soon
  // as the CDP dialog signal lands. Returns the dialog payload, or null when
  // the operation finished first.
  // Was a native dialog observed on this tab while the current tool call ran?
  // Covers the case where the browser dismissed it before the watch subscribed.
  function dialogOpenedDuringCall(enabled, tabId, startedAt) {
    if (!enabled || typeof cdp?.lastDialogActivity !== "function" || !(Number(tabId) > 0)) return null
    const activity = cdp.lastDialogActivity(tabId)
    if (!activity?.openedAtMs) return null
    if (activity.openedAtMs < startedAt - 50) return null
    return {
      type: activity.type || "alert",
      openedAt: new Date(activity.openedAtMs).toISOString(),
      autoDismissed: Boolean(activity.closedAtMs),
    }
  }

  async function dispatchWithDialogWatch(startDispatch, { enabled, tabId, slowAfterMs }) {    if (!enabled || typeof cdp?.waitForDialogOpen !== "function" || !(Number(tabId) > 0)) {
      await startDispatch()
      return null
    }
    let settled = false
    const toolPromise = startDispatch().then(
      (value) => {
        settled = true
        return { outcome: "result", value }
      },
      (err) => {
        settled = true
        throw err
      }
    )
    const dialogPromise = Promise.resolve()
      .then(() => cdp.waitForDialogOpen(tabId, DIALOG_WATCH_TIMEOUT_MS))
      .then(
        (dialog) => (dialog ? { outcome: "dialog", dialog } : new Promise(() => {})),
        () => new Promise(() => {})
      )
    const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
    while (!settled) {
      const first = await Promise.race([
        toolPromise,
        Promise.race([dialogPromise, delay(slowAfterMs).then(() => null)]),
      ])
      if (first === null) {
        // The operation is slow: wait on the dialog signal and the operation.
        return Promise.race([toolPromise, dialogPromise]).then((outcome) =>
          outcome?.outcome === "dialog" ? outcome.dialog : null
        )
      }
      if (first.outcome === "dialog") return first.dialog
      return null
    }
    await toolPromise
    return null
  }

  // Console/network capture is filtered by the extension's platformMatches.
  // Without this descriptor an empty result is indistinguishable from "the page
  // produced no events", which sent agents looking for bugs in the wrong place.
  function captureFilterDescriptor() {
    const platformMatches = typeof getPlatformMatches === "function" ? getPlatformMatches() : null
    const list = Array.isArray(platformMatches) ? platformMatches : null
    const filterActive = Boolean(list && list.length && !list.includes("*"))
    const diagnostics = typeof getCaptureDiagnostics === "function" ? getCaptureDiagnostics() : null
    return {
      platformMatches: list || null,
      filterActive,
      ...(filterActive
        ? {
            hint: "Console and network capture only records hosts listed in the extension's platformMatches. Add this host (or '*') in the Yunti popup to capture it.",
          }
        : {}),
      ...(diagnostics ? { bridgeDelivery: diagnostics } : {}),
    }
  }

  function attachCaptureMetadata(result, event) {
    if (!result || typeof result !== "object" || Array.isArray(result)) return result
    const filters = captureFilterDescriptor()
    const empty = Number(result.returned ?? result.total ?? 0) === 0
    const metadata = {
      ...result,
      captureFilters: filters,
    }
    if (empty && filters.filterActive) {
      metadata.code = "NO_CAPTURED_EVENTS"
      metadata.recoverable = true
      metadata.recoveryHint = {
        reason: "capture-filtered-by-platform-matches",
        nextAction: "adjust-platform-matches-or-pick-listed-host",
        recommendedTools: ["yunti_observe_page"],
        message: `No events were captured because this host is not in platformMatches (${filters.platformMatches.join(", ")}).`,
      }
      metadata.nextStepHint =
        "The capture filter is active and excludes this host; this is a filter result, not a page-side failure."
    }
    void event
    return metadata
  }

  function assertConcretePageRoute(tabId, session, event) {
    if (!isBrowserControllerSession(session)) return
    if (BROWSER_CONTROLLER_TOOLS.has(event.tool)) return
    if (Number.isFinite(Number(tabId)) && Number(tabId) > 0) return
    throw new Error(
      `${event.tool} needs a concrete page session. The browser controller route is online for whole-browser inventory and explicit CDP target routing; call yunti_list_browser_targets, select/register the intended page, then retry the page operation.`
    )
  }

  function isBrowserControllerSession(session) {
    return session?.kind === "browser_controller" || session?.tabId === null
  }

  async function resolveToolPageRoute(tabId, session, event) {
    if (!isBrowserControllerSession(session)) {
      return { tabId, session }
    }
    if (BROWSER_CONTROLLER_TOOLS.has(event.tool)) {
      if (event.tool !== "yunti_cdp_send_command") return { tabId, session }
      const routeTabId =
        normalizeTabId(event.route?.tabId) ||
        normalizeTabId(event.arguments?.tabId) ||
        tabIdFromTargetId(event.route?.targetId) ||
        tabIdFromTargetId(event.arguments?.targetId) ||
        tabIdFromTargetId(event.arguments?.params?.targetId)
      return {
        tabId: routeTabId,
        session: event.route?.browserSessionId
          ? { ...session, browserSessionId: event.route.browserSessionId }
          : session,
      }
    }
    const targetTabId =
      normalizeTabId(event.route?.tabId) ||
      normalizeTabId(event.arguments?.tabId) ||
      tabIdFromTargetId(event.route?.targetId) ||
      tabIdFromTargetId(event.arguments?.targetId) ||
      tabIdFromTargetId(event.arguments?.params?.targetId) ||
      (await activeTabId())
    if (!targetTabId) {
      throw new Error(`${event.tool} could not resolve an active http/https browser tab.`)
    }
    const knownPageSession = sessionsByTab.get(targetTabId) || null
    if (knownPageSession) {
      const currentTab = knownPageSession.url
        ? await chrome.tabs.get(targetTabId).catch(() => null)
        : null
      if (!knownPageSession.url || !currentTab?.url || currentTab.url === knownPageSession.url) {
        return { tabId: targetTabId, session: knownPageSession }
      }
    }
    const recovery = await ensureTabRegistered(targetTabId, {
      reason: `tool_request_${event.tool}`,
    })
    const pageSession = recovery?.session || sessionsByTab.get(targetTabId) || null
    if (!pageSession) {
      throw new Error(
        `${event.tool} could not establish a page session for tabId ${targetTabId}: ${recovery?.error || recovery?.reason || "registration failed"}`
      )
    }
    return { tabId: targetTabId, session: pageSession }
  }

  async function activeTabId() {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
    return normalizeTabId(tab?.id)
  }

  function normalizeTabId(value) {
    const normalized = Number(value)
    return Number.isFinite(normalized) && normalized > 0 ? normalized : null
  }

  function tabIdFromTargetId(value) {
    const targetId = String(value || "").trim()
    if (targetId.startsWith("tab-")) return normalizeTabId(targetId.slice(4))
    return /^\d+$/.test(targetId) ? normalizeTabId(targetId) : null
  }
  
  // Navigation returns as soon as the browser accepts the request, so a
  // screenshot, observation or evaluate issued straight after can still
  // describe the document that was there before. Naming a stage turns that
  // race into a bounded wait and reports how far the load actually got. The
  // default stays "none": navigation must not become a blocking call for
  // callers that never asked for one.
  const NAVIGATION_STAGES = new Set(["none", "commit", "domContentLoaded", "load"])
  const NAVIGATION_READY_STATES = {
    domContentLoaded: ["interactive", "complete"],
    load: ["complete"],
  }

  function normalizeNavigationStage(value) {
    const stage = String(value || "none").trim()
    return NAVIGATION_STAGES.has(stage) ? stage : "none"
  }

  async function readNavigationState(tabId) {
    try {
      const evaluated = await chromeDebuggerSendCommand(
        { tabId },
        "Runtime.evaluate",
        { expression: "({ readyState: document.readyState, url: location.href, timeOrigin: performance.timeOrigin })", returnByValue: true }
      )
      const value = evaluated?.result?.value
      if (value && typeof value === "object") return value
    } catch {
      // The execution context is torn down mid-navigation and comes back with
      // the new document; a failed read here is expected, not an error.
    }
    return null
  }

  /// Settles once the requested stage is reached, or reports honestly that it
  /// was not reached within the budget rather than waiting forever.
  async function waitForNavigationStage(tabId, stage, expectedUrl, timeoutMs, beforeTimeOrigin) {
    const startedAt = Date.now()
    const deadline = startedAt + timeoutMs
    let last = null
    while (Date.now() < deadline) {
      const state = await readNavigationState(tabId)
      if (state) {
        last = state
        const onTarget = !expectedUrl || state.url === expectedUrl || state.url.startsWith(expectedUrl)
        // A reload leaves document.readyState at "complete" from the outgoing
        // page, so a stage check without a document-identity change would
        // return immediately and describe the page that is on its way out.
        // performance.timeOrigin changes with each new document.
        const newDocument = beforeTimeOrigin === null || beforeTimeOrigin === undefined
          || (typeof state.timeOrigin === "number" && state.timeOrigin !== beforeTimeOrigin)
        if (onTarget && newDocument) {
          if (stage === "commit") return { reached: true, state, waitedMs: Date.now() - startedAt }
          if (NAVIGATION_READY_STATES[stage]?.includes(state.readyState)) {
            return { reached: true, state, waitedMs: Date.now() - startedAt }
          }
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 120))
    }
    return { reached: false, state: last, waitedMs: Date.now() - startedAt }
  }

  async function finishNavigation(tabId, session, result, args = {}, beforeState = null) {
    const stage = normalizeNavigationStage(args.waitForStage)
    if (stage === "none") return result
    const raw = Number(args.waitForTimeoutMs)
    const timeoutMs = Number.isFinite(raw) ? Math.max(100, Math.min(Math.floor(raw), 30000)) : 10000
    const expectedUrl = String(result.url || "")
    const waited = await waitForNavigationStage(
      tabId, stage, expectedUrl, timeoutMs, beforeState?.timeOrigin ?? null
    )
    return {
      ...result,
      ok: waited.reached,
      actionStatus: waited.reached ? "navigation_complete" : "navigation_incomplete",
      navigationStage: {
        requested: stage,
        reached: waited.reached,
        readyState: waited.state?.readyState || "",
        url: waited.state?.url || "",
        // Document identity. Two documents can share a URL and a readyState —
        // a reload proves it — so this is what tells a caller it settled on the
        // document it asked for and not the one on its way out.
        documentTimeOrigin: typeof waited.state?.timeOrigin === "number" ? waited.state.timeOrigin : null,
        waitedMs: waited.waitedMs,
        timeoutMs,
      },
      ...(waited.reached ? {} : {
        recoverable: true,
        code: "NAVIGATION_STAGE_TIMEOUT",
        nextStepHint: `The page did not reach ${stage} within ${timeoutMs} ms. Observe the current page before assuming the navigation succeeded; a committed document is not a loaded one.`,
      }),
    }
  }

  // Downloads are browser-profile state, not page state, so this reads
  // chrome.downloads directly rather than routing through a tab. The file stays
  // in the browser's own download directory: this reports where it landed, it
  // does not redirect the download or take it over.
  const DOWNLOAD_STATES = new Set(["in_progress", "interrupted", "complete"])

  // A download URL can carry a signed query string. The caller needs to know
  // which file this was, not the credentials that fetched it.
  function stripDownloadUrlSecrets(value) {
    try {
      const parsed = new URL(String(value || ""))
      parsed.search = ""
      parsed.hash = ""
      return parsed.toString()
    } catch {
      return String(value || "").split(/[?#]/)[0]
    }
  }

  function describeDownload(item) {
    return {
      id: item.id,
      // The absolute local path the browser wrote. This is the only way a
      // caller learns where the file went, since Yunti does not redirect it.
      filename: item.filename || "",
      url: stripDownloadUrlSecrets(item.url),
      finalUrl: stripDownloadUrlSecrets(item.finalUrl),
      state: item.state || "",
      paused: Boolean(item.paused),
      bytesReceived: Number(item.bytesReceived) || 0,
      totalBytes: Number(item.totalBytes) || 0,
      mime: item.mime || "",
      startTime: item.startTime || "",
      endTime: item.endTime || "",
      exists: Boolean(item.exists),
      error: item.error || "",
      danger: item.danger || "",
    }
  }

  async function listDownloads(session, args = {}) {
    if (!chrome.downloads?.search) {
      const error = new Error(
        "YUNTI_DOWNLOADS_UNAVAILABLE: this extension was loaded without the \"downloads\" permission, so downloads cannot be listed. Reload the extension from the current package."
      )
      error.structuredFailure = {
        code: "YUNTI_DOWNLOADS_UNAVAILABLE",
        retryable: false,
        retryBudget: 0,
        recoveryAction: "reload_extension_from_current_package",
        resultUncertain: false,
      }
      throw error
    }

    const rawLimit = Number(args.limit)
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(Math.floor(rawLimit), 100)) : 20
    const query = {}
    if (args.state !== undefined && args.state !== null && String(args.state) !== "") {
      const state = String(args.state)
      if (!DOWNLOAD_STATES.has(state)) {
        throw new Error(`YUNTI_PARAMETER_INVALID: downloads state must be one of ${[...DOWNLOAD_STATES].join(", ")}`)
      }
      query.state = state
    }
    if (args.downloadId !== undefined && args.downloadId !== null && String(args.downloadId) !== "") {
      query.id = Number(args.downloadId)
    }

    const matched = await chrome.downloads.search(query)
    const newestFirst = matched
      .slice()
      .sort((a, b) => String(a.startTime || "").localeCompare(String(b.startTime || "")) || (a.id - b.id))
    const downloads = newestFirst.slice(-limit).reverse().map(describeDownload)
    const inProgress = downloads.filter((item) => item.state === "in_progress").length

    return {
      downloads,
      returned: downloads.length,
      matched: matched.length,
      limit,
      inProgress,
      browserSessionId: session.browserSessionId,
      directory: "browser default download directory (Yunti does not redirect downloads)",
      // No checksum: computing one would mean reading the downloaded file, which
      // an extension cannot do from chrome.downloads.
      nextStepHint: downloads.length
        ? "filename is the absolute path the browser wrote. Compare state and bytesReceived/totalBytes to decide whether a download finished; exists reports whether the file is still on disk."
        : "No download matched. A download Yunti never observed cannot be listed; check the query or trigger the download first.",
    }
  }

  async function navigatePage(tabId, session, args = {}) {
    const action = String(args.action || "url").trim()
    const url = String(args.url || "").trim()

    // Capture the outgoing document before the request is issued, so a stage
    // wait can require an actual document change instead of trusting a
    // readyState that still describes the page being replaced.
    let beforeState = null
    if (normalizeNavigationStage(args.waitForStage) !== "none") {
      await ensureCdpAttached(tabId, "1.3")
      beforeState = await readNavigationState(tabId)
    }

    if (action === "reload") {
      await chrome.tabs.reload(tabId)
      return finishNavigation(tabId, session, {
        navigated: true, action: "reload", tabId, url: beforeState?.url || "", browserSessionId: session.browserSessionId,
      }, args, beforeState)
    }
  
    if (action === "back" || action === "forward") {
      await ensureCdpAttached(tabId, "1.3")
      let history
      try {
        history = await chromeDebuggerSendCommand(
          { tabId },
          "Page.getNavigationHistory",
          {}
        )
      } catch (error) {
        return navigateHistoryViaRuntime(
          tabId,
          session,
          action,
          `Page.getNavigationHistory failed: ${error?.message || String(error)}`
        )
      }
      const entries = history?.entries || []
      const currentIndex = history?.currentIndex ?? -1
      const targetIndex = action === "back" ? currentIndex - 1 : currentIndex + 1
      if (targetIndex < 0 || targetIndex >= entries.length) {
        return navigateHistoryViaRuntime(
          tabId,
          session,
          action,
          `no CDP history entry at index ${targetIndex}`
        )
      }
      try {
        await chromeDebuggerSendCommand(
          { tabId },
          "Page.navigateToHistoryEntry",
          { entryId: entries[targetIndex].id }
        )
        return finishNavigation(tabId, session, {
          navigated: true,
          action,
          tabId,
          url: entries[targetIndex].url,
          browserSessionId: session.browserSessionId,
          method: "Page.navigateToHistoryEntry",
        }, args, beforeState)
      } catch (error) {
        return navigateHistoryViaRuntime(
          tabId,
          session,
          action,
          `Page.navigateToHistoryEntry failed: ${error?.message || String(error)}`
        )
      }
    }
  
    // action === "url" (default)
    if (!url) throw new Error("url is required for navigate action 'url'")
    await chrome.tabs.update(tabId, { url })
    return finishNavigation(tabId, session, {
      navigated: true, action: "url", url, tabId, browserSessionId: session.browserSessionId,
    }, args, beforeState)
  }
  
  async function navigateHistoryViaRuntime(tabId, session, action, reason) {
    const method = action === "back" ? "back" : "forward"
    try {
      await chromeDebuggerSendCommand(
        { tabId },
        "Runtime.evaluate",
        {
          expression: `window.history.${method}(); true`,
          returnByValue: true,
        }
      )
    } catch (error) {
      throw new Error(
        `Cannot navigate ${action}: ${reason}; Runtime.evaluate window.history.${method}() failed: ${error?.message || String(error)}`
      )
    }
    return {
      navigated: true,
      action,
      tabId,
      browserSessionId: session.browserSessionId,
      method: `Runtime.evaluate(window.history.${method})`,
      fallback: true,
      fallbackReason: reason,
    }
  }
  
  async function stitchScreenshots(dataUrls, output, mimeType) {
    if (typeof OffscreenCanvas !== "function" || typeof createImageBitmap !== "function") return {}
    let canvas
    try {
      canvas = new OffscreenCanvas(output.width, output.height)
    } catch {
      return {}
    }
    const context = canvas.getContext("2d")
    if (!context) return {}
    let y = 0
    try {
      for (const base64 of dataUrls) {
        const blob = await (await fetch(`data:${mimeType};base64,${base64}`)).blob()
        const bitmap = await createImageBitmap(blob)
        context.drawImage(bitmap, 0, y)
        y += bitmap.height
        bitmap.close?.()
      }
      const blob = await canvas.convertToBlob({ type: "image/png" })
      const bytes = new Uint8Array(await blob.arrayBuffer())
      let binary = ""
      for (let index = 0; index < bytes.length; index += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000))
      }
      return { dataUrl: `data:image/png;base64,${btoa(binary)}`, bytes: blob.size }
    } catch {
      return {}
    }
  }

  async function longScreenshot(tabId, session, args = {}) {
    const format = String(args.format || "png").toLowerCase() === "jpeg" ? "jpeg" : "png"
    const quality = format === "jpeg" ? clampQuality(args.quality) : undefined
    await ensureCdpAttached(tabId, "1.3")
    const metrics = await chromeDebuggerSendCommand({ tabId }, "Page.getLayoutMetrics", {})
    const css = metrics?.cssContentSize || metrics?.contentSize || {}
    const width = Math.max(1, Math.ceil(Number(args.width) || Number(css.width) || 1280))
    const pageHeight = Math.max(1, Math.ceil(Number(args.height) || Number(css.height) || 720))
    const viewportProbe = await chromeDebuggerSendCommand(
      { tabId },
      "Runtime.evaluate",
      { expression: "({ w: innerWidth, h: innerHeight })", returnByValue: true }
    )
    const probe = viewportProbe?.result?.value || {}
    const viewportHeight = Math.max(1, Math.min(pageHeight, Math.ceil(Number(probe.h) || 720)))
    const plan = planScrollSegments({
      pageHeight,
      viewportHeight,
      overlap: args.overlap,
      maxSegments: args.maxSegments,
    })
    const output = computeOutputSize({ width, segments: plan.segments })
    assertCaptureBudget({ width: output.width, height: output.height, deviceScaleFactor: 1 })

    // Chrome can capture beyond the viewport in one clip. Prefer that fast path
    // for pages that fit the pixel budget; only stitch when it is too large or
    // the single capture is unavailable.
    if (output.width * output.height <= 20_000_000) {
      try {
        const shot = await chromeDebuggerSendCommand(
          { tabId },
          "Page.captureScreenshot",
          {
            format,
            ...(quality !== undefined ? { quality } : {}),
            captureBeyondViewport: true,
            clip: { x: 0, y: 0, width: output.width, height: output.height, scale: 1 },
          },
          { timeoutMs: 8000 }
        )
        if (shot?.data) {
          return {
            ok: true,
            format,
            width: output.width,
            height: output.height,
            segmentCount: 1,
            overlap: 0,
            truncated: false,
            stitched: false,
            method: "single-clip",
            dataUrl: `data:image/${format};base64,${shot.data}`,
            bytes: Math.floor(shot.data.length * 0.75),
          }
        }
      } catch {
        // Fall through to the segmented path.
      }
    }

    const slices = []
    for (const segment of plan.segments) {
      const shot = await chromeDebuggerSendCommand({ tabId }, "Page.captureScreenshot", {
        format,
        ...(quality !== undefined ? { quality } : {}),
        captureBeyondViewport: true,
        clip: { x: 0, y: segment.offset, width: output.width, height: segment.height, scale: 1 },
      })
      if (!shot?.data) {
        throw new Error(`Page.captureScreenshot returned no data for the segment at y=${segment.offset}`)
      }
      slices.push(shot.data)
    }
    const stitched = await stitchScreenshots(slices, output, `image/${format}`)
    const single = slices.length === 1 ? `data:image/${format};base64,${slices[0]}` : ""
    return {
      ok: true,
      format: stitched.dataUrl ? "png" : format,
      width: output.width,
      height: output.height,
      segmentCount: plan.segments.length,
      overlap: plan.overlap,
      truncated: plan.truncated,
      stitched: Boolean(stitched.dataUrl),
      dataUrl: stitched.dataUrl || single,
      bytes: stitched.bytes || 0,
      ...(stitched.dataUrl
        ? {}
        : {
            segments: slices.length,
            nextStepHint:
              "OffscreenCanvas stitching is unavailable in this browser build. Capture viewport slices with yunti_take_screenshot or reduce the page height.",
          }),
    }
  }

  async function extractTables(tabId, session, args = {}) {
    const kind = String(args.kind || "tables").toLowerCase()
    if (!["tables", "lists", "auto"].includes(kind)) {
      throw new Error("kind must be tables, lists or auto")
    }
    const selector = String(args.selector || "").trim()
    const maxTables = Math.max(1, Math.min(50, Number(args.maxTables) || 20))
    const maxRows = Math.max(1, Math.min(2000, Number(args.maxRows) || 500))
    let injection
    try {
      const results = await chrome.scripting.executeScript({
        target: { tabId },
        func: collectPageExtracts,
        args: [{ selector, maxTables, maxRows, kind }],
      })
      injection = results?.[0]?.result || null
    } catch (error) {
      throw new Error(`Could not read tables from this tab: ${error?.message || String(error)}`)
    }
    if (!injection?.ok) {
      throw new Error(`Table extraction failed: ${injection?.error || "the page returned no result"}`)
    }
    const tables = []
    if (kind !== "lists") {
      for (const raw of injection.tables || []) {
        const matrix = tableToMatrix(raw)
        if (matrix.columnCount > 0) tables.push(matrix)
      }
    }
    if (kind !== "tables") {
      for (const list of injection.lists || []) {
        const rows = (list.items || []).map((text) => [String(text || "")])
        if (rows.length) {
          tables.push({
            title: list.title || "",
            columns: ["item"],
            rows,
            rowCount: rows.length,
            columnCount: 1,
            mergedCells: 0,
            source: list.source || null,
          })
        }
      }
    }
    const csv = tablesToCsv(tables)
    const cappedCsv = csv.length > 200_000 ? `${csv.slice(0, 200_000)}\n...[truncated]` : csv
    return {
      ok: true,
      kind,
      tables,
      csv: cappedCsv,
      csvTruncated: csv.length > 200_000,
      summary: summarizeTables(tables),
      source: injection.source || { url: "", frameId: 0 },
      truncated: Boolean(injection.truncated),
    }
  }

  async function resolvePointForSelector(tabId, selector) {
    const expression = `(() => {
      const el = document.querySelector(${JSON.stringify(String(selector || ""))});
      if (!el) return null;
      el.scrollIntoView({ block: "center", inline: "center" });
      const rect = el.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    })()`
    const response = await chromeDebuggerSendCommand(
      { tabId },
      "Runtime.evaluate",
      { expression, returnByValue: true }
    )
    return response?.result?.value || null
  }

  // CDP Input events are only acknowledged for the active tab in its window.
  // A background session tab must be activated first or the command hangs until
  // the 10s CDP timeout.
  async function ensureInputTabActive(tabId) {
    try {
      const tab = await chrome.tabs.get(tabId)
      if (tab && tab.active === false) {
        await chrome.tabs.update(tabId, { active: true })
      }
    } catch {
      // If the tab vanished, the following dispatch reports the real failure.
    }
  }

  async function focusOrBlurElement(tabId, session, args = {}, mode = "focus") {    const selector = String(args.selector || "").trim()
    if (!selector) throw new Error(`yunti_${mode} requires a selector`)
    await ensureCdpAttached(tabId, "1.3")
    const expression = `(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return { ok: false, reason: "selector_not_found" };
      el.${mode === "blur" ? "blur" : "focus"}();
      return { ok: true, active: document.activeElement === el };
    })()`
    const response = await chromeDebuggerSendCommand(
      { tabId },
      "Runtime.evaluate",
      { expression, returnByValue: true }
    )
    const value = response?.result?.value || { ok: false }
    if (!value.ok) {
      throw new Error(`yunti_${mode}: ${value.reason || "element not found"}`)
    }
    return { ok: true, action: mode, selector, active: Boolean(value.active), browserSessionId: session.browserSessionId }
  }

  async function wheelPage(tabId, session, args = {}) {
    const delta = normalizeWheelDelta(args)
    if (!delta.deltaX && !delta.deltaY) throw new Error("yunti_wheel requires deltaX or deltaY")
    await ensureCdpAttached(tabId, "1.3")
    await ensureInputTabActive(tabId)
    let point = null
    if (args.x !== undefined || args.y !== undefined) {
      point = normalizePoint({ x: args.x, y: args.y })
    } else if (args.selector) {
      point = await resolvePointForSelector(tabId, args.selector)
    }
    if (!point) {
      const probe = await chromeDebuggerSendCommand(
        { tabId },
        "Runtime.evaluate",
        { expression: "({ x: innerWidth / 2, y: innerHeight / 2 })", returnByValue: true }
      )
      point = probe?.result?.value || { x: 100, y: 100 }
    }
    try {
      await chromeDebuggerSendCommand(
        { tabId },
        "Input.dispatchMouseEvent",
        {
          type: "mouseWheel",
          x: point.x,
          y: point.y,
          deltaX: delta.deltaX,
          deltaY: delta.deltaY,
        },
        { timeoutMs: 3000 }
      )
      return { ok: true, scrolled: true, ...point, ...delta, method: "cdp", browserSessionId: session.browserSessionId }
    } catch (error) {
      if (!/did not answer|YUNTI_CDP_TIMEOUT/i.test(String(error?.message || ""))) throw error
      // Background windows can leave native wheel events unacknowledged. A
      // programmatic scroll is untrusted but reliable for page/container scroll,
      // so fall back instead of failing the call.
      const fallback = await scrollByJs(tabId, { ...delta, point, selector: String(args.selector || "") })
      return {
        ok: true,
        scrolled: true,
        ...point,
        ...delta,
        method: "js-fallback",
        target: fallback?.target || "",
        scrollTop: fallback?.scrollTop,
        browserSessionId: session.browserSessionId,
      }
    }
  }

  async function scrollByJs(tabId, { deltaX = 0, deltaY = 0, point = {}, selector = "" } = {}) {
    const expression = `(() => {
      const dx = ${Number(deltaX) || 0}, dy = ${Number(deltaY) || 0};
      const sel = ${JSON.stringify(String(selector || ""))};
      let target = sel ? document.querySelector(sel) : document.elementFromPoint(${Number(point.x) || 0}, ${Number(point.y) || 0});
      while (target && target !== document.documentElement && target !== document.body) {
        const style = getComputedStyle(target);
        const scrollableY = /(auto|scroll)/.test(style.overflowY) && target.scrollHeight > target.clientHeight;
        const scrollableX = /(auto|scroll)/.test(style.overflowX) && target.scrollWidth > target.clientWidth;
        if (scrollableY || scrollableX) break;
        target = target.parentElement;
      }
      if (target && typeof target.scrollBy === "function") {
        target.scrollBy({ left: dx, top: dy, behavior: "instant" });
      } else {
        window.scrollBy(dx, dy);
      }
      return { target: target ? target.tagName || "element" : "window", scrollTop: Math.round(window.scrollY) };
    })()`
    const response = await chromeDebuggerSendCommand(
      { tabId },
      "Runtime.evaluate",
      { expression, returnByValue: true }
    )
    return response?.result?.value || {}
  }

  async function rangeSelect(tabId, session, args = {}) {
    await ensureCdpAttached(tabId, "1.3")
    await ensureInputTabActive(tabId)
    let from = null
    let to = null
    if (args.fromSelector || args.toSelector) {
      from = args.fromSelector ? await resolvePointForSelector(tabId, args.fromSelector) : null
      to = args.toSelector ? await resolvePointForSelector(tabId, args.toSelector) : null
    } else {
      from = normalizePoint({ x: args.fromX, y: args.fromY })
      to = normalizePoint({ x: args.toX, y: args.toY })
    }
    if (!from || !to) throw new Error("yunti_range_select requires from/to selectors or coordinates")
    const steps = Math.max(1, Math.min(50, Number(args.steps) || 10))
    await chromeDebuggerSendCommand({ tabId }, "Input.dispatchMouseEvent", {
      type: "mousePressed", button: "left", buttons: 1, clickCount: 1, x: from.x, y: from.y,
    })
    for (const point of planRangePath({ from, to, steps })) {
      await chromeDebuggerSendCommand({ tabId }, "Input.dispatchMouseEvent", {
        type: "mouseMoved", button: "left", buttons: 1, x: point.x, y: point.y,
      })
    }
    await chromeDebuggerSendCommand({ tabId }, "Input.dispatchMouseEvent", {
      type: "mouseReleased", button: "left", buttons: 0, clickCount: 1, x: to.x, y: to.y,
    })
    return { ok: true, selected: true, from, to, steps, browserSessionId: session.browserSessionId }
  }

  function saveObservation(session, args = {}) {
    const state = pageUidStore.get(session.browserSessionId)
    if (!state) {
      throw new Error("yunti_save_observation: observe the page first so there is an observation to save")
    }
    const observationId = String(args.observationId || state.observationId || `obs-${Date.now()}`)
    const saved = {
      observationId,
      sourceObservationId: state.observationId,
      uidCount: Object.keys(state.uidMap || {}).length,
      source: state.source || "",
      browserSessionId: session.browserSessionId,
      savedAt: new Date().toISOString(),
    }
    observationArchive.set(observationId, { ...saved, uidMap: state.uidMap })
    while (observationArchive.size > MAX_ARCHIVED_OBSERVATIONS) {
      observationArchive.delete(observationArchive.keys().next().value)
    }
    return {
      ok: true,
      saved: true,
      ...saved,
      nextStepHint: "Run one action against this snapshot with yunti_step({ observationId, tool, arguments }).",
    }
  }

  async function runStep(tabId, session, args = {}) {
    const observationId = String(args.observationId || "").trim()
    const tool = String(args.tool || "").trim()
    const stepArgs = args.arguments && typeof args.arguments === "object" ? { ...args.arguments } : {}
    if (!observationId) throw new Error("yunti_step requires observationId from yunti_save_observation or yunti_observe_page")
    if (!STEP_TOOLS.has(tool)) {
      throw new Error(`yunti_step does not support ${tool || "(missing tool)"}; supported: ${[...STEP_TOOLS].join(", ")}`)
    }
    const saved = observationArchive.get(observationId)
    const current = pageUidStore.get(session.browserSessionId)
    if (!saved) {
      const error = new Error(`YUNTI_OBSERVATION_UNKNOWN: ${observationId} is not a saved observation. Save one with yunti_save_observation first.`)
      error.code = "YUNTI_OBSERVATION_UNKNOWN"
      throw error
    }
    if (!current || current.observationId !== saved.sourceObservationId) {
      const error = new Error("YUNTI_OBSERVATION_STALE: the page changed since this observation was saved. Observe again before stepping.")
      error.code = "YUNTI_OBSERVATION_STALE"
      throw error
    }
    const routedArgs = { ...stepArgs, observationId: saved.sourceObservationId }
    let result
    if (tool === "yunti_click") result = await clickByUid(tabId, session, routedArgs)
    else if (tool === "yunti_hover") result = await hoverByUid(tabId, session, routedArgs)
    else if (tool === "yunti_fill") result = await fillByUid(tabId, session, routedArgs)
    else if (tool === "yunti_select") result = await selectElement(tabId, session, routedArgs)
    else if (tool === "yunti_press_key") result = await pressKeyByUid(tabId, session, routedArgs)
    else if (tool === "yunti_type_text") result = await typeTextByUid(tabId, session, routedArgs)
    else result = await scrollPage(tabId, session, routedArgs)
    return { ...(result && typeof result === "object" ? result : { result }), step: true, savedObservationId: observationId }
  }

  async function probeElementState(tabId, selector) {
    const expression = `(() => {
      const el = document.querySelector(${JSON.stringify(String(selector || ""))});
      if (!el) return { attached: false, visible: false };
      const style = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      const visible = style.visibility !== "hidden" && style.display !== "none" &&
        rect.width > 0 && rect.height > 0 && el.getClientRects().length > 0;
      return { attached: true, visible };
    })()`
    const response = await chromeDebuggerSendCommand(
      { tabId },
      "Runtime.evaluate",
      { expression, returnByValue: true }
    )
    return response?.result?.value || { attached: false, visible: false }
  }

  async function takeScreenshot(tabId, session, args = {}) {
    const format = String(args.format || "png").trim() === "jpeg" ? "jpeg" : "png"
    const quality = format === "jpeg" ? clampQuality(args.quality) : undefined
    const fullPage = Boolean(args.fullPage)
    const clip = normalizeClip(args.clip)
  
    await ensureCdpAttached(tabId, "1.3")
  
    if (fullPage) {
      // Get full page dimensions
      const metrics = await chromeDebuggerSendCommand(
        { tabId },
        "Page.getLayoutMetrics",
        {}
      )
      const cssContentSize = metrics?.cssContentSize || metrics?.contentSize || {}
      const width = cssContentSize.width || 1280
      const height = cssContentSize.height || 720
  
      await chromeDebuggerSendCommand(
        { tabId },
        "Emulation.setDeviceMetricsOverride",
        { width: Math.ceil(width), height: Math.ceil(height), deviceScaleFactor: 1, mobile: false }
      )
    }
  
    const params = { format }
    if (quality !== undefined) params.quality = quality
    if (clip) {
      params.clip = { x: clip.x, y: clip.y, width: clip.width, height: clip.height, scale: clip.scale ?? 1 }
    }
    if (fullPage) {
      params.captureBeyondViewport = true
    }
  
    let shot
    try {
      shot = await chromeDebuggerSendCommand({ tabId }, "Page.captureScreenshot", params)
    } catch (error) {
      const reason = error?.message || String(error)
      // Page.captureScreenshot can stall on a throttled/background renderer.
      // Fall back to a window capture so the caller still gets pixels, and make
      // the failure stage explicit when nothing worked.
      try {
        const dataUrl = await chrome.tabs.captureVisibleTab(session.windowId, { format })
        const fallback = describeImageCapture(dataUrl, "tabs.captureVisibleTab")
        if (!fallback.captureEmpty) {
          return {
            dataUrl,
            mimeType: `image/${format}`,
            browserSessionId: session.browserSessionId,
            format,
            fullPage: false,
            capturedAt: new Date().toISOString(),
            ...fallback,
            fallbackFrom: "cdp.Page.captureScreenshot",
            fallbackReason: "cdp_capture_failed",
            captureWarning: reason,
          }
        }
      } catch {
        // fall through to the structured failure below
      }
      return {
        code: "SCREENSHOT_FAILED",
        browserSessionId: session.browserSessionId,
        format,
        fullPage,
        recoverable: true,
        failedStage: "cdp.Page.captureScreenshot",
        recoveryHint: {
          reason: "screenshot-capture-failed",
          nextAction: "activate-tab-then-retry",
          recommendedTools: ["yunti_capture_visible_tab", "yunti_cdp_send_command"],
          message: reason,
        },
        nextStepHint:
          "The tab's renderer did not answer the screenshot. Verify page state, then retry once; a background or throttled tab may need activation before capture.",
      }
    } finally {
      if (fullPage) {
        await chromeDebuggerSendCommand(
          { tabId },
          "Emulation.clearDeviceMetricsOverride",
          {}
        ).catch(() => {})
      }
    }
  
    const mimeType = `image/${format}`
    const dataUrl = `data:${mimeType};base64,${shot?.data || ""}`
    return {
      dataUrl,
      mimeType,
      browserSessionId: session.browserSessionId,
      format,
      fullPage,
      capturedAt: new Date().toISOString(),
      ...describeImageCapture(dataUrl, "cdp.Page.captureScreenshot"),
    }
  }

  // Screenshot payloads are opaque base64 strings, so a caller cannot tell an
  // empty capture from a real one. Derive explicit, non-sensitive diagnostics.
  function describeImageCapture(dataUrl, method) {
    const text = typeof dataUrl === "string" ? dataUrl : ""
    const match = text.match(/^data:([^;]+);base64,([A-Za-z0-9+/=]*)$/)
    const base64 = match ? match[2] : ""
    const bytes = Math.floor((base64.length * 3) / 4)
    return {
      method,
      mimeType: match ? match[1] : "",
      imageBytes: bytes,
      captureEmpty: bytes < 1024,
      ...(bytes < 1024 ? { captureWarning: "captured image payload is empty or implausibly small" } : {}),
    }
  }
  
  function clampQuality(value) {
    const num = Number(value)
    return Number.isFinite(num) ? Math.max(0, Math.min(100, Math.round(num))) : 80
  }
  
  function normalizeClip(value) {
    if (!value || typeof value !== "object") return null
    const x = Number(value.x)
    const y = Number(value.y)
    const width = Number(value.width)
    const height = Number(value.height)
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(width) || !Number.isFinite(height)) return null
    const scale = Number.isFinite(Number(value.scale)) && Number(value.scale) > 0 ? Number(value.scale) : 1
    return { x, y, width, height, scale }
  }
  
  async function evaluateScript(tabId, session, args = {}) {
    const expression = String(args.expression || "").trim()
    if (!expression) throw new Error("expression is required")
    const awaitPromise = Boolean(args.awaitPromise)
    const maxLength = Number.isFinite(Number(args.maxLength)) && Number(args.maxLength) >= 0
      ? Math.min(Math.floor(Number(args.maxLength)), 100000)
      : 10000
  
    const operationTimeoutMs = Math.max(250, Number.isFinite(Number(args.timeoutMs)) && Number(args.timeoutMs) > 0
      ? Number(args.timeoutMs)
      : 10_000)
    const deadlineAt = Date.now() + operationTimeoutMs
    const startedAt = Date.now()
    const cdpTimingsMs = { attach: 0, pageEnable: 0, runtimeEnable: 0, logEnable: 0, livenessProbe: 0, evaluate: 0, total: 0 }
    let result
    let evaluateDispatched = false
    let evaluateBudgetMs = 0
    try {
      const attach = await ensureCdpAttached(tabId, "1.3", { domains: ["Page"], deadlineAt })
      cdpTimingsMs.attach = attach.timingsMs?.attach || 0
      cdpTimingsMs.pageEnable = attach.timingsMs?.domains?.Page || 0
      let remainingMs = deadlineAt - Date.now()
      if (remainingMs < 250) {
        const error = new Error(`YUNTI_CDP_TIMEOUT Runtime.evaluate exceeded the CDP operation deadline on tab ${tabId}. retryable=false retryBudget=0 recoveryAction=verify_state_before_retry`)
        error.code = "YUNTI_CDP_TIMEOUT"
        error.structuredFailure = {
          code: error.code, retryable: false, retryBudget: 0, resultUncertain: true,
          recoveryAction: "verify_state_before_retry",
          diagnostics: { phase: "evaluate", method: "Runtime.evaluate", tabId, effectiveTimeoutMs: operationTimeoutMs },
        }
        throw error
      }
      // A renderer can accept a CDP connection but stop answering its main
      // thread. Probe first: a timeout here means the requested expression was
      // never sent, so the caller gets resultUncertain:false instead of a
      // long wait ending in a generic timeout.
      const livenessProbeMs = Math.min(1000, Math.max(250, Math.floor(remainingMs / 3)))
      const probeStartedAt = Date.now()
      try {
        await chromeDebuggerSendCommand(
          { tabId },
          "Runtime.evaluate",
          { expression: CDP_LIVENESS_PROBE_EXPRESSION, returnByValue: true },
          { timeoutMs: livenessProbeMs }
        )
        cdpTimingsMs.livenessProbe = Date.now() - probeStartedAt
      } catch (error) {
        if (error?.code !== "YUNTI_CDP_TIMEOUT") throw error
        const probeError = new Error(
          `YUNTI_CDP_TIMEOUT Runtime.evaluate liveness probe did not answer within ${livenessProbeMs}ms on tab ${tabId}. ` +
            "The renderer did not respond, so the requested expression was not sent. " +
            "retryable=false retryBudget=0 recoveryAction=verify_page_state_then_retry"
        )
        probeError.code = "YUNTI_CDP_TIMEOUT"
        probeError.structuredFailure = {
          code: probeError.code,
          retryable: false,
          retryBudget: 0,
          resultUncertain: false,
          recoveryAction: "verify_page_state_then_retry",
          diagnostics: {
            phase: "evaluate-liveness",
            method: "Runtime.evaluate",
            tabId,
            effectiveTimeoutMs: livenessProbeMs,
            suspectedCause: "page_unresponsive",
            livenessProbeMs: cdpTimingsMs.livenessProbe || 0,
          },
        }
        throw probeError
      }
      remainingMs = deadlineAt - Date.now()
      if (remainingMs < 250) {
        const error = new Error(`YUNTI_CDP_TIMEOUT Runtime.evaluate exceeded the CDP operation deadline on tab ${tabId} after its liveness probe. retryable=false retryBudget=0 recoveryAction=verify_state_before_retry`)
        error.code = "YUNTI_CDP_TIMEOUT"
        error.structuredFailure = {
          code: error.code, retryable: false, retryBudget: 0, resultUncertain: false,
          recoveryAction: "verify_state_before_retry",
          diagnostics: { phase: "evaluate", method: "Runtime.evaluate", tabId, effectiveTimeoutMs: operationTimeoutMs, livenessProbeMs: cdpTimingsMs.livenessProbe },
        }
        throw error
      }
      const evaluateStartedAt = Date.now()
      evaluateDispatched = true
      evaluateBudgetMs = remainingMs
      result = await chromeDebuggerSendCommand(
        { tabId },
        "Runtime.evaluate",
        { expression, returnByValue: true, awaitPromise, timeout: remainingMs },
        { timeoutMs: remainingMs }
      )
      cdpTimingsMs.evaluate = Date.now() - evaluateStartedAt
      cdpTimingsMs.total = Date.now() - startedAt
    } catch (error) {
      cdpTimingsMs.total = Date.now() - startedAt
      // The probe already proved the renderer was alive, so a timeout here is
      // most often an awaited Promise that never settles (or a synchronous
      // expression blocking the main thread), not a frozen page.
      if (evaluateDispatched && error?.code === "YUNTI_CDP_TIMEOUT") {
        const suspectedCause = awaitPromise ? "await_promise_pending" : "evaluate_no_response"
        const diagnostics = error.structuredFailure?.diagnostics || {}
        error.message =
          `YUNTI_CDP_TIMEOUT Runtime.evaluate did not answer within its ${evaluateBudgetMs}ms budget on tab ${tabId}. ` +
          `The page answered a liveness probe in ${cdpTimingsMs.livenessProbe}ms, so the renderer is running; ` +
          (awaitPromise
            ? "an awaited Promise may never settle. Bound the Promise or use yunti_wait_for. "
            : "the expression may be blocking the main thread. ") +
          "retryable=false retryBudget=0 recoveryAction=fix_script_and_verify_state_before_retry"
        error.structuredFailure = {
          ...(error.structuredFailure || { code: "YUNTI_CDP_TIMEOUT", retryable: false, retryBudget: 0 }),
          resultUncertain: true,
          recoveryAction: "fix_script_and_verify_state_before_retry",
          diagnostics: {
            ...diagnostics,
            phase: "evaluate",
            method: "Runtime.evaluate",
            tabId,
            effectiveTimeoutMs: evaluateBudgetMs,
            suspectedCause,
            livenessProbeMs: cdpTimingsMs.livenessProbe,
          },
        }
      }
      error.diagnostics = { ...error.diagnostics, cdpTimingsMs }
      if (error.structuredFailure) {
        error.structuredFailure.diagnostics = { ...error.structuredFailure.diagnostics, cdpTimingsMs }
      }
      throw error
    }
  
    if (result?.exceptionDetails) {
      const detail = result.exceptionDetails
      const rawDescription = String(detail.exception?.description || detail.text || "Script error")
      const description = rawDescription
        .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [REDACTED]")
        .replace(/\b((?:set-)?cookie|authorization)\s*[:=][^\r\n]*/gi, "$1: [REDACTED]")
        .replace(/\b(password|passwd|access[_-]?token|refresh[_-]?token|token|secret|session[_-]?id|api[-_]?key)(["']?\s*[:=]\s*["']?)[^\s"';&]+/gi, "$1$2[REDACTED]")
        .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, "[REDACTED]")
        .slice(0, 4000)
      const error = new Error(description)
      error.code = "SCRIPT_EXECUTION_FAILED"
      error.diagnostics = {
        exceptionType: detail.exception?.className || "Error",
        description: error.message,
        lineNumber: detail.lineNumber,
        columnNumber: detail.columnNumber,
        truncated: rawDescription.length > 4000,
        cdpTimingsMs,
      }
      error.structuredFailure = {
        code: error.code, retryable: false, retryBudget: 0,
        resultUncertain: detail.exception?.className !== "SyntaxError",
        recoveryAction: "fix_script_and_verify_state_before_retry",
        diagnostics: error.diagnostics,
      }
      throw error
    }
  
    const value = result?.result?.value
    const type = result?.result?.type || typeof value
    const serialized = serializeResult(value, maxLength)
    const promisePending = !awaitPromise && result?.result?.subtype === "promise"
  
    return {
      ...serialized,
      type,
      cdpDiagnostics: { timingsMs: cdpTimingsMs },
      ...(promisePending ? {
        promisePending: true,
        dataCompleteness: "pending",
        nextStepHint: "The expression returned a Promise. Use awaitPromise:true to read its resolved value; this result is not the completed async operation.",
      } : {}),
      browserSessionId: session.browserSessionId,
    }
  }
  
  // Upper bound on the serialization handed to the bridge in one piece. Beyond
  // this the result is reported as unavailable for chunking rather than pushed
  // across the loopback and held in memory.
  const RESULT_HANDOFF_MAX_CHARS = 8_000_000

  function serializeResult(value, maxLength) {
    const isText = typeof value === "string"
    let text
    try {
      text = value === undefined ? "" : isText ? value : JSON.stringify(value)
    } catch {
      text = String(value)
    }
    const truncated = text.length > maxLength
    // A JSON prefix is not a JSON value. Keep oversized structured values
    // absent instead of advertising a broken prefix as complete data.
    const returned = truncated
      ? isText ? text.slice(0, maxLength).replace(/[\uD800-\uDBFF]$/, "") : null
      : value == null || typeof value === "number" || typeof value === "boolean" ? value : text
    return {
      value: returned,
      truncated,
      totalChars: text.length,
      returnedChars: typeof returned === "string" ? returned.length : 0,
      maxLength,
      encoding: isText ? "text" : "json",
      dataCompleteness: truncated ? "truncated" : "complete",
      // Hand the full serialization to the bridge, which keeps it in a bounded
      // window and replaces this field with a cursor. It never reaches the
      // caller: re-running the expression to get the rest would repeat whatever
      // side effect it had, and slicing the truncated prefix yields broken JSON.
      ...(truncated && text.length <= RESULT_HANDOFF_MAX_CHARS ? { oversizedText: text } : {}),
      ...(truncated ? {
        code: "RESULT_TRUNCATED",
        nextStepHint: "The result exceeds maxLength. Read it in slices with yunti_read_result_chunk using the returned resultId, or narrow the expression; a missing structured value is not an empty result.",
      } : {}),
    }
  }
  
  // Latest page uid state from yunti_observe_page or yunti_take_snapshot.
  const pageUidStore = new Map()
  // Saved observations are an explicit snapshot the caller can run one action
  // against later. They are bounded and never survive an observation mismatch.
  const observationArchive = new Map()
  const MAX_ARCHIVED_OBSERVATIONS = 10
  const STEP_TOOLS = new Set([
    "yunti_click",
    "yunti_hover",
    "yunti_fill",
    "yunti_select",
    "yunti_press_key",
    "yunti_type_text",
    "yunti_scroll",
  ])
  let snapshotGeneration = 0
  
  async function takeSnapshot(tabId, session, args = {}) {
    const maxElements = Number.isFinite(Number(args.maxElements))
      ? Math.max(1, Math.min(500, Number(args.maxElements)))
      : 200
    const includeHidden = Boolean(args.includeHidden)
  
    await ensureCdpAttached(tabId, "1.3")
  
    let elements = []
    try {
      const axTree = await chromeDebuggerSendCommand(
        { tabId },
        "Accessibility.getFullAXTree",
        {}
      )
      elements = flattenAXTree(axTree?.nodes || [], maxElements, includeHidden)
      // Accessibility nodes carry no geometry, so snapshot uids used to be
      // unusable for uid actions (UID_COORDINATES_UNAVAILABLE). Resolve their
      // viewport rects while the debugger is already attached.
      await enrichSnapshotRects(tabId, elements)
    } catch {
      // Accessibility tree unavailable, fall back to DOM
      elements = await domFallbackSnapshot(tabId, maxElements)
    }
  
    const snapshotId = `snap-${Date.now().toString(36)}-${++snapshotGeneration}`
    elements = elements.map((element, index) => ({ ...element, uid: `yunti-${snapshotId}-${index + 1}` }))
    storePageUidMap(session, "snapshot", elements, { observationId: snapshotId })
  
    return {
      browserSessionId: session.browserSessionId,
      url: session.url || "",
      title: session.title || "",
      elements,
      elementCount: elements.length,
      snapshotId,
      observationId: snapshotId,
    }
  }

  const SNAPSHOT_RECT_CONCURRENCY = 12

  async function enrichSnapshotRects(tabId, elements) {
    const targets = elements.filter(
      (el) => Number.isFinite(Number(el.backendNodeId)) && Number(el.backendNodeId) > 0
    )
    if (!targets.length) return elements

    // DOM.getBoxModel returns coordinates relative to the document origin, while
    // observed rects and elementFromPoint are viewport-relative, so translate
    // using the current scroll offset.
    const offsets = await snapshotScrollOffsets(tabId)
    let cursor = 0
    const workers = Array.from(
      { length: Math.min(SNAPSHOT_RECT_CONCURRENCY, targets.length) },
      async () => {
        while (cursor < targets.length) {
          const element = targets[cursor++]
          const rect = await snapshotNodeRect(tabId, element.backendNodeId, offsets)
          if (rect) element.rect = rect
        }
      }
    )
    await Promise.all(workers)
    return elements
  }

  async function snapshotScrollOffsets(tabId) {
    try {
      const evaluated = await chromeDebuggerSendCommand({ tabId }, "Runtime.evaluate", {
        expression:
          "JSON.stringify({ x: window.scrollX || 0, y: window.scrollY || 0, vx: (window.visualViewport && window.visualViewport.offsetLeft) || 0, vy: (window.visualViewport && window.visualViewport.offsetTop) || 0 })",
        returnByValue: true,
      })
      const parsed = JSON.parse(evaluated?.result?.value || "{}")
      return {
        x: Number(parsed.x) || 0,
        y: Number(parsed.y) || 0,
        viewportX: Number(parsed.vx) || 0,
        viewportY: Number(parsed.vy) || 0,
      }
    } catch {
      return { x: 0, y: 0, viewportX: 0, viewportY: 0 }
    }
  }

  async function snapshotNodeRect(tabId, backendNodeId, offsets) {
    try {
      const model = await chromeDebuggerSendCommand({ tabId }, "DOM.getBoxModel", {
        backendNodeId,
      })
      const quad = model?.model?.border || model?.model?.content
      if (!Array.isArray(quad) || quad.length < 8) return null
      const xs = [quad[0], quad[2], quad[4], quad[6]].map(Number)
      const ys = [quad[1], quad[3], quad[5], quad[7]].map(Number)
      if (!xs.every(Number.isFinite) || !ys.every(Number.isFinite)) return null
      const left = Math.min(...xs) - offsets.x + offsets.viewportX
      const top = Math.min(...ys) - offsets.y + offsets.viewportY
      const width = Math.max(...xs) - Math.min(...xs)
      const height = Math.max(...ys) - Math.min(...ys)
      if (!(width > 0) || !(height > 0)) return null
      return {
        x: Math.round(left),
        y: Math.round(top),
        width: Math.round(width),
        height: Math.round(height),
      }
    } catch {
      // Nodes without a layout box (detached, display:none, or a non-DOM
      // accessibility node) simply keep no rect; callers fall back to a fresh
      // observation.
      return null
    }
  }

  async function observePage(tabId, session, args = {}, event = {}) {
    event.operationDiagnostics?.mark("message_sent")
    const observation = await chrome.tabs.sendMessage(tabId, {
      type: "yunti_execute_tool",
      tool: "yunti_observe_page",
      arguments: { ...args, ...(event.operationDiagnostics ? { _yuntiDiagnostics: { operationId: event.id } } : {}) },
    }, { frameId: 0 })
    event.operationDiagnostics?.mark("message_replied")
    if (observation?.responseMode !== "delta" && Array.isArray(observation?.elements)) {
      storePageUidMap(session, "observe", [
        ...observation.elements,
        ...(Array.isArray(observation.scrollableContainers) ? observation.scrollableContainers : []),
      ], {
        observationId: observation.observationId,
        uidMapVersion: observation.uidMapVersion,
      })
    }
    return {
      ...observation,
      browserSessionId: session.browserSessionId,
      url: observation?.url || session.url || "",
      title: observation?.title || session.title || "",
    }
  }

  async function findElements(tabId, session, args = {}) {
    const result = await chrome.tabs.sendMessage(tabId, {
      type: "yunti_execute_tool",
      tool: "yunti_find_elements",
      arguments: args,
    })
    if (Array.isArray(result?.matches)) {
      storePageUidMap(session, "find", result.matches, {
        observationId: result.observationId,
        uidMapVersion: result.uidMapVersion,
      })
    }
    return result
  }

  function storePageUidMap(session, source, elements, meta = {}) {
    const uidMap = {}
    for (const el of elements || []) {
      if (!el?.uid) continue
      uidMap[el.uid] = { ...el, source }
    }
    pageUidStore.set(session.browserSessionId, {
      source,
      uidMap,
      storedAt: Date.now(),
      ...meta,
    })
  }
  
  function flattenAXTree(nodes, maxElements, includeHidden) {
    const elements = []
    let uidCounter = 0
  
    function walk(nodeList) {
      for (const node of nodeList) {
        if (elements.length >= maxElements) return
        const el = axNodeToElement(node, ++uidCounter, includeHidden)
        if (el) elements.push(el)
        if (node.children) walk(node.children)
        if (node.childIds) {
          // childIds reference other nodes in the tree by backendDOMNodeId
        }
      }
    }
  
    walk(Array.isArray(nodes) ? nodes : [])
    return elements
  }
  
  function axNodeToElement(node, uid, includeHidden) {
    const role = String(node.role?.value || "").toLowerCase()
    if (!role) return null
  
    const name = String(node.name?.value || "").trim()
    const description = String(node.description?.value || "").trim()
  
    // Skip non-interactive and hidden elements
    const isInteractive = /button|link|textbox|combobox|listbox|checkbox|radio|menuitem|tab|switch|slider|spinbutton|option|treeitem|gridcell|rowheader|columnheader/i.test(role)
    const isStructural = /heading|list|listitem|table|row|cell|group|region|banner|main|navigation|article|section|status|alert/i.test(role)
    const hasName = name.length > 0
  
    if (!isInteractive && !isStructural && !hasName) return null
    if (!includeHidden) {
      const hidden = node.properties?.find(p => p.name === "hidden")?.value?.value
      if (hidden === true) return null
    }
  
    return {
      uid: `yunti-${uid}`,
      role,
      name,
      description: description || undefined,
      backendNodeId: node.backendDOMNodeId,
      nodeId: node.nodeId,
      childCount: (node.children?.length || 0),
      properties: summarizeAXProperties(node.properties),
    }
  }
  
  function summarizeAXProperties(properties) {
    if (!Array.isArray(properties)) return undefined
    const out = {}
    for (const prop of properties) {
      if (prop.name === "hidden" || prop.name === "focusable" || prop.name === "focused" ||
          prop.name === "disabled" || prop.name === "checked" || prop.name === "selected" ||
          prop.name === "expanded" || prop.name === "haspopup" || prop.name === "required" ||
          prop.name === "invalid" || prop.name === "level" || prop.name === "valuemin" ||
          prop.name === "valuemax" || prop.name === "valuenow" || prop.name === "valuetext" ||
          prop.name === "multiselectable" || prop.name === "readonly") {
        out[prop.name] = prop.value?.value ?? prop.value ?? true
      }
    }
    return Object.keys(out).length ? out : undefined
  }
  
  async function domFallbackSnapshot(tabId, maxElements) {
    const result = await chromeDebuggerSendCommand(
      { tabId },
      "Runtime.evaluate",
      {
        expression: `(() => {
          const elements = [];
          const interactive = 'a,button,input,select,textarea,[role="button"],[role="link"],[role="textbox"],[role="combobox"],[role="checkbox"],[role="radio"],[onclick]';
          const all = document.querySelectorAll(interactive);
          for (let i = 0; i < Math.min(all.length, ${maxElements}); i++) {
            const el = all[i];
            const rect = el.getBoundingClientRect();
            if (rect.width === 0 && rect.height === 0) continue;
            if (rect.bottom < 0 || rect.top > window.innerHeight) continue;
            elements.push({
              tag: el.tagName.toLowerCase(),
              id: el.id || undefined,
              name: (el.getAttribute('name') || '').slice(0, 100) || undefined,
              text: (el.textContent || '').trim().slice(0, 200) || undefined,
              type: el.type || undefined,
              placeholder: (el.placeholder || '').slice(0, 100) || undefined,
              href: el.href || undefined,
              role: el.getAttribute('role') || undefined,
              ariaLabel: (el.getAttribute('aria-label') || '').slice(0, 200) || undefined,
              rect: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) },
              disabled: el.disabled || el.getAttribute('aria-disabled') === 'true',
            });
          }
          return elements;
        })()`,
        returnByValue: true,
      }
    )
    const rawElements = result?.result?.value || []
    return rawElements.map((el, i) => ({
      uid: `yunti-${i + 1}`,
      role: el.role || el.tag || "element",
      name: el.ariaLabel || el.text || el.name || el.placeholder || el.id || "",
      tag: el.tag,
      id: el.id,
      type: el.type,
      placeholder: el.placeholder,
      href: el.href,
      rect: el.rect,
      disabled: el.disabled,
    }))
  }
  
  async function clickByUid(tabId, session, args = {}) {
    const uid = String(args.uid || "").trim()
    if (uid) {
      let point
      try {
        point = await resolveUidCenter(tabId, session, uid)
      } catch (error) {
        return buildUidPointFailureResult(session, uid, "click", error?.message || String(error))
      }
      const result = await chrome.tabs.sendMessage(tabId, {
        type: "yunti_execute_tool",
        tool: "yunti_click",
        arguments: uidTargetArguments(session, args, point),
      })
      if (!result || typeof result !== "object" || result.clicked !== true) {
        return buildUidPointFailureResult(session, uid, "click", result?.error || "Uid click failed", result)
      }
      const roundedX = Math.round(point.x)
      const roundedY = Math.round(point.y)
      return {
        ...result,
        uid,
        x: roundedX,
        y: roundedY,
        browserSessionId: session.browserSessionId,
        action: "click",
        target: { uid, x: roundedX, y: roundedY },
        ok: true,
        recoverable: false,
        nextStepHint: "Click dispatched without attaching Chrome debugger. Observe again or read page state to verify the intended change.",
      }
    }
    const x = Number(args.x)
    const y = Number(args.y)
    if (Number.isFinite(x) || Number.isFinite(y)) {
      if (!Number.isFinite(x) || !Number.isFinite(y)) {
        throw new Error("yunti_click coordinate mode requires both x and y. Use yunti_click_at with x/y, or call yunti_take_snapshot and pass uid.")
      }
      const result = await chrome.tabs.sendMessage(tabId, {
        type: "yunti_execute_tool",
        tool: "yunti_click",
        arguments: { ...args, x, y },
      })
      if (!result || typeof result !== "object" || result.clicked !== true) return result
      const roundedX = Math.round(x)
      const roundedY = Math.round(y)
      return {
        ...result,
        x: roundedX,
        y: roundedY,
        browserSessionId: session.browserSessionId,
        method: "coordinate",
        action: "click",
        target: { method: "coordinate", x: roundedX, y: roundedY },
        ok: true,
        recoverable: false,
        nextStepHint: "Coordinate click dispatched without attaching Chrome debugger. Observe again, read page state, or use a fresh uid when possible to verify the intended change.",
      }
    }
    const selector = String(args.selector || "").trim()
    if (!selector) {
      throw new Error("yunti_click requires uid, selector, or both x and y. Call yunti_take_snapshot to get uid, pass a CSS selector, or use yunti_click_at for coordinate-only clicks.")
    }
    const contentResult = await chrome.tabs.sendMessage(tabId, {
      type: "yunti_execute_tool",
      tool: "yunti_click",
      arguments: args,
    })
    if (contentResult && typeof contentResult === "object" && contentResult.clicked === true) {
      return {
        ...contentResult,
        selector,
        browserSessionId: session.browserSessionId,
        method: "selector",
        action: "click",
        target: { selector, method: "selector" },
        ok: true,
        recoverable: false,
        nextStepHint: "Selector click dispatched. Observe again, read page state, or use a fresh uid when possible to verify the intended change.",
      }
    }
    return buildSelectorActionFailureResult(session, "click", selector, contentResult, {
      recommendedTools: ["yunti_observe_page", "yunti_wait_for", "yunti_click"],
      nextAction: "observe-or-wait-before-retrying-click",
      decision: "inspect-readiness-before-selector-click-retry",
      message: "The selector click could not be completed yet. Wait for the target to appear, become enabled, or stop being covered before retrying the same click.",
    })
  }
  
  async function hoverByUid(tabId, session, args = {}) {
    const uid = String(args.uid || "").trim()
    if (uid) {
      let point
      try {
        point = await resolveUidCenter(tabId, session, uid)
      } catch (error) {
        return buildUidPointFailureResult(session, uid, "hover", error?.message || String(error))
      }
      const result = await chrome.tabs.sendMessage(tabId, {
        type: "yunti_execute_tool",
        tool: "yunti_hover",
        arguments: uidTargetArguments(session, args, point),
      })
      if (!result || typeof result !== "object" || result.hovered !== true) {
        return buildUidPointFailureResult(session, uid, "hover", result?.error || "Uid hover failed", result)
      }
      const roundedX = Math.round(point.x)
      const roundedY = Math.round(point.y)
      return {
        ...result,
        uid,
        x: roundedX,
        y: roundedY,
        browserSessionId: session.browserSessionId,
        action: "hover",
        target: { uid, x: roundedX, y: roundedY },
        ok: true,
        recoverable: false,
        nextStepHint: "Hover dispatched without attaching Chrome debugger. Observe again or read page state to verify menus, tooltips, or hover-only controls.",
      }
    }
    const x = Number(args.x)
    const y = Number(args.y)
    if (Number.isFinite(x) || Number.isFinite(y)) {
      if (!Number.isFinite(x) || !Number.isFinite(y)) {
        throw new Error("yunti_hover coordinate mode requires both x and y. Call yunti_take_snapshot to get uid, pass selector, or provide both coordinates.")
      }
      const result = await chrome.tabs.sendMessage(tabId, {
        type: "yunti_execute_tool",
        tool: "yunti_hover",
        arguments: { ...args, x, y },
      })
      if (!result || typeof result !== "object" || result.hovered !== true) return result
      const roundedX = Math.round(x)
      const roundedY = Math.round(y)
      return {
        ...result,
        hovered: true,
        x: roundedX,
        y: roundedY,
        browserSessionId: session.browserSessionId,
        method: "coordinate",
        action: "hover",
        target: { method: "coordinate", x: roundedX, y: roundedY },
        ok: true,
        recoverable: false,
        nextStepHint: "Coordinate hover dispatched without attaching Chrome debugger. Observe again, read page state, or use a fresh uid when possible to verify menus, tooltips, or hover-only controls.",
      }
    }
    const selector = String(args.selector || "").trim()
    if (!selector) {
      throw new Error("yunti_hover requires uid, selector, or both x and y. Call yunti_take_snapshot to get uid or pass a CSS selector.")
    }
    const result = await chrome.tabs.sendMessage(tabId, {
      type: "yunti_execute_tool",
      tool: "yunti_hover",
      arguments: args,
    })
    if (!result || typeof result !== "object" || result.hovered !== true) {
      return buildSelectorActionFailureResult(session, "hover", selector, result, {
        recommendedTools: ["yunti_observe_page", "yunti_wait_for", "yunti_hover"],
        nextAction: "observe-or-wait-before-retrying-hover",
        decision: "inspect-readiness-before-selector-hover-retry",
        message: "The selector hover could not be completed yet. Wait for the target to appear, become visible, or stop being covered before retrying.",
      })
    }
    return {
      ...result,
      hovered: true,
      selector,
      browserSessionId: session.browserSessionId,
      method: "selector",
      action: "hover",
      target: { selector, method: "selector" },
      ok: true,
      recoverable: false,
      nextStepHint: "Selector hover dispatched without attaching Chrome debugger. Observe again, read page state, or use a fresh uid when possible to verify menus, tooltips, or hover-only controls.",
    }
  }
  
  async function fillByUid(tabId, session, args = {}) {
    validateFillArgs(args)
    const uid = String(args.uid || "").trim()
    const value = String(args.value)
    if (uid) {
      try {
        let point
        try {
          point = await resolveUidCenter(tabId, session, uid)
        } catch (error) {
          return buildUidFillFailureResult(session, uid, {
            code: "UID_COORDINATES_UNAVAILABLE",
            error: error?.message || String(error),
          })
        }
        const result = await chrome.tabs.sendMessage(tabId, {
          type: "yunti_execute_tool",
          tool: "yunti_fill",
          arguments: uidTargetArguments(session, args, point),
        })
        if (!result || typeof result !== "object" || result.filled !== true) {
          return buildUidFillFailureResult(session, uid, result)
        }
        const method = result.method || "dom"
        if (result.valueApplied === false) {
          return buildUidFillFailureResult(session, uid, {
            ...result,
            code: "VALUE_NOT_APPLIED",
            error: `Filled value did not remain on uid ${uid}`,
            method,
            expectedValueLength: value.length,
          })
        }
        return {
          ...result,
          filled: true,
          uid,
          method,
          value,
          browserSessionId: session.browserSessionId,
          action: "fill",
          target: { uid, method },
          ok: true,
          recoverable: false,
          nextStepHint: method === "contenteditable"
            ? "Contenteditable fill dispatched. Observe again, read page text, or evaluate textContent to verify the intended change."
            : "Fill dispatched without attaching Chrome debugger. Observe again, read page state, or evaluate the field value to verify the intended change.",
        }
    } catch (error) {
      return buildUidFillFailureResult(session, uid, {
        error: error?.message || "Uid fill failed",
      })
    }
    }
  
    const selector = String(args.selector || "").trim()
    let result
    try {
      result = await chrome.tabs.sendMessage(tabId, {
        type: "yunti_execute_tool",
        tool: "yunti_fill",
        arguments: args,
      })
    } catch (error) {
      return buildSelectorFillFailureResult(session, selector, {
        error: error?.message || "Selector fill failed",
      })
    }

    if (!result || typeof result !== "object" || result.filled !== true) {
      return buildSelectorFillFailureResult(session, selector, result)
    }

    return {
      ...result,
      selector,
      method: result.method || "selector",
      browserSessionId: session.browserSessionId,
      action: "fill",
      target: { selector, method: "selector" },
      ok: true,
      recoverable: false,
      nextStepHint: "Selector fill dispatched. Observe again, read page state, or evaluate the field value to verify the intended change.",
    }
  }

  function buildSelectorFillFailureResult(session, selector, fillResult = {}) {
    const error = fillResult?.error || "Selector fill failed"
    const code = fillResult?.code || inferFillFailureCode(error, "SELECTOR_FILL_FAILED")
    const recoveryHint = {
      reason: "selector-fill-failed",
      recommendedTools: ["yunti_observe_page", "yunti_take_snapshot", "yunti_evaluate_script", "yunti_wait_for", "yunti_fill"],
      nextAction: code === "ELEMENT_NOT_FOUND" ? "observe-again" : "inspect-target-element",
      decision: code === "ELEMENT_NOT_FOUND" ? "refresh-observation-or-selector-before-retry" : "inspect-editability-before-retry",
      selector,
      message: "The selector fill could not be completed. Inspect whether the selector still matches an editable element, observe again for a fresh uid, or evaluate the field before retrying.",
    }

    if (["TARGET_HIDDEN", "TARGET_DISABLED", "TARGET_READONLY", "TARGET_OBSCURED"].includes(code)) {
      recoveryHint.nextAction = "wait-for-actionability"
      recoveryHint.decision = "wait-before-selector-fill-retry"
      recoveryHint.message = "The selector fill target exists but is not ready yet. Wait for it to appear, enable, unlock, or stop being covered before retrying the same fill."
    }

    return {
      ...(fillResult && typeof fillResult === "object" ? fillResult : {}),
      filled: false,
      selector,
      browserSessionId: session.browserSessionId,
      action: "fill",
      target: { selector, method: "selector" },
      ok: false,
      recoverable: true,
      code,
      error,
      recoveryHint,
      nextStepHint: "Selector fill failed. Observe again for a fresh uid, inspect whether the target is editable, or retry with a stable selector before repeating the same fill.",
    }
  }

  function buildUidFillFailureResult(session, uid, fillResult = {}) {
    const availableValues = Array.isArray(fillResult?.availableValues) ? fillResult.availableValues : undefined
    const availableTexts = Array.isArray(fillResult?.availableTexts) ? fillResult.availableTexts : undefined
    const error = fillResult?.error || `Cannot fill uid ${uid}`
    const code = fillResult?.code || inferFillFailureCode(error, "UID_FILL_FAILED")
    const recoveryHint = {
      reason: "uid-fill-failed",
      recommendedTools: ["yunti_observe_page", "yunti_take_snapshot", "yunti_evaluate_script", "yunti_fill"],
      nextAction: "inspect-target-element",
      decision: "inspect-editability-before-retry",
      uid,
      ...(availableValues ? { availableValues } : {}),
      ...(availableTexts ? { availableTexts } : {}),
      message: "The uid fill could not be completed. Refresh observation if the uid may be stale, inspect whether the target is editable, or retry with selector fallback.",
    }

    if (code === "ELEMENT_NOT_FOUND") {
      recoveryHint.nextAction = "observe-again"
      recoveryHint.decision = "refresh-observation-before-retry"
    } else if (code === "OPTION_NOT_FOUND") {
      recoveryHint.nextAction = "inspect-available-options"
      recoveryHint.decision = "inspect-options-before-retry"
    } else if (code === "VALUE_NOT_APPLIED") {
      recoveryHint.nextAction = "verify-field-state"
      recoveryHint.decision = "inspect-controlled-or-masked-field-before-retry"
      recoveryHint.message = "The fill dispatched, but the field value did not remain afterward. Inspect whether the target is framework-controlled, masked, or requires typing/press_key semantics before retrying."
    }

    return {
      ...(fillResult && typeof fillResult === "object" ? fillResult : {}),
      filled: false,
      uid,
      browserSessionId: session.browserSessionId,
      action: "fill",
      target: { uid, method: "uid" },
      ok: false,
      recoverable: true,
      code,
      error,
      ...(availableValues ? { availableValues } : {}),
      ...(availableTexts ? { availableTexts } : {}),
      recoveryHint,
      nextStepHint: "Uid fill failed. Observe again for a fresh uid, inspect whether the target is editable or a select with available options, or retry with selector fallback before repeating the same fill.",
    }
  }

  function inferFillFailureCode(error, fallbackCode) {
    const message = String(error || "").toLowerCase()
    if (message.includes("not found") || message.includes("cannot resolve coordinates")) return "ELEMENT_NOT_FOUND"
    if (message.includes("did not remain") || message.includes("did not stick") || message.includes("not applied")) return "VALUE_NOT_APPLIED"
    if (
      message.includes("not editable") ||
      message.includes("no editable target") ||
      message.includes("cannot accept text") ||
      message.includes("disabled") ||
      message.includes("read only") ||
      message.includes("readonly") ||
      message.includes("hidden") ||
      message.includes("no size")
    ) return "TARGET_NOT_EDITABLE"
    return fallbackCode
  }

  function buildFillEditabilityError(uid, elInfo = {}) {
    const tag = elInfo?.tag || "unknown"
    const type = elInfo?.type ? ` type=${elInfo.type}` : ""
    const reasons = []
    if (elInfo?.hidden) reasons.push("hidden or has no size")
    if (elInfo?.disabled) reasons.push("disabled")
    if (elInfo?.readOnly) reasons.push("readonly")
    if (elInfo?.editable === false) reasons.push("not editable")
    const reason = reasons.length ? reasons.join(", ") : "not editable"
    return `Target at uid ${uid} is not editable (${tag}${type}: ${reason})`
  }

  function summarizeFillTarget(elInfo = {}) {
    return {
      tag: elInfo?.tag,
      ...(elInfo?.type ? { type: elInfo.type } : {}),
      ...(elInfo?.contentEditable !== undefined ? { contentEditable: Boolean(elInfo.contentEditable) } : {}),
      ...(elInfo?.disabled !== undefined ? { disabled: Boolean(elInfo.disabled) } : {}),
      ...(elInfo?.readOnly !== undefined ? { readOnly: Boolean(elInfo.readOnly) } : {}),
      ...(elInfo?.hidden !== undefined ? { hidden: Boolean(elInfo.hidden) } : {}),
      ...(elInfo?.editable !== undefined ? { editable: Boolean(elInfo.editable) } : {}),
    }
  }

  async function scrollPage(tabId, session, args = {}) {
    const uid = String(args.uid || "").trim()
    let scrollArgs = args
    if (uid) {
      let point
      try {
        point = await resolveUidCenter(tabId, session, uid)
      } catch (error) {
        return buildUidScrollFailureResult(session, uid, {
          error: error?.message || "Uid scroll failed",
        })
      }
      scrollArgs = uidTargetArguments(session, args, point)
    }
    const result = await chrome.tabs.sendMessage(tabId, {
      type: "yunti_execute_tool",
      tool: "yunti_scroll",
      arguments: scrollArgs,
    })

    if (!result || typeof result !== "object" || result.scrolled !== true) {
      return result
    }

    const hasComparableScrollPosition =
      Number.isFinite(Number(result.before?.left)) &&
      Number.isFinite(Number(result.before?.top)) &&
      Number.isFinite(Number(result.after?.left)) &&
      Number.isFinite(Number(result.after?.top))
    const moved = hasComparableScrollPosition
      ? Number(result.before.left) !== Number(result.after.left) ||
        Number(result.before.top) !== Number(result.after.top)
      : undefined
    const noMovement = moved === false
    const edgeHint = noMovement ? inferScrollEdgeHint(result.deltaX, result.deltaY) : undefined
    const recoveryHint = noMovement ? buildScrollRecoveryHint(session, uid, edgeHint, result) : undefined
    const partialMovement = moved === true ? buildScrollPartialMovementHint(result, scrollArgs) : undefined
    const coordinateFallbackHint = !uid ? buildCoordinateScrollFallbackHint(result) : undefined

    return {
      ...result,
      browserSessionId: session.browserSessionId,
      action: "scroll",
      ...(uid ? { uid, method: "uid" } : {}),
      ...(uid ? { scrollTarget: { uid, method: "uid" } } : {}),
      ...(moved !== undefined ? { moved } : {}),
      ...(noMovement ? { code: "NO_SCROLL_MOVEMENT" } : {}),
      ...(edgeHint ? { edgeHint } : {}),
      ...(recoveryHint ? { recoveryHint } : {}),
      ...(partialMovement ? { partialMovement } : {}),
      ...(coordinateFallbackHint ? { coordinateFallbackHint } : {}),
      ok: !noMovement,
      recoverable: noMovement,
      nextStepHint: noMovement
        ? `Scroll dispatched but before/after positions did not change${edgeHint ? ` (${edgeHint})` : ""}. Observe again, inspect scroll boundaries, try the nearest scrollable container uid, or stop repeating the same scroll.`
        : partialMovement
          ? `Scroll moved partially${partialMovement.edgeHint ? ` (${partialMovement.edgeHint})` : ""}. Observe again and compare scroll positions before repeating the same scroll.`
        : coordinateFallbackHint
          ? "Coordinate scroll fell back to document scrolling. Observe again, inspect scrollableContainers[], and prefer a fresh scrollable container uid if a nested panel was intended."
        : uid
          ? "Uid-targeted scroll dispatched. Observe again or read page state to verify the intended container position."
          : "Scroll dispatched. Observe again or read page state to verify the intended viewport or container position.",
    }
  }

  function buildCoordinateScrollFallbackHint(result = {}) {
    if (result.coordinateScrollFallback !== "document") return undefined
    return {
      reason: "coordinate-scroll-document-fallback",
      nextAction: "observe-for-scrollable-container",
      decision: "prefer-fresh-scrollable-container-uid",
      recommendedTools: ["yunti_observe_page", "yunti_scroll"],
      ...(result.coordinateTarget ? { coordinateTarget: result.coordinateTarget } : {}),
      message: "The coordinate scroll did not find a nested scrollable container and fell back to document scrolling. Observe again and choose a fresh scrollableContainers[] uid when a panel or sidebar was intended.",
    }
  }

  function buildUidScrollFailureResult(session, uid, scrollResult = {}) {
    const error = scrollResult?.error || `Cannot scroll uid ${uid}`
    const code = scrollResult?.code || inferScrollFailureCode(error)
    const recoveryHint = {
      reason: "uid-scroll-failed",
      recommendedTools: ["yunti_observe_page", "yunti_take_snapshot", "yunti_scroll"],
      nextAction: "observe-again",
      decision: "refresh-scrollable-container-uid-before-retry",
      uid,
      message: "The uid scroll could not resolve a current target. Refresh observation, choose a fresh scrollable container uid from scrollableContainers[], or use document/coordinate scroll fallback before retrying.",
    }

    return {
      ...(scrollResult && typeof scrollResult === "object" ? scrollResult : {}),
      scrolled: false,
      uid,
      browserSessionId: session.browserSessionId,
      action: "scroll",
      target: { uid, method: "uid" },
      ok: false,
      recoverable: true,
      code,
      error,
      recoveryHint,
      nextStepHint: "Uid scroll failed. Observe again for a fresh scrollable container uid, inspect scrollableContainers[], or retry with document/coordinate fallback before repeating the same uid scroll.",
    }
  }

  function inferScrollFailureCode(error) {
    const message = String(error || "").toLowerCase()
    if (message.includes("not found") || message.includes("uid") && message.includes("latest page uid map")) {
      return "UID_NOT_FOUND"
    }
    if (message.includes("cannot resolve coordinates") || message.includes("off-screen") || message.includes("hidden") || message.includes("stale")) {
      return "UID_COORDINATES_UNAVAILABLE"
    }
    return "UID_SCROLL_FAILED"
  }

  function inferScrollEdgeHint(deltaX, deltaY) {
    const x = Number(deltaX)
    const y = Number(deltaY)
    if (Number.isFinite(y) && y > 0) return "possible-bottom-edge"
    if (Number.isFinite(y) && y < 0) return "possible-top-edge"
    if (Number.isFinite(x) && x > 0) return "possible-right-edge"
    if (Number.isFinite(x) && x < 0) return "possible-left-edge"
    return "no-delta"
  }

  function buildScrollPartialMovementHint(result = {}, args = {}) {
    const beforeLeft = Number(result.before?.left)
    const beforeTop = Number(result.before?.top)
    const afterLeft = Number(result.after?.left)
    const afterTop = Number(result.after?.top)
    if (
      !Number.isFinite(beforeLeft) ||
      !Number.isFinite(beforeTop) ||
      !Number.isFinite(afterLeft) ||
      !Number.isFinite(afterTop)
    ) return undefined

    const requestedDeltaX = Number(result.deltaX ?? args.deltaX ?? 0)
    const requestedDeltaY = Number(result.deltaY ?? args.deltaY ?? 0)
    const actualDeltaX = afterLeft - beforeLeft
    const actualDeltaY = afterTop - beforeTop
    const axes = []
    if (isPartialScrollMovement(requestedDeltaX, actualDeltaX)) axes.push("horizontal")
    if (isPartialScrollMovement(requestedDeltaY, actualDeltaY)) axes.push("vertical")
    if (!axes.length) return undefined

    return {
      reason: "partial-scroll-movement",
      axes,
      requestedDeltaX,
      requestedDeltaY,
      actualDeltaX,
      actualDeltaY,
      edgeHint: inferScrollEdgeHint(requestedDeltaX, requestedDeltaY),
      nextAction: "observe-again",
      decision: "observe-before-continuing-scroll",
      message: "The scroll position changed, but less than the requested delta. Observe again before repeating the same scroll to verify whether the target container hit an edge or a different container should be used.",
    }
  }

  function isPartialScrollMovement(requestedDelta, actualDelta) {
    if (!Number.isFinite(requestedDelta) || !Number.isFinite(actualDelta)) return false
    if (requestedDelta === 0 || actualDelta === 0) return false
    if (Math.sign(requestedDelta) !== Math.sign(actualDelta)) return false
    return Math.abs(actualDelta) < Math.abs(requestedDelta)
  }

  function buildScrollRecoveryHint(session, uid, edgeHint, result = {}) {
    const hint = {
      reason: "no-scroll-movement",
      recommendedTools: ["yunti_observe_page", "yunti_scroll"],
      nextAction: "observe-again",
    }
    if (edgeHint) hint.edgeHint = edgeHint
    if (uid) {
      hint.uid = uid
      hint.currentTarget = "scrollable-container"
      const target = pageUidStore.get(session.browserSessionId)?.uidMap?.[uid]
      if (target) {
        hint.lastObservedContainer = {
          uid,
          canScrollVertical: Boolean(target.canScrollVertical),
          canScrollHorizontal: Boolean(target.canScrollHorizontal),
          ...(Number.isFinite(Number(target.pixelsAbove)) ? { pixelsAbove: Number(target.pixelsAbove) } : {}),
          ...(Number.isFinite(Number(target.pixelsBelow)) ? { pixelsBelow: Number(target.pixelsBelow) } : {}),
          ...(Number.isFinite(Number(target.pixelsLeft)) ? { pixelsLeft: Number(target.pixelsLeft) } : {}),
          ...(Number.isFinite(Number(target.pixelsRight)) ? { pixelsRight: Number(target.pixelsRight) } : {}),
        }
      }
    } else {
      hint.currentTarget = "document-or-coordinate-container"
    }
    if (edgeHint === "possible-bottom-edge" || edgeHint === "possible-top-edge") {
      hint.nextAction = uid ? "try-opposite-direction-or-nearest-container" : "observe-for-scrollable-container"
    } else if (edgeHint === "possible-right-edge" || edgeHint === "possible-left-edge") {
      hint.nextAction = uid ? "try-opposite-horizontal-direction-or-nearest-container" : "observe-for-horizontal-container"
    } else if (edgeHint === "no-delta") {
      hint.nextAction = "provide-nonzero-scroll-delta"
    }
    const decision = buildScrollRecoveryDecision(uid, edgeHint)
    if (decision) hint.decision = decision
    const suggestedRetry = buildScrollSuggestedRetry(uid, edgeHint, result)
    if (suggestedRetry) hint.suggestedRetry = suggestedRetry
    hint.message = "The scroll command dispatched, but the scroll position did not change. Refresh observation before retrying, inspect scroll boundaries, or target a different scrollable container uid."
    return hint
  }

  function buildScrollRecoveryDecision(uid, edgeHint) {
    if (edgeHint === "no-delta") return "provide-nonzero-delta"
    if (edgeHint === "possible-bottom-edge" || edgeHint === "possible-top-edge") {
      return uid ? "retry-opposite-vertical-on-same-container-once" : "observe-for-scrollable-container"
    }
    if (edgeHint === "possible-right-edge" || edgeHint === "possible-left-edge") {
      return uid ? "retry-opposite-horizontal-on-same-container-once" : "observe-for-horizontal-scrollable-container"
    }
    return undefined
  }

  function buildScrollSuggestedRetry(uid, edgeHint, result = {}) {
    const retry = {}
    const deltaX = Number(result.deltaX)
    const deltaY = Number(result.deltaY)
    if (edgeHint === "possible-bottom-edge" || edgeHint === "possible-top-edge") {
      if (!Number.isFinite(deltaY) || deltaY === 0) return undefined
      retry.deltaY = -deltaY
    } else if (edgeHint === "possible-right-edge" || edgeHint === "possible-left-edge") {
      if (!Number.isFinite(deltaX) || deltaX === 0) return undefined
      retry.deltaX = -deltaX
    } else {
      return undefined
    }
    if (uid) retry.uid = uid
    retry.note = uid
      ? "Try the opposite direction once on the same observed container, then observe again or switch to a nearer scrollable container if it still does not move."
      : "Observe first for a scrollable container uid; only use this opposite delta if document scrolling is still the intended target."
    return retry
  }

  async function selectElement(tabId, session, args = {}) {
    const uid = String(args.uid || "").trim()
    const value = String(args.value ?? "")
    const text = String(args.text ?? "")
    if (uid) {
      const matchMode = text ? "text" : "value"
      const targetOption = text || value
      let point
      try {
        point = await resolveUidCenter(tabId, session, uid)
      } catch (error) {
        return buildUidSelectFailureResult(session, uid, matchMode, targetOption, {
          code: "UID_COORDINATES_UNAVAILABLE",
          error: error?.message || String(error),
        })
      }
      const selectResult = await chrome.tabs.sendMessage(tabId, {
        type: "yunti_execute_tool",
        tool: "yunti_select",
        arguments: uidTargetArguments(session, args, point),
      })
      if (!selectResult?.selected) {
        return buildUidSelectFailureResult(session, uid, matchMode, targetOption, selectResult)
      }
      return {
        ...selectResult,
        selected: true,
        uid,
        value: selectResult.value,
        text: selectResult.text,
        selectedIndex: selectResult.selectedIndex,
        browserSessionId: session.browserSessionId,
        action: "select",
        target: { uid, method: matchMode === "text" ? "uid.text" : "uid.value" },
        ok: true,
        recoverable: false,
        nextStepHint: matchMode === "text"
          ? "Uid select dispatched by visible option text without attaching Chrome debugger. Observe again, read page state, or evaluate the select value to verify the intended change."
          : "Uid select dispatched by option value without attaching Chrome debugger. Observe again, read page state, or evaluate the select value to verify the intended change.",
      }
    }

    const selector = String(args.selector || "").trim()
    let result
    try {
      result = await chrome.tabs.sendMessage(tabId, {
        type: "yunti_execute_tool",
        tool: "yunti_select",
        arguments: args,
      })
    } catch (error) {
      return buildSelectorSelectFailureResult(session, selector, args.value, {
        code: "SELECTOR_SELECT_FAILED",
        error: error?.message || "Selector select failed",
      })
    }

    if (!result || typeof result !== "object" || result.selected !== true) {
      return buildSelectorSelectFailureResult(session, selector, args.value, result)
    }

    const requestedValue = String(args.value ?? "")
    const disabledOption = Array.isArray(result.options)
      ? result.options.find((option) => String(option?.value ?? "") === requestedValue && option.disabled === true)
      : undefined
    if (requestedValue && disabledOption) {
      return buildSelectorSelectFailureResult(session, selector, requestedValue, {
        ...result,
        selected: false,
        code: "OPTION_DISABLED",
        error: "Option value is disabled",
        disabledValue: String(disabledOption.value ?? ""),
        disabledText: String(disabledOption.text ?? ""),
      })
    }
    if (requestedValue && String(result.value ?? "") !== requestedValue) {
      return buildSelectorSelectFailureResult(session, selector, requestedValue, {
        ...result,
        code: "OPTION_NOT_FOUND",
        error: "Option value not found",
        actualValue: result.value,
      })
    }

    return {
      ...result,
      selector,
      browserSessionId: session.browserSessionId,
      action: "select",
      target: { selector, method: "selector" },
      ok: true,
      recoverable: false,
      nextStepHint: "Select dispatched. Observe again, read page state, or evaluate the select value to verify the intended change.",
    }
  }

  function buildSelectorSelectFailureResult(session, selector, targetOption, selectResult = {}) {
    const availableValues = Array.isArray(selectResult?.availableValues) ? selectResult.availableValues : undefined
    const availableTexts = Array.isArray(selectResult?.availableTexts) ? selectResult.availableTexts : undefined
    const disabledValue = selectResult?.disabledValue !== undefined ? String(selectResult.disabledValue) : undefined
    const disabledText = selectResult?.disabledText !== undefined ? String(selectResult.disabledText) : undefined
    const code = selectResult?.code || (selectResult?.selected === false ? "SELECTOR_SELECT_FAILED" : "SELECTOR_SELECT_FAILED")
    const error = selectResult?.error || "Selector select failed"
    const recoveryHint = {
      reason: "selector-select-failed",
      recommendedTools: ["yunti_observe_page", "yunti_take_snapshot", "yunti_evaluate_script", "yunti_wait_for", "yunti_select"],
      nextAction: code === "OPTION_NOT_FOUND" || code === "OPTION_DISABLED" ? "inspect-available-options" : "inspect-target-element",
      decision: code === "OPTION_DISABLED" ? "choose-enabled-option-or-unlock-field" : code === "OPTION_NOT_FOUND" ? "inspect-options-before-retry" : "use-select-element-or-uid-fallback",
      selector,
      matchMode: "value",
      targetOption: String(targetOption ?? ""),
      ...(availableValues ? { availableValues } : {}),
      ...(availableTexts ? { availableTexts } : {}),
      ...(disabledValue ? { disabledValue } : {}),
      ...(disabledText ? { disabledText } : {}),
      message: "The selector select could not be completed. Inspect the target select element and available options before retrying, or use a fresh uid/value fallback.",
    }

    if (["TARGET_HIDDEN", "TARGET_DISABLED", "TARGET_OBSCURED"].includes(code)) {
      recoveryHint.nextAction = "wait-for-actionability"
      recoveryHint.decision = "wait-before-selector-select-retry"
      recoveryHint.message = "The selector select target exists but is not ready yet. Wait for it to appear, enable, or stop being covered before retrying."
    }

    return {
      ...(selectResult && typeof selectResult === "object" ? selectResult : {}),
      selected: false,
      selector,
      browserSessionId: session.browserSessionId,
      action: "select",
      target: { selector, method: "selector" },
      ok: false,
      recoverable: true,
      code,
      error,
      matchMode: "value",
      targetOption: String(targetOption ?? ""),
      ...(availableValues ? { availableValues } : {}),
      ...(availableTexts ? { availableTexts } : {}),
      recoveryHint,
      nextStepHint: "Selector select failed. Inspect available options, observe again for a fresh uid, or retry with uid/value fallback before repeating the same selector select.",
    }
  }

  function buildUidSelectFailureResult(session, uid, matchMode, targetOption, selectResult = {}) {
    const availableValues = Array.isArray(selectResult.availableValues) ? selectResult.availableValues : undefined
    const availableTexts = Array.isArray(selectResult.availableTexts) ? selectResult.availableTexts : undefined
    const disabledValue = selectResult?.disabledValue !== undefined ? String(selectResult.disabledValue) : undefined
    const disabledText = selectResult?.disabledText !== undefined ? String(selectResult.disabledText) : undefined
    const recoveryHint = {
      reason: "uid-select-failed",
      recommendedTools: ["yunti_observe_page", "yunti_take_snapshot", "yunti_evaluate_script", "yunti_select"],
      nextAction: "inspect-available-options",
      decision: selectResult.code === "OPTION_DISABLED" ? "choose-enabled-option-or-unlock-field" : "inspect-options-before-retry",
      uid,
      matchMode,
      targetOption,
      ...(availableValues ? { availableValues } : {}),
      ...(availableTexts ? { availableTexts } : {}),
      ...(disabledValue ? { disabledValue } : {}),
      ...(disabledText ? { disabledText } : {}),
      message: "The select option could not be matched. Inspect available options before retrying, refresh observation if the uid may be stale, or use selector/value fallback.",
    }

    if (selectResult.code === "ELEMENT_NOT_FOUND") {
      recoveryHint.nextAction = "observe-again"
      recoveryHint.decision = "refresh-observation-before-retry"
    } else if (selectResult.code === "NOT_SELECT") {
      recoveryHint.nextAction = "inspect-target-element"
      recoveryHint.decision = "use-select-element-or-selector-fallback"
    }

    return {
      selected: false,
      uid,
      browserSessionId: session.browserSessionId,
      action: "select",
      target: { uid, method: matchMode === "text" ? "uid.text" : "uid.value" },
      ok: false,
      recoverable: true,
      code: selectResult.code || "UID_SELECT_FAILED",
      error: selectResult.error || `Cannot select option at uid ${uid}`,
      matchMode,
      targetOption,
      ...(availableValues ? { availableValues } : {}),
      ...(availableTexts ? { availableTexts } : {}),
      ...(disabledValue ? { disabledValue } : {}),
      ...(disabledText ? { disabledText } : {}),
      recoveryHint,
      nextStepHint: "Uid select failed. Inspect available options, observe again for a fresh uid, or retry with selector/value fallback before repeating the same select.",
    }
  }

  function buildSelectorActionFailureResult(session, action, selector, contentResult = {}, recovery = {}) {
    const resultFieldByAction = {
      click: "clicked",
      hover: "hovered",
      fill: "filled",
      select: "selected",
      type_text: "typed",
      press_key: "pressed",
    }
    const resultField = resultFieldByAction[action] || action
    const code = String(contentResult?.code || `SELECTOR_${String(action).toUpperCase()}_FAILED`)
    const error = String(contentResult?.error || `Selector ${action} failed`)
    return {
      ...(contentResult && typeof contentResult === "object" ? contentResult : {}),
      [resultField]: false,
      selector,
      browserSessionId: session.browserSessionId,
      action,
      target: { selector, method: "selector" },
      ok: false,
      recoverable: true,
      code,
      error,
      recoveryHint: {
        reason: `selector-${action}-failed`,
        recommendedTools: recovery.recommendedTools || ["yunti_observe_page", "yunti_wait_for"],
        nextAction: recovery.nextAction || "observe-before-retry",
        decision: recovery.decision || "refresh-readiness-before-retry",
        selector,
        message: recovery.message || `The selector ${action} could not be completed.`,
      },
      nextStepHint: action === "hover"
        ? "Selector hover failed. Wait for the target to become visible and unobstructed, or observe again before retrying."
        : `Selector ${action} failed. Wait for the target to become ready, or observe again before retrying.`,
    }
  }

  function validateFillArgs(args = {}) {
    if (!Object.prototype.hasOwnProperty.call(args, "value") || args.value === undefined || args.value === null) {
      throw new Error("yunti_fill requires value. Pass { value: \"...\", uid: \"yunti-...\" } after yunti_take_snapshot, or pass value with a CSS selector.")
    }
    const uid = String(args.uid || "").trim()
    const selector = String(args.selector || "").trim()
    const hasX = Number.isFinite(Number(args.x))
    const hasY = Number.isFinite(Number(args.y))
    if (hasX || hasY) {
      throw new Error("yunti_fill does not support coordinate-only targeting. Call yunti_take_snapshot and pass uid, or pass selector with value.")
    }
    if (!uid && !selector) {
      throw new Error("yunti_fill requires uid or selector with value. Call yunti_take_snapshot to get uid, or pass a CSS selector.")
    }
  }
  
  async function clickViaSnapshotUid(tabId, session, uid) {
    const { x, y } = await resolveUidCenter(tabId, session, uid)
    await mouseClick(tabId, x, y, 1)
    const roundedX = Math.round(x)
    const roundedY = Math.round(y)
    return {
      clicked: true,
      uid,
      x: roundedX,
      y: roundedY,
      browserSessionId: session.browserSessionId,
      action: "click",
      target: { uid, x: roundedX, y: roundedY },
      ok: true,
      recoverable: false,
      nextStepHint: "Click dispatched. Observe again or read page state to verify the intended change.",
    }
  }
  
  async function hoverViaSnapshotUid(tabId, session, uid) {
    const { x, y } = await resolveUidCenter(tabId, session, uid)
    await mouseMove(tabId, x, y)
    const roundedX = Math.round(x)
    const roundedY = Math.round(y)
    return {
      hovered: true,
      uid,
      x: roundedX,
      y: roundedY,
      browserSessionId: session.browserSessionId,
      action: "hover",
      target: { uid, x: roundedX, y: roundedY },
      ok: true,
      recoverable: false,
      nextStepHint: "Hover dispatched. Observe again or read page state to verify menus, tooltips, or hover-only controls.",
    }
  }
  
  async function clickAtCoordinate(tabId, session, x, y) {
    await mouseClick(tabId, x, y, 1)
    const roundedX = Math.round(x)
    const roundedY = Math.round(y)
    return {
      clicked: true,
      x: roundedX,
      y: roundedY,
      browserSessionId: session.browserSessionId,
      method: "coordinate",
      action: "click",
      target: { method: "coordinate", x: roundedX, y: roundedY },
      ok: true,
      recoverable: false,
      nextStepHint: "Coordinate click dispatched. Observe again, read page state, or use a fresh uid when possible to verify the intended change.",
    }
  }
  
  async function resolveSelectorCenter(tabId, selector) {
    await ensureCdpAttached(tabId, "1.3")
    const escapedSelector = JSON.stringify(selector)
    const result = await chromeDebuggerSendCommand(
      { tabId },
      "Runtime.evaluate",
      {
        expression: `(() => {
          const element = document.querySelector(${escapedSelector});
          if (!element) return { ok: false, error: "Element not found: " + ${escapedSelector} };
          const rect = element.getBoundingClientRect();
          if (!rect || rect.width <= 0 || rect.height <= 0) {
            return { ok: false, error: "Element is hidden or has no size: " + ${escapedSelector} };
          }
          element.scrollIntoView({ block: "center", inline: "center" });
          const next = element.getBoundingClientRect();
          return {
            ok: true,
            x: next.left + next.width / 2,
            y: next.top + next.height / 2,
          };
        })()`,
        returnByValue: true,
      }
    )
    const value = result?.result?.value
    if (!value?.ok) {
      throw new Error(value?.error || `Element not found: ${selector}`)
    }
    return { x: Number(value.x), y: Number(value.y) }
  }
  
  function uidTargetArguments(session, args, point) {
    const { selector: _selector, ...targetArgs } = args
    return {
      ...targetArgs,
      uidSource: pageUidStore.get(session.browserSessionId)?.source,
      x: point.x, y: point.y,
    }
  }

  async function liveDomUidPoint(tabId, session, uid) {
    const result = await chrome.tabs.sendMessage(tabId, {
      type: "yunti_execute_tool", tool: "__yunti_resolve_uid",
      arguments: { uid, uidSource: pageUidStore.get(session.browserSessionId)?.source },
    })
    if (!result?.ok) {
      const error = new Error(result?.error || `Cannot resolve live uid ${uid}`)
      error.code = result?.code || "UID_NOT_FOUND"
      throw error
    }
    return result
  }

  async function resolveUidCenter(tabId, session, uid) {
    const point = resolveObservedUidCenter(session, uid)
    if (!point.ok) throw new Error(point.error)
    if (point.domUid) return liveDomUidPoint(tabId, session, uid)
    if (point.x !== undefined && point.y !== undefined) return { x: point.x, y: point.y }

    const node = point.element
    if (!node?.backendNodeId && !node?.nodeId) {
      throw new Error(
        `Cannot resolve coordinates for uid ${uid}. Run yunti_observe_page with includeRects enabled or use an explicit selector fallback.`
      )
    }
    await ensureCdpAttached(tabId, "1.3")
    const nodeRef = node.backendNodeId
      ? { backendNodeId: node.backendNodeId }
      : { nodeId: node.nodeId }
    await chromeDebuggerSendCommand({ tabId }, "DOM.scrollIntoViewIfNeeded", nodeRef).catch(() => {})
    const resolved = await chromeDebuggerSendCommand({ tabId }, "DOM.resolveNode", nodeRef)
    const objectId = resolved?.object?.objectId
    if (!objectId) throw new Error(`Cannot resolve the live DOM node for uid ${uid}`)
    const readiness = await chromeDebuggerSendCommand({ tabId }, "Runtime.callFunctionOn", {
      objectId, returnByValue: true,
      functionDeclaration: `function () {
        if (!this.isConnected) return { ok: false, error: 'Observed node is disconnected' };
        if (this.disabled || this.getAttribute('aria-disabled') === 'true') return { ok: false, error: 'Observed node is disabled' };
        const rect = this.getBoundingClientRect();
        const root = this.getRootNode();
        const hit = (root.elementFromPoint ? root : this.ownerDocument).elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
        return { ok: rect.width > 0 && rect.height > 0 && !!hit && (hit === this || this.contains(hit)), error: 'Observed node is hidden or obscured' };
      }`,
    }).finally(() => chromeDebuggerSendCommand({ tabId }, "Runtime.releaseObject", { objectId }).catch(() => {}))
    if (!readiness?.result?.value?.ok) throw new Error(readiness?.result?.value?.error || `Cannot verify node identity for uid ${uid}`)
    const offsets = await snapshotScrollOffsets(tabId)
    const box = await chromeDebuggerSendCommand({ tabId }, "DOM.getBoxModel", nodeRef)
    const quad = box?.model?.border || box?.model?.content || box?.model?.padding
    if (!Array.isArray(quad) || quad.length < 8) {
      throw new Error(`CDP did not return a usable box model for uid ${uid}`)
    }
    const xs = quad.filter((_value, index) => index % 2 === 0).map(Number)
    const ys = quad.filter((_value, index) => index % 2 === 1).map(Number)
    if (!xs.every(Number.isFinite) || !ys.every(Number.isFinite)) {
      throw new Error(`CDP returned invalid coordinates for uid ${uid}`)
    }
    return {
      x: (Math.min(...xs) + Math.max(...xs)) / 2 - offsets.x,
      y: (Math.min(...ys) + Math.max(...ys)) / 2 - offsets.y,
    }
  }

  function resolveObservedUidCenter(session, uid) {
    const uidState = pageUidStore.get(session.browserSessionId)
    const uidMap = uidState?.uidMap
    if (!uidMap || !uidMap[uid]) {
      return {
        ok: false,
        error: `uid ${uid} not found in the latest page uid map. Run yunti_observe_page again before retrying.`,
      }
    }
    const el = uidMap[uid]
    // A snapshot rectangle is an observation, not a live node position.
    if (el.source === "snapshot") return el.backendNodeId
      ? { ok: true, element: el }
      : { ok: false, error: `Cannot resolve a safe node identity for uid ${uid}. Run yunti_observe_page for DOM-bound uids.` }
    if (!el.rect && ["observe", "find"].includes(el.source)) return { ok: true, domUid: uid }
    if (el.rect && el.rect.width > 0 && el.rect.height > 0) {
      return {
        ok: true,
        x: el.rect.x + el.rect.width / 2,
        y: el.rect.y + el.rect.height / 2,
      }
    }
    // Accessibility nodes carry no geometry; keep the node reference so the uid
    // can still be resolved through the debugger box model instead of failing.
    if (el.backendNodeId || el.nodeId) return { ok: true, element: el }
    return {
      ok: false,
      error: `Cannot resolve coordinates for uid ${uid}. Run yunti_observe_page with includeRects enabled, scroll the element into view, or use an explicit selector fallback.`,
    }
  }

  function buildUidPointFailureResult(session, uid, action, error, diagnostics = {}) {
    const code = diagnostics.code || (/not found|latest page uid map/i.test(String(error || "")) ? "UID_NOT_FOUND" : "UID_COORDINATES_UNAVAILABLE")
    const resultFieldByAction = {
      click: "clicked",
      hover: "hovered",
      type: "typed",
      press: "pressed",
    }
    const resultField = resultFieldByAction[action] || `${action}ed`
    const recommendedToolByAction = {
      click: "yunti_click",
      hover: "yunti_hover",
      type: "yunti_type_text",
      press: "yunti_press_key",
    }
    const recommendedTool = recommendedToolByAction[action] || "yunti_observe_page"
    return {
      [resultField]: false,
      uid,
      browserSessionId: session.browserSessionId,
      action,
      target: { uid, method: "uid" },
      ok: false,
      recoverable: true,
      code,
      error: error || `Cannot ${action} uid ${uid}`,
      recoveryHint: {
        reason: `uid-${action}-failed`,
        recommendedTools: ["yunti_observe_page", recommendedTool],
        nextAction: "observe-again",
        decision: "refresh-observation-before-retry",
        uid,
        message: "The uid could not be resolved without attaching Chrome debugger. Observe again with rects enabled, scroll the target into view, or retry with selector fallback.",
      },
      nextStepHint: `Uid ${action} failed without attaching Chrome debugger. Observe again for a fresh visible uid before retrying.`,
    }
  }
  
  async function mouseClick(tabId, x, y, clickCount = 1) {
    await ensureCdpAttached(tabId, "1.3")
    const button = "left"
    await chromeDebuggerSendCommand({ tabId }, "Input.dispatchMouseEvent", {
      type: "mousePressed", x, y, button, clickCount,
    })
    await chromeDebuggerSendCommand({ tabId }, "Input.dispatchMouseEvent", {
      type: "mouseReleased", x, y, button, clickCount,
    })
  }
  
  async function mouseMove(tabId, x, y) {
    await ensureCdpAttached(tabId, "1.3")
    await chromeDebuggerSendCommand({ tabId }, "Input.dispatchMouseEvent", {
      type: "mouseMoved", x, y,
    })
  }
  
  async function fillForm(tabId, session, args = {}) {
    const fields = Array.isArray(args.fields) ? args.fields : []
    if (!fields.length) throw new Error("fields array is required")
  
    let filled = 0
    let failed = 0
    const results = []
  
    for (const field of fields) {
      try {
        const uid = String(field.uid || "").trim()
        let fieldResult
        if (uid) {
          fieldResult = await fillByUid(tabId, session, { uid, value: String(field.value || "") })
        } else {
          fieldResult = await fillByUid(tabId, session, { selector: field.selector, value: field.value })
        }
        const normalized = buildFillFormFieldResult(field, fieldResult)
        if (normalized.ok) filled++
        else failed++
        results.push(normalized)
      } catch (err) {
        failed++
        results.push({ uid: field.uid, selector: field.selector, ok: false, error: err?.message || String(err) })
      }
    }
  
    return {
      filled,
      failed,
      results,
      browserSessionId: session.browserSessionId,
      action: "fill_form",
      target: {
        fieldCount: fields.length,
        filled,
        failed,
      },
      ok: failed === 0,
      recoverable: failed > 0,
      nextStepHint: failed === 0
        ? "Form fill dispatched. Observe again, read page state, or evaluate field values to verify the intended changes."
        : "Form fill partially failed. Inspect per-field results, observe again for fresh uids, or retry failed fields with selector fallback.",
    }
  }

  function buildFillFormFieldResult(field, fieldResult = {}) {
    const ok = Boolean(fieldResult?.filled || fieldResult?.ok === true)
    if (ok) return { uid: field.uid, selector: field.selector, ok: true }

    const diagnostics = fieldResult && typeof fieldResult === "object" ? fieldResult : {}
    const preservedKeys = [
      "code",
      "error",
      "recoveryHint",
      "availableValues",
      "availableTexts",
      "nextStepHint",
    ]
    const result = { uid: field.uid, selector: field.selector, ok: false }
    for (const key of preservedKeys) {
      if (diagnostics[key] !== undefined) result[key] = diagnostics[key]
    }
    if (!result.error) result.error = "fill failed"
    return result
  }
  
  async function waitForCondition(tabId, session, args = {}) {
    const timeoutMs = Number.isFinite(Number(args.timeoutMs))
      ? Math.max(100, Math.min(30000, Number(args.timeoutMs)))
      : 5000
    const text = String(args.text || "").trim()
    const selector = String(args.selector || "").trim()
    const urlContains = String(args.urlContains || "").trim()
  
    if (!text && !selector && !urlContains) {
      throw new Error("At least one of text, selector, urlContains, or state is required")
    }

    // Explicit element-state waits cover the common "wait until the spinner is
    // gone / the row is attached" cases without requiring a text change.
    const state = String(args.state || "").trim().toLowerCase()
    if (state) {
      if (!selector) throw new Error("state waits require a selector")
      if (!["visible", "hidden", "attached", "detached"].includes(state)) {
        throw new Error("state must be visible, hidden, attached, or detached")
      }
      const stateStartedAt = Date.now()
      const stateDeadlineAt = stateStartedAt + timeoutMs
      while (Date.now() < stateDeadlineAt) {
        const probe = await probeElementState(tabId, selector)
        const matched =
          state === "visible"
            ? probe.visible
            : state === "hidden"
              ? !probe.attached || !probe.visible
              : state === "attached"
                ? probe.attached
                : !probe.attached
        if (matched) {
          return {
            found: true,
            condition: `state:${state}`,
            state,
            selector,
            waitedMs: Date.now() - stateStartedAt,
            browserSessionId: session.browserSessionId,
            probe,
          }
        }
        await delayCdp(150)
      }
      return {
        found: false,
        ok: false,
        code: "WAIT_TIMEOUT",
        retryable: false,
        recoverable: true,
        state,
        selector,
        timeoutMs,
        waitedMs: Date.now() - stateStartedAt,
        browserSessionId: session.browserSessionId,
        recoveryHint: {
          reason: "element-state-not-met",
          nextAction: "observe-again",
          recommendedTools: ["yunti_observe_page"],
        },
      }
    }

    const startTime = Date.now()
    const deadlineAt = startTime + timeoutMs
    const waiters = []
    // The page waiter also covers client-side route changes, which never reach the
    // tab-update listener; the background waiter below covers full navigations.
    waiters.push(waitForPageCondition(tabId, { text, selector, urlContains }, deadlineAt))
    if (urlContains) {
      waiters.push(waitForUrlMatch(tabId, urlContains, deadlineAt))
    }

    const match = await firstWaitMatch(waiters, deadlineAt)
    if (!match) {
      return buildWaitForTimeout(session, { text, selector, urlContains, timeoutMs }, timeoutMs)
    }
    return buildWaitForSuccess(
      session,
      { text, selector, urlContains, timeoutMs },
      match,
      Date.now() - startTime
    )
  }

  // The DOM wait runs inside the page: the observer subscribes to mutations and
  // walks open shadow roots plus same-origin iframes, so the background no longer
  // attaches the debugger or polls Runtime.evaluate every 200 ms.
  async function waitForPageCondition(tabId, payload, deadlineAt) {
    try {
      return normalizeWaitMatch(await sendContentWait(tabId, withRemainingWait(payload, deadlineAt)))
    } catch {
      // A navigation, extension reload, or missing injection can drop the
      // content runtime; recover it once, then retry before giving up.
      await ensureTabRegistered(tabId, { reason: "wait_for_recovery" }).catch(() => null)
      if (deadlineAt - Date.now() <= 0) return null
      return normalizeWaitMatch(await sendContentWait(tabId, withRemainingWait(payload, deadlineAt)))
    }
  }

  // The page-side wait must never outlive the tool deadline, including after a
  // recovery retry, or it would keep a message channel open past the timeout.
  function withRemainingWait(payload, deadlineAt) {
    return {
      ...payload,
      timeoutMs: Math.max(100, Math.min(30000, deadlineAt - Date.now())),
    }
  }

  function sendContentWait(tabId, payload) {
    return chrome.tabs.sendMessage(tabId, {
      type: "yunti_execute_tool",
      tool: "yunti_wait_for",
      arguments: payload,
    })
  }

  function normalizeWaitMatch(response) {
    if (!response || typeof response !== "object") return null
    if (response.ok === false && response.error) throw new Error(response.error)
    return response.found ? response : null
  }

  // URL waits live in the background so they survive navigation, and they are
  // event-driven instead of polled.
  function waitForUrlMatch(tabId, urlContains, deadlineAt) {
    return new Promise((resolve) => {
      let settled = false
      const target = Number(tabId)
      const match = { found: true, condition: "urlContains", value: urlContains }
      const finish = (value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        try {
          chrome.tabs?.onUpdated?.removeListener?.(listener)
        } catch {}
        resolve(value)
      }
      const listener = (updatedTabId, _changeInfo, tab) => {
        if (Number(updatedTabId) !== target) return
        if (String(tab?.url || "").includes(urlContains)) finish(match)
      }
      const timer = setTimeout(() => finish(null), Math.max(0, deadlineAt - Date.now()))
      try {
        chrome.tabs?.onUpdated?.addListener?.(listener)
      } catch {}
      Promise.resolve(chrome.tabs.get(tabId)).then(
        (tab) => {
          if (String(tab?.url || "").includes(urlContains)) finish(match)
        },
        () => {}
      )
    })
  }

  function firstWaitMatch(waiters, deadlineAt) {
    if (!waiters.length) return Promise.resolve(null)
    return new Promise((resolve, reject) => {
      let settled = false
      let pending = waiters.length
      let firstError = null
      const finish = (value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(value)
      }
      const fail = (error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(error)
      }
      const timer = setTimeout(() => finish(null), Math.max(0, deadlineAt - Date.now()))
      for (const waiter of waiters) {
        Promise.resolve(waiter).then(
          (value) => {
            pending -= 1
            if (value) finish(value)
            else if (pending === 0) finish(null)
          },
          (error) => {
            pending -= 1
            if (!firstError) firstError = error instanceof Error ? error : new Error(String(error))
            if (pending === 0) fail(firstError)
          }
        )
      }
    })
  }

  function buildWaitForTarget({ text, selector, urlContains, timeoutMs } = {}) {
    const target = {}
    if (text) target.text = text
    if (selector) target.selector = selector
    if (urlContains) target.urlContains = urlContains
    if (timeoutMs !== undefined) target.timeoutMs = timeoutMs
    return target
  }

  function buildWaitForSuccess(session, args, match = {}, waitedMs = 0) {
    const condition = typeof match.condition === "string"
      ? match.condition
      : match.found === "selector" || match.found === "text"
        ? match.found
        : undefined
    // Spread the raw match first: the content-script observer reports the matched
    // condition in `found` ("selector" / "text"), and spreading it after the
    // literal would overwrite the boolean this tool contract promises.
    const result = {
      ...match,
      found: true,
      waitedMs,
      browserSessionId: session.browserSessionId,
      action: "wait_for",
      target: buildWaitForTarget(args),
      ok: true,
      recoverable: false,
      nextStepHint: "Wait condition matched. Call yunti_observe_page and continue with a fresh uid before acting on newly rendered content.",
    }
    if (condition && result.condition === undefined) result.condition = condition
    return result
  }

  function buildWaitForTimeout(session, args, waitedMs) {
    return {
      found: false,
      waitedMs,
      browserSessionId: session.browserSessionId,
      action: "wait_for",
      target: buildWaitForTarget(args),
      ok: false,
      recoverable: true,
      code: "WAIT_TIMEOUT",
      recoveryHint: {
        reason: "condition-not-met-before-timeout",
        recommendedTools: ["yunti_observe_page", "yunti_get_page_snapshot", "yunti_take_screenshot"],
        nextAction: "observe-or-adjust-condition",
        decision: "observe-before-retry",
        message: "The expected text, selector, or URL state did not appear before the timeout. Observe the page or adjust the wait condition before repeating the same wait.",
      },
      nextStepHint: "Wait timed out. Observe the current page, inspect whether the condition changed, or adjust the wait target before retrying.",
    }
  }
  
  async function handleDialog(tabId, session, args = {}) {
    const action = String(args.action || "accept").trim()
    if (action !== "accept" && action !== "dismiss") throw new Error("action must be 'accept' or 'dismiss'")
    const promptText = action === "accept" ? String(args.promptText || "") : undefined
    const known = cdp?.dialogState?.(tabId) || null

    await ensureCdpAttached(tabId, "1.3")
    try {
      await chromeDebuggerSendCommand(
        { tabId },
        "Page.handleJavaScriptDialog",
        { accept: action === "accept", promptText }
      )
    } catch (error) {
      const message = error?.message || String(error)
      if (/no dialog is showing/i.test(message)) {
        // Nothing to handle is a normal outcome, not a tool failure: the page
        // may have auto-dismissed the dialog (background tabs do this).
        cdp?.clearDialogState?.(tabId)
        return {
          handled: false,
          action,
          reason: "no_dialog_open",
          code: "NO_DIALOG",
          ok: true,
          recoverable: false,
          browserSessionId: session.browserSessionId,
          nextStepHint: "No modal dialog was open on this tab; continue with the page workflow.",
        }
      }
      return {
        handled: false,
        action,
        reason: "dialog_not_handled",
        code: "DIALOG_NOT_HANDLED",
        ok: false,
        recoverable: true,
        browserSessionId: session.browserSessionId,
        failedStage: "Page.handleJavaScriptDialog",
        message,
        recoveryHint: {
          reason: "dialog-handle-failed",
          nextAction: "verify_page_state_then_retry",
          recommendedTools: ["yunti_get_page_snapshot", "yunti_handle_dialog"],
        },
      }
    }
    cdp?.clearDialogState?.(tabId)
    return {
      handled: true,
      action,
      browserSessionId: session.browserSessionId,
      resolvedKnownDialog: Boolean(known),
      dialogType: known?.type || null,
      ok: true,
      recoverable: false,
    }
  }
  
  async function resizePage(tabId, session, args = {}) {
    const width = Number.isFinite(Number(args.width)) ? Math.round(Number(args.width)) : null
    const height = Number.isFinite(Number(args.height)) ? Math.round(Number(args.height)) : null
    const deviceScaleFactor = Number.isFinite(Number(args.deviceScaleFactor)) && Number(args.deviceScaleFactor) > 0
      ? Number(args.deviceScaleFactor) : 1
  
    if (!width && !height) throw new Error("width and/or height is required")
  
    await ensureCdpAttached(tabId, "1.3")
    const params = { deviceScaleFactor, mobile: false }
    if (width) params.width = width
    if (height) params.height = height
    await chromeDebuggerSendCommand({ tabId }, "Emulation.setDeviceMetricsOverride", params)
    return { resized: true, width, height, deviceScaleFactor, browserSessionId: session.browserSessionId }
  }
  
  async function emulateDevice(tabId, session, args = {}) {
    await ensureCdpAttached(tabId, "1.3")
  
    if (args.clear) {
      await chromeDebuggerSendCommand({ tabId }, "Emulation.clearDeviceMetricsOverride", {})
      // Use userAgent: "" to clear UA override — Chrome requires explicit param
      await chromeDebuggerSendCommand({ tabId }, "Emulation.setUserAgentOverride", { userAgent: "" })
      // Use -1 for unlimited throughput (0 = zero bandwidth)
      await chromeDebuggerSendCommand({ tabId }, "Network.emulateNetworkConditions", {
        offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1, connectionType: "none",
      })
      // Also clear CPU throttling
      await chromeDebuggerSendCommand({ tabId }, "Emulation.setCPUThrottlingRate", { rate: 1 })
      return { emulated: false, cleared: true, browserSessionId: session.browserSessionId }
    }
  
    const deviceOverrides = resolveDeviceOverrides(args.deviceName)
  
    // Viewport
    if (args.viewport || deviceOverrides) {
      const vp = args.viewport || deviceOverrides || {}
      const w = Number.isFinite(Number(vp.width)) ? Math.round(Number(vp.width)) : 375
      const h = Number.isFinite(Number(vp.height)) ? Math.round(Number(vp.height)) : 812
      const dsf = Number.isFinite(Number(vp.deviceScaleFactor)) && Number(vp.deviceScaleFactor) > 0
        ? Number(vp.deviceScaleFactor) : 2
      await chromeDebuggerSendCommand({ tabId }, "Emulation.setDeviceMetricsOverride", {
        width: w, height: h, deviceScaleFactor: dsf, mobile: true,
      })
    }
  
    // User agent
    if (args.userAgent || deviceOverrides?.userAgent) {
      await chromeDebuggerSendCommand({ tabId }, "Emulation.setUserAgentOverride", {
        userAgent: args.userAgent || deviceOverrides.userAgent,
      })
    }
  
    // CPU throttle
    if (Number.isFinite(Number(args.cpuThrottleRate)) && Number(args.cpuThrottleRate) > 1) {
      await chromeDebuggerSendCommand({ tabId }, "Emulation.setCPUThrottlingRate", {
        rate: Number(args.cpuThrottleRate),
      })
    }
  
    // Network conditions
    if (args.networkConditions && args.networkConditions !== "none") {
      const conditions = NETWORK_CONDITIONS[args.networkConditions] || NETWORK_CONDITIONS.slow3g
      await chromeDebuggerSendCommand({ tabId }, "Network.emulateNetworkConditions", {
        offline: false, ...conditions,
      })
    }
  
    return { emulated: true, deviceName: args.deviceName || null, browserSessionId: session.browserSessionId }
  }
  
  const DEVICE_PRESETS = {
    "iPhone 12": { width: 390, height: 844, deviceScaleFactor: 3, mobile: true, userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 14_0 like Mac OS X) AppleWebKit/605.1.15" },
    "iPhone SE": { width: 375, height: 667, deviceScaleFactor: 2, mobile: true },
    "Pixel 5": { width: 393, height: 851, deviceScaleFactor: 2.75, mobile: true, userAgent: "Mozilla/5.0 (Linux; Android 11; Pixel 5) AppleWebKit/537.36" },
    "iPad": { width: 810, height: 1080, deviceScaleFactor: 2, mobile: true },
    "iPad Pro": { width: 1024, height: 1366, deviceScaleFactor: 2, mobile: true },
  }
  
  const NETWORK_CONDITIONS = {
    offline: { offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1, connectionType: "none" },
    slow3g: { offline: false, latency: 2000, downloadThroughput: 50000, uploadThroughput: 20000, connectionType: "cellular3g" },
    fast3g: { offline: false, latency: 563, downloadThroughput: 180000, uploadThroughput: 45000, connectionType: "cellular3g" },
    slow4g: { offline: false, latency: 100, downloadThroughput: 1750000, uploadThroughput: 500000, connectionType: "cellular4g" },
  }
  
  function resolveDeviceOverrides(deviceName) {
    if (!deviceName) return null
    const key = String(deviceName).trim()
    return DEVICE_PRESETS[key] || DEVICE_PRESETS[Object.keys(DEVICE_PRESETS).find(k => k.toLowerCase() === key.toLowerCase())] || null
  }
  
  async function newPage(parentSession = null, args = {}) {
    const url = String(args.url || "").trim()
    const active = args.active !== false
    const tab = await chrome.tabs.create({ url: url || undefined, active })
    const browserSessionId = stableChildPageSessionId(tab.id, parentSession)
    const session = {
      browserSessionId,
      kind: "page",
      userId: parentSession?.userId || "",
      displayName: parentSession?.displayName || "",
      tabId: tab.id,
      windowId: tab.windowId,
      url: tab.url || url,
      title: tab.title || "",
      active,
      registeredAt: new Date().toISOString(),
    }
    sessionsByTab.set(tab.id, session)
    await postBridge("/sessions/register", session).catch(() => null)
    const registration = await waitForNewPageRegistration(tab.id, url)
    const readySession = registration?.session || sessionsByTab.get(tab.id) || null
    return {
      created: true,
      ready: Boolean(registration?.ok && readySession),
      browserSessionId: readySession?.browserSessionId || browserSessionId,
      tabId: tab.id,
      windowId: tab.windowId,
      url: readySession?.url || tab.url || url,
      title: readySession?.title || tab.title || "",
      ...(registration?.ok
        ? {}
        : {
            recoveryHint: registration?.error || registration?.reason || "page registration is still pending",
            nextStepHint: "The tab was created, but its page runtime is not ready yet. Verify this tab through yunti_list_browser_targets before acting; do not create another tab blindly.",
          }),
    }
  }

  async function waitForNewPageRegistration(tabId, requestedUrl) {
    if (!/^https?:\/\//iu.test(String(requestedUrl || ""))) {
      return { ok: true, session: sessionsByTab.get(tabId) || null, reason: "non_http_page" }
    }
    const deadline = Date.now() + 10_000
    let tab = null
    let lastInjectAt = 0
    let lastInjection = null
    while (Date.now() < deadline) {
      // A page is usable as soon as its content runtime registers; a slow
      // subresource must not turn new_page into a 10s timeout.
      const registered = sessionsByTab.get(tabId)
      if (registered?.pageHandleId) {
        return { ok: true, session: registered, reason: "content_registered" }
      }
      // Chrome can be slow to auto-inject on a background tab. Inject on demand
      // after a short grace period instead of waiting out the whole deadline.
      if (Date.now() - lastInjectAt > 1200) {
        lastInjectAt = Date.now()
        lastInjection = await ensureTabRegistered(tabId, { reason: "new_page_wait" }).catch(() => null)
        const injected = sessionsByTab.get(tabId)
        if (injected?.pageHandleId) {
          return { ok: true, session: injected, reason: "content_injected" }
        }
      }
      tab = await chrome.tabs.get(tabId).catch(() => null)
      if (tab?.status === "complete") break
      await delayCdp(50)
    }
    if (!tab || tab.status !== "complete") {
      return { ok: false, reason: "tab_load_timeout", error: "The new tab did not finish loading within 10 seconds." }
    }
    // Reuse the injection already attempted above so the page is not probed
    // twice for a single new_page call.
    if (lastInjection) {
      return {
        ...lastInjection,
        ok: true,
        session: sessionsByTab.get(tabId) || lastInjection.session || null,
        reason: lastInjection.reason || "content_injected",
      }
    }
    return ensureTabRegistered(tabId, {
      tab,
      reason: "new_page_ready",
    })
  }

  function stableChildPageSessionId(tabId, parentSession) {
    const parentId = String(parentSession?.browserSessionId || "")
    const suffix =
      parentId.match(/^yunti-browser-(.+)$/)?.[1] ||
      parentId.match(/^yunti-page-\d+-(.+)$/)?.[1] ||
      (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()))
    return `yunti-page-${tabId}-${suffix}`
  }
  
  async function closePage(tabId, session, args = {}) {
    if (args.tabId !== undefined || args.targetId !== undefined) {
      throw new Error("yunti_close_page only closes the registered page identified by browserSessionId. To close by tabId or targetId, call yunti_cdp_send_command with method Target.closeTarget and top-level tabId or targetId.")
    }
    const connectedTabs = [...sessionsByTab.keys()]
    if (connectedTabs.length <= 1) {
      throw new Error("Cannot close the last connected tab")
    }
    await detachCdpTab(tabId, session, "page_closed").catch(() => {})
    await chrome.tabs.remove(tabId)
    return { closed: true, browserSessionId: session.browserSessionId, tabId }
  }
  
  async function performDrag(tabId, session, args = {}) {
    const fromX = Number(args.fromX)
    const fromY = Number(args.fromY)
    const toX = Number(args.toX)
    const toY = Number(args.toY)
    if (!Number.isFinite(fromX) || !Number.isFinite(fromY) || !Number.isFinite(toX) || !Number.isFinite(toY)) {
      throw new Error("fromX, fromY, toX, toY are required and must be numbers")
    }
    const steps = Number.isFinite(Number(args.steps)) ? Math.max(1, Math.min(50, Math.round(Number(args.steps)))) : 10
  
    await ensureCdpAttached(tabId, "1.3")
    const button = "left"
  
    // Mouse press at start
    await chromeDebuggerSendCommand({ tabId }, "Input.dispatchMouseEvent", {
      type: "mousePressed", x: fromX, y: fromY, button, clickCount: 1,
    })
  
    // Move through intermediate points
    for (let i = 1; i <= steps; i++) {
      const t = i / (steps + 1)
      const x = fromX + (toX - fromX) * t
      const y = fromY + (toY - fromY) * t
      await chromeDebuggerSendCommand({ tabId }, "Input.dispatchMouseEvent", {
        type: "mouseMoved", x, y, button, buttons: 1,
      })
      await delayCdp(16) // ~60fps
    }
  
    // Mouse release at end
    await chromeDebuggerSendCommand({ tabId }, "Input.dispatchMouseEvent", {
      type: "mouseReleased", x: toX, y: toY, button, clickCount: 1,
    })
  
    const from = { x: Math.round(fromX), y: Math.round(fromY) }
    const to = { x: Math.round(toX), y: Math.round(toY) }
    return {
      dragged: true,
      from,
      to,
      steps,
      browserSessionId: session.browserSessionId,
      action: "drag",
      target: { method: "coordinate", from, to },
      ok: true,
      recoverable: false,
      nextStepHint: "Drag dispatched. Observe again or read page state to verify the intended movement or drop result.",
    }
  }
  
  async function uploadFile(tabId, session, args = {}) {
    const filePaths = Array.isArray(args.filePaths) ? args.filePaths.filter(p => typeof p === "string") : []
    if (!filePaths.length) throw new Error("filePaths array is required")
  
    const uid = String(args.uid || "").trim()
    const selector = String(args.selector || "").trim()
  
    await ensureCdpAttached(tabId, "1.3")
  
    let backendNodeId = null
    if (uid) {
      const observed = pageUidStore.get(session.browserSessionId)?.uidMap?.[uid]
      if (!observed) throw new Error("uid not found in the latest page uid map; observe before uploading")
      if (observed.source === "snapshot" && observed.backendNodeId) {
        backendNodeId = observed.backendNodeId
      } else {
        const point = await liveDomUidPoint(tabId, session, uid)
        if (point.tag !== "input" || point.type !== "file") throw new Error("Observed uid is not a file input")
        const nodeResult = await chromeDebuggerSendCommand({ tabId }, "DOM.getNodeForLocation", { x: Math.round(point.x), y: Math.round(point.y) })
        backendNodeId = nodeResult?.backendNodeId
      }
    } else if (selector) {
      const docResult = await chromeDebuggerSendCommand({ tabId }, "DOM.getDocument", {})
      const rootNodeId = docResult?.root?.nodeId
      if (rootNodeId) {
        const queryResult = await chromeDebuggerSendCommand({ tabId }, "DOM.querySelector", { nodeId: rootNodeId, selector })
        if (queryResult?.nodeId) {
          const nodeResult = await chromeDebuggerSendCommand({ tabId }, "DOM.describeNode", { nodeId: queryResult.nodeId })
          backendNodeId = nodeResult?.node?.backendNodeId
        }
      }
    }
  
    if (!backendNodeId) throw new Error("Cannot resolve file input element. Provide a valid uid from yunti_take_snapshot or a CSS selector.")
  
    await chromeDebuggerSendCommand({ tabId }, "DOM.setFileInputFiles", {
      files: filePaths,
      backendNodeId,
    })
  
    return {
      uploaded: true,
      fileCount: filePaths.length,
      filePaths,
      browserSessionId: session.browserSessionId,
      action: "upload_file",
      target: uid ? { uid, method: "uid" } : { selector, method: "selector" },
      ok: true,
      recoverable: false,
      nextStepHint: "File upload dispatched. Observe again, read page state, or verify the selected file input before submitting any form.",
    }
  }
  
  async function typeTextByUid(tabId, session, args = {}) {
    const uid = String(args.uid || "").trim()
    if (!uid) {
      // Fall back to content script for selector/coordinate-based typing
      const selector = String(args.selector || "").trim()
      const hasX = Number.isFinite(Number(args.x))
      const hasY = Number.isFinite(Number(args.y))
      const result = await chrome.tabs.sendMessage(tabId, {
        type: "yunti_execute_tool",
        tool: "yunti_type_text",
        arguments: args,
      })

      if (!result || typeof result !== "object" || result.typed !== true) {
        return result
      }

      const target =
        selector
          ? { selector, method: "selector" }
          : hasX && hasY
            ? { method: "coordinate", x: Math.round(Number(args.x)), y: Math.round(Number(args.y)) }
            : { method: "focused" }

      return {
        ...result,
        browserSessionId: session.browserSessionId,
        action: "type_text",
        target,
        ok: true,
        recoverable: false,
        nextStepHint: "Type text dispatched. Observe again, read page state, or evaluate the active field value to verify the intended change.",
      }
    }
  
    const text = String(args.text || "")
    if (!text) throw new Error("text is required")
  
    let point
    try {
      point = await resolveUidCenter(tabId, session, uid)
    } catch (error) {
      return buildUidPointFailureResult(session, uid, "type", error?.message || String(error))
    }
    const result = await chrome.tabs.sendMessage(tabId, {
      type: "yunti_execute_tool",
      tool: "yunti_type_text",
      arguments: uidTargetArguments(session, args, point),
    })
    if (!result || typeof result !== "object" || result.typed !== true) return result
  
    return {
      ...result,
      typed: true,
      uid,
      text,
      method: result.method || "dom",
      browserSessionId: session.browserSessionId,
      action: "type_text",
      target: { uid, method: result.method || "dom" },
      ok: true,
      recoverable: false,
      nextStepHint: "Type text dispatched without attaching Chrome debugger. Observe again, read page state, or evaluate the field value to verify the intended change.",
    }
  }
  
  async function pressKeyByUid(tabId, session, args = {}) {
    const uid = String(args.uid || "").trim()
    if (!uid) {
      const selector = String(args.selector || "").trim()
      const hasX = Number.isFinite(Number(args.x))
      const hasY = Number.isFinite(Number(args.y))
      const result = await chrome.tabs.sendMessage(tabId, {
        type: "yunti_execute_tool",
        tool: "yunti_press_key",
        arguments: args,
      })

      if (!result || typeof result !== "object" || result.pressed !== true) {
        return result
      }

      const target =
        selector
          ? { selector, method: "selector" }
          : hasX && hasY
            ? { method: "coordinate", x: Math.round(Number(args.x)), y: Math.round(Number(args.y)) }
            : { method: "focused" }

      return {
        ...result,
        browserSessionId: session.browserSessionId,
        action: "press_key",
        target,
        ok: true,
        recoverable: false,
        nextStepHint: "Key press dispatched. Observe again, read page state, or evaluate the active field value to verify the intended effect.",
      }
    }
  
    const key = String(args.key || "").trim()
    if (!key) throw new Error("key is required")
  
    let point
    try {
      point = await resolveUidCenter(tabId, session, uid)
    } catch (error) {
      return buildUidPointFailureResult(session, uid, "press", error?.message || String(error))
    }
    const result = await chrome.tabs.sendMessage(tabId, {
      type: "yunti_execute_tool",
      tool: "yunti_press_key",
      arguments: uidTargetArguments(session, args, point),
    })
    if (!result || typeof result !== "object" || result.pressed !== true) return result
  
    return {
      ...result,
      pressed: true,
      uid,
      key,
      browserSessionId: session.browserSessionId,
      action: "press_key",
      target: { uid, method: "dom" },
      ok: true,
      recoverable: false,
      nextStepHint: "Key press dispatched without attaching Chrome debugger. Observe again, read page state, or evaluate the field value to verify the intended effect.",
    }
  }
  
  const KEY_MAP = {
    Enter: { key: "Enter", code: "Enter", keyCode: 13 },
    Escape: { key: "Escape", code: "Escape", keyCode: 27 },
    Tab: { key: "Tab", code: "Tab", keyCode: 9 },
    Backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
    Delete: { key: "Delete", code: "Delete", keyCode: 46 },
    ArrowUp: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
    ArrowDown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
    ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
    ArrowRight: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
    Home: { key: "Home", code: "Home", keyCode: 36 },
    End: { key: "End", code: "End", keyCode: 35 },
    PageUp: { key: "PageUp", code: "PageUp", keyCode: 33 },
    PageDown: { key: "PageDown", code: "PageDown", keyCode: 34 },
    Space: { key: " ", code: "Space", keyCode: 32 },
    F1: { key: "F1", code: "F1", keyCode: 112 },
    F2: { key: "F2", code: "F2", keyCode: 113 },
    F3: { key: "F3", code: "F3", keyCode: 114 },
    F4: { key: "F4", code: "F4", keyCode: 115 },
    F5: { key: "F5", code: "F5", keyCode: 116 },
    F6: { key: "F6", code: "F6", keyCode: 117 },
    F7: { key: "F7", code: "F7", keyCode: 118 },
    F8: { key: "F8", code: "F8", keyCode: 119 },
    F9: { key: "F9", code: "F9", keyCode: 120 },
    F10: { key: "F10", code: "F10", keyCode: 121 },
    F11: { key: "F11", code: "F11", keyCode: 122 },
    F12: { key: "F12", code: "F12", keyCode: 123 },
    Control: { key: "Control", code: "ControlLeft", keyCode: 17 },
    Shift: { key: "Shift", code: "ShiftLeft", keyCode: 16 },
    Alt: { key: "Alt", code: "AltLeft", keyCode: 18 },
    Meta: { key: "Meta", code: "MetaLeft", keyCode: 91 },
  }
  
  function normalizeKey(key) {
    const upper = key.slice(0, 1).toUpperCase() + key.slice(1).toLowerCase()
    if (KEY_MAP[upper]) return KEY_MAP[upper]
    if (KEY_MAP[key]) return KEY_MAP[key]
    // Fallback for single characters
    if (key.length === 1) {
      const code = key.toUpperCase().charCodeAt(0)
      return { key, code: `Key${key.toUpperCase()}`, keyCode: code }
    }
    return { key, code: key, keyCode: 0 }
  }

  return { executeToolRequest }
}

// Injected into the page by yunti_extract. It must stay self-contained: the
// function is serialized and run in the page's main world, so it cannot close
// over extension state. It only reads DOM facts; normalization happens in the
// service worker.
function collectPageExtracts(options = {}) {
  const { selector = "", maxTables = 20, maxRows = 500, kind = "tables" } = options || {}
  const source = { url: location.href, title: document.title, frameId: 0 }
  try {
    const tables = []
    const lists = []
    let truncated = false
    if (kind !== "lists") {
      const nodes = selector ? [...document.querySelectorAll(selector)] : [...document.querySelectorAll("table")]
      for (const node of nodes) {
        if (node.tagName !== "TABLE") continue
        if (tables.length >= maxTables) {
          truncated = true
          break
        }
        const headerRowNodes = [...node.querySelectorAll("thead tr")]
        const allRowNodes = [...node.querySelectorAll("tr")]
        const bodyRowNodes = allRowNodes.filter((row) => !headerRowNodes.includes(row))
        let mergedCells = 0
        const toCells = (row) =>
          [...row.querySelectorAll("th,td")].map((cell) => {
            const rowSpan = Number(cell.getAttribute("rowspan")) || 1
            const colSpan = Number(cell.getAttribute("colspan")) || 1
            if (rowSpan > 1 || colSpan > 1) mergedCells += 1
            return { text: cell.innerText || cell.textContent || "", rowSpan, colSpan }
          })
        const headerRows = headerRowNodes.slice(0, 3).map(toCells)
        const rows = bodyRowNodes.slice(0, maxRows).map(toCells)
        if (bodyRowNodes.length > maxRows) truncated = true
        tables.push({
          title: node.caption?.innerText || node.getAttribute("aria-label") || "",
          headerRows,
          rows,
          mergedCells,
          source,
        })
      }
    }
    if (kind !== "tables") {
      const nodes = selector ? [...document.querySelectorAll(selector)] : [...document.querySelectorAll("ul,ol")]
      for (const node of nodes) {
        if (node.tagName !== "UL" && node.tagName !== "OL") continue
        if (lists.length >= maxTables) {
          truncated = true
          break
        }
        const items = [...node.querySelectorAll(":scope > li")]
          .slice(0, maxRows)
          .map((item) => item.innerText || item.textContent || "")
        lists.push({
          title: node.getAttribute("aria-label") || node.previousElementSibling?.innerText || "",
          items,
          source,
        })
      }
    }
    return { ok: true, tables, lists, truncated, source }
  } catch (error) {
    return { ok: false, error: error?.message || String(error) }
  }
}
