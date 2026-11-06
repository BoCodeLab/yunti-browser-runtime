// Pure formatting helpers for a human-demonstration trace. The extension
// recorder owns the browser wiring; these functions turn collected actions and
// requests into the on-disk bundle, so they can be tested without Chrome.

export function createTraceId(date = new Date(), random = Math.random) {
  const stamp = date.toISOString().replace(/[-:]/g, "").replace(/\..+$/, "").replace("T", "-")
  const suffix = Math.floor(random() * 0xffffff).toString(16).padStart(6, "0")
  return `trace-${stamp}-${suffix}`
}

export function buildHar({ traceId, startedAt, requests = [] } = {}) {
  return {
    log: {
      version: "1.2",
      creator: { name: "Yunti Browser Runtime", version: "1.1.0" },
      pages: [
        {
          startedDateTime: startedAt || new Date().toISOString(),
          id: traceId || "trace",
          title: "Yunti human demonstration",
          pageTimings: {},
        },
      ],
      entries: requests.map((request) => harEntry(request)),
    },
  }
}

function harEntry(request) {
  const requestHeaders = headerArray(request.requestHeaders)
  const responseHeaders = headerArray(request.responseHeaders)
  const queryString = queryPairs(request.url)
  const entry = {
    startedDateTime: request.startedAt || new Date().toISOString(),
    time: Math.max(0, Number(request.durationMs) || 0),
    request: {
      method: request.method || "GET",
      url: request.url || "",
      httpVersion: "HTTP/1.1",
      headers: requestHeaders,
      queryString,
      cookies: cookiePairs(requestHeaders),
      headersSize: -1,
      bodySize: byteLength(request.requestBody),
      ...(request.requestBody !== undefined && request.requestBody !== null
        ? { postData: { mimeType: request.requestMimeType || "application/json", text: request.requestBody } }
        : {}),
    },
    response: {
      status: Number(request.status) || 0,
      statusText: request.statusText || "",
      httpVersion: "HTTP/1.1",
      headers: responseHeaders,
      cookies: cookiePairs(responseHeaders),
      content: {
        size: byteLength(request.responseBody),
        mimeType: request.responseMimeType || "application/octet-stream",
        ...(request.responseBody !== undefined && request.responseBody !== null
          ? { text: request.responseBody }
          : {}),
        ...(request.responseBodyBase64 ? { encoding: "base64" } : {}),
      },
      redirectURL: request.redirectURL || "",
      headersSize: -1,
      bodySize: byteLength(request.responseBody),
    },
    cache: {},
    timings: { send: 0, wait: Math.max(0, Number(request.durationMs) || 0), receive: 0 },
    _stepId: request.stepId || null,
    _tabId: request.tabId ?? null,
    _frameId: request.frameId ?? null,
    _resourceType: request.resourceType || "",
    _initiator: request.initiator || null,
  }
  return entry
}

export function queryPairs(url) {
  const pairs = []
  try {
    const parsed = new URL(String(url || ""))
    for (const [name, value] of parsed.searchParams.entries()) pairs.push({ name, value })
  } catch {}
  return pairs
}

export function headerArray(headers) {
  if (!headers) return []
  if (Array.isArray(headers)) return headers.map((header) => ({ name: String(header.name || ""), value: String(header.value ?? "") }))
  if (typeof headers === "object") {
    return Object.entries(headers).map(([name, value]) => ({ name, value: String(value ?? "") }))
  }
  return []
}

function cookiePairs(headers) {
  return headers
    .filter((header) => header.name.toLowerCase() === "cookie")
    .flatMap((header) =>
      String(header.value)
        .split(";")
        .map((part) => part.trim())
        .filter(Boolean)
        .map((part) => {
          const index = part.indexOf("=")
          return index < 0
            ? { name: part, value: "" }
            : { name: part.slice(0, index), value: part.slice(index + 1) }
        })
    )
}

function byteLength(value) {
  if (value === undefined || value === null) return 0
  const text = typeof value === "string" ? value : JSON.stringify(value)
  try {
    return new TextEncoder().encode(text).length
  } catch {
    return text.length
  }
}

export function buildTraceManifest({
  traceId,
  startedAt,
  endedAt,
  options = {},
  tabs = [],
  actions = [],
  requests = [],
  truncated = {},
} = {}) {
  return {
    traceId,
    runtimeVersion: "1.1.0",
    startedAt,
    endedAt,
    options: {
      scope: options.scope || "all",
      screenshots: Boolean(options.screenshots),
      includeBodies: Boolean(options.includeBodies),
      includeHeaders: options.includeHeaders !== false,
      redaction: "off",
    },
    tabs,
    counts: { actions: actions.length, requests: requests.length },
    truncated,
  }
}

export function buildTraceReport({ traceId, startedAt, endedAt, actions = [], requests = [] } = {}) {
  const byStep = new Map()
  for (const request of requests) {
    if (!request.stepId) continue
    const list = byStep.get(request.stepId) || []
    list.push(request)
    byStep.set(request.stepId, list)
  }
  const lines = [
    `# Yunti trace ${traceId}`,
    "",
    `- started: ${startedAt || ""}`,
    `- ended: ${endedAt || ""}`,
    `- actions: ${actions.length}`,
    `- requests: ${requests.length}`,
    "",
    "| # | time | action | target | url | requests |",
    "| --- | --- | --- | --- | --- | --- |",
  ]
  actions.forEach((action, index) => {
    const target = action.target || {}
    const related = byStep.get(action.stepId)?.length || 0
    lines.push(
      `| ${index + 1} | ${action.ts || ""} | ${action.action || ""} | ${escapeCell(
        target.selector || target.text || target.tag || ""
      )} | ${escapeCell(shorten(action.url || "", 80))} | ${related} |`
    )
  })
  return lines.join("\n") + "\n"
}

function escapeCell(value) {
  return String(value || "").replace(/\|/g, "\\|").replace(/\n/g, " ")
}

function shorten(value, length) {
  const text = String(value || "")
  return text.length > length ? `${text.slice(0, length)}…` : text
}

export function domDocument(action) {
  const target = action.target || {}
  const ancestors = Array.isArray(action.ancestors) ? action.ancestors : []
  const parts = [
    "<!doctype html>",
    `<meta charset="utf-8">`,
    `<title>step ${action.stepId || ""} ${target.selector || target.tag || ""}</title>`,
    `<!-- url: ${escapeComment(action.url || "")} -->`,
  ]
  ancestors.forEach((ancestor, index) => {
    parts.push(`<!-- ancestor ${index + 1}: ${escapeComment(ancestor.selector || ancestor.tag || "")} -->`)
    parts.push(ancestor.html || "")
  })
  parts.push("<!-- target -->")
  parts.push(target.outerHTML || "")
  return parts.join("\n")
}

function escapeComment(value) {
  return String(value || "").replace(/--/g, "- -")
}
