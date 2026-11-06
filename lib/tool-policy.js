// Single source of truth for tool safety and session-scoped routing.
// Both the MCP bridge (version gate, retry policy) and the extension need the
// same answer to "may this tool change browser or stored state?", and keeping
// one list avoids the two layers drifting apart.

// Tools that cannot change page, browser or stored state. Everything else —
// including yunti_evaluate_script and yunti_cdp_send_command, whose effect is
// whatever the caller writes — is reported as not read-only so a client cannot
// mistake "no arguments needed" for "no side effects".
export const READ_ONLY_TOOLS = new Set([
  "yunti_get_tool_usage_hints",
  "yunti_get_page_snapshot",
  "yunti_observe_page",
  "yunti_find_elements",
  "yunti_get_selected_context",
  "yunti_list_browser_targets",
  "yunti_list_pages",
  "yunti_get_browser_target",
  "yunti_get_network_log",
  "yunti_list_network_requests",
  "yunti_get_network_request",
  "yunti_list_console_messages",
  "yunti_enable_console_capture",
  "yunti_get_console_message",
  "yunti_get_cdp_events",
  "yunti_get_learning_memory",
  "yunti_take_screenshot",
  "yunti_take_snapshot",
  "yunti_wait_for",
  "yunti_read_result_chunk",
  "yunti_list_downloads",
  "yunti_long_screenshot",
  "yunti_extract",
  "yunti_save_observation",
  // Session inspection is read-only; start/stop/borrow mutate state.
  "yunti_session_list",
  "yunti_session_status",
  "yunti_trace_status",
  "yunti_trace_list",
  "yunti_trace_digest",
  "yunti_trace_step",
])

// Browser-level tools answered by the extension controller without a page.
// Must stay in step with the extension's BROWSER_CONTROLLER_TOOLS set.
export const BROWSER_CONTROLLER_TOOLS = new Set([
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

// Tools whose target tab must belong to the caller's session when a sessionId
// is supplied. Browser-level and session-management tools are excluded.
export const SESSION_SCOPED_TOOLS = new Set([
  "yunti_get_page_snapshot",
  "yunti_observe_page",
  "yunti_find_elements",
  "yunti_get_selected_context",
  "yunti_take_snapshot",
  "yunti_take_screenshot",
  "yunti_long_screenshot",
  "yunti_extract",
  "yunti_save_observation",
  "yunti_step",
  "yunti_focus",
  "yunti_blur",
  "yunti_wheel",
  "yunti_range_select",
  "yunti_record_video",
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
  "yunti_wait_for",
  "yunti_cdp_detach",
  "yunti_performance_start_trace",
  "yunti_performance_stop_trace",
  "yunti_emulate",
  "yunti_resize_page",
  "yunti_handle_dialog",
])

export function isReadOnlyTool(tool) {
  return READ_ONLY_TOOLS.has(String(tool || ""))
}

export function isBrowserControllerTool(tool) {
  return BROWSER_CONTROLLER_TOOLS.has(String(tool || ""))
}

export function isSessionScopedTool(tool) {
  return SESSION_SCOPED_TOOLS.has(String(tool || ""))
}
