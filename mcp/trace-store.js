// Local trace artifact store. The extension streams a recording into
// ~/.yunti_agent/artifacts/traces/<traceId>/ and finalizes it with a manifest.
// Paths are validated here because the trace name ultimately comes from a tool
// argument and must never escape the artifact root.

import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs"
import { dirname, join, resolve, sep } from "node:path"
import { yuntiHome } from "../lib/runtime-paths.js"

const TRACE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/
const ARTIFACT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/

export function tracesRoot() {
  return join(yuntiHome(), "artifacts", "traces")
}

function safeTraceId(traceId) {
  const value = String(traceId || "").trim()
  if (!TRACE_ID_RE.test(value)) throw new Error("YUNTI_TRACE_ID_INVALID: traceId must be 1-80 chars of letters, digits, dot, dash or underscore")
  return value
}

function safeArtifactName(name) {
  const value = String(name || "").trim().replace(/\\/g, "/")
  if (!value || value.startsWith("/") || value.split("/").some((part) => part === ".." || part === "")) {
    throw new Error("YUNTI_TRACE_ARTIFACT_INVALID: artifact name must be a relative path without traversal")
  }
  if (!ARTIFACT_NAME_RE.test(value)) throw new Error("YUNTI_TRACE_ARTIFACT_INVALID: artifact name contains unsupported characters")
  return value
}

export function traceDirectory(traceId) {
  const id = safeTraceId(traceId)
  const root = resolve(tracesRoot())
  const directory = resolve(root, id)
  if (directory !== root && !directory.startsWith(root + sep)) {
    throw new Error("YUNTI_TRACE_ARTIFACT_INVALID: trace path escapes the artifact root")
  }
  return directory
}

export function writeTraceArtifact({ traceId, name, dataBase64, append = false }) {
  const directory = traceDirectory(traceId)
  const relative = safeArtifactName(name)
  const target = resolve(directory, relative)
  if (!target.startsWith(directory + sep)) {
    throw new Error("YUNTI_TRACE_ARTIFACT_INVALID: artifact path escapes the trace directory")
  }
  const data = Buffer.from(String(dataBase64 || ""), "base64")
  mkdirSync(dirname(target), { recursive: true })
  if (append && existsSync(target)) appendFileSync(target, data)
  else writeFileSync(target, data)
  return { ok: true, traceId, name: relative, bytes: data.length, path: target }
}

export function finalizeTrace({ traceId, manifest = {}, report = "" } = {}) {
  const directory = traceDirectory(traceId)
  mkdirSync(directory, { recursive: true })
  const nextManifest = {
    ...manifest,
    traceId,
    finalizedAt: new Date().toISOString(),
  }
  writeFileSync(join(directory, "manifest.json"), `${JSON.stringify(nextManifest, null, 2)}\n`, "utf8")
  if (report) writeFileSync(join(directory, "report.md"), report, "utf8")
  let files = 0
  let bytes = 0
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name)
      if (entry.isDirectory()) walk(path)
      else {
        files += 1
        bytes += statSync(path).size
      }
    }
  }
  walk(directory)
  return { ok: true, traceId, path: directory, files, bytes }
}

export function listTraces() {
  const root = tracesRoot()
  let entries = []
  try {
    entries = readdirSync(root, { withFileTypes: true })
  } catch {
    return []
  }
  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => {
      try {
        const manifest = JSON.parse(readFileSync(join(root, entry.name, "manifest.json"), "utf8"))
        return { ...manifest, path: join(root, entry.name) }
      } catch {
        return { traceId: entry.name, path: join(root, entry.name), incomplete: true }
      }
    })
    .sort((left, right) => String(right.finalizedAt || "").localeCompare(String(left.finalizedAt || "")))
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let index = 0; index < 256; index += 1) {
    let value = index
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
    }
    table[index] = value >>> 0
  }
  return table
})()

function crc32(bytes) {
  let crc = 0xffffffff
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

function collectFiles(directory, base = "") {
  const files = []
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const relative = base ? `${base}/${entry.name}` : entry.name
    if (entry.isDirectory()) files.push(...collectFiles(join(directory, entry.name), relative))
    else files.push({ name: relative, bytes: readFileSync(join(directory, entry.name)) })
  }
  return files
}

function buildZip(files) {
  const chunks = []
  const central = []
  let offset = 0
  for (const file of files) {
    const name = Buffer.from(file.name, "utf8")
    const crc = crc32(file.bytes)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(file.bytes.length, 18)
    local.writeUInt32LE(file.bytes.length, 22)
    local.writeUInt16LE(name.length, 26)
    chunks.push(local, name, file.bytes)
    const entry = Buffer.alloc(46)
    entry.writeUInt32LE(0x02014b50, 0)
    entry.writeUInt16LE(20, 4)
    entry.writeUInt16LE(20, 6)
    entry.writeUInt16LE(0x0800, 8)
    entry.writeUInt32LE(crc, 16)
    entry.writeUInt32LE(file.bytes.length, 20)
    entry.writeUInt32LE(file.bytes.length, 24)
    entry.writeUInt16LE(name.length, 28)
    entry.writeUInt32LE(offset, 42)
    central.push(Buffer.concat([entry, name]))
    offset += local.length + name.length + file.bytes.length
  }
  const centralBytes = Buffer.concat(central)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(files.length, 8)
  end.writeUInt16LE(files.length, 10)
  end.writeUInt32LE(centralBytes.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...chunks, centralBytes, end])
}

export function exportTrace(traceId) {
  const directory = traceDirectory(traceId)
  const files = collectFiles(directory)
  const zip = buildZip(files)
  const target = join(tracesRoot(), `${traceId}.zip`)
  writeFileSync(target, zip)
  return { ok: true, traceId, path: target, files: files.length, bytes: zip.length }
}


export function latestTrace() {
  return listTraces().find((trace) => !trace.incomplete) || null
}

function readJsonFile(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, "utf8"))
  } catch {
    return fallback
  }
}

function readActions(directory) {
  try {
    return readFileSync(join(directory, "actions.ndjson"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line))
  } catch {
    return []
  }
}

function clip(value, limit) {
  if (value === undefined || value === null) return undefined
  const text = String(value)
  return text.length > limit ? text.slice(0, limit) + "...[truncated]" : text
}

const TELEMETRY_URL_RE =
  /(analytics|pageviewtracker|heartbeat|synchrony|webResources|helptips|shortcuts|jira-metadata|likes|inlinecomments|watch-button|notification\/count|pageview|publish\/bulk)/i

function classifyRequest(entry) {
  const url = String(entry?.request?.url || "")
  const resourceType = String(entry?._resourceType || "")
  if (resourceType === "Document") return "navigation"
  if (TELEMETRY_URL_RE.test(url)) return "telemetry"
  if (resourceType === "XHR" || resourceType === "Fetch") return "api"
  if (resourceType === "WebSocket" || resourceType === "EventSource") return "stream"
  return "other"
}

function digestRequest(entry, includeBodies, maxBodyChars) {
  const request = entry?.request || {}
  const response = entry?.response || {}
  return {
    kind: classifyRequest(entry),
    method: request.method || "",
    url: request.url || "",
    status: response.status ?? 0,
    resourceType: entry?._resourceType || "",
    startedAt: entry?.startedDateTime || "",
    durationMs: entry?.time ?? 0,
    requestHeaders: includeBodies ? request.headers || [] : undefined,
    requestBody: includeBodies ? clip(request.postData?.text, maxBodyChars) : undefined,
    responseMimeType: response.content?.mimeType || "",
    responseHeaders: includeBodies ? response.headers || [] : undefined,
    responseBody: includeBodies ? clip(response.content?.text, maxBodyChars) : undefined,
  }
}

function actionIntent(action) {
  const target = action.target || {}
  const label = String(target.text || target.selector || target.tag || "").replace(/\s+/g, " ").trim().slice(0, 80)
  const context = String(target.contextText || "").replace(/\s+/g, " ").trim()
  if (action.action === "click") {
    if (!label) return "点击页面元素"
    // Dashboard tiles often expose only a number ("8"). Keep the surrounding
    // card text so a learner knows which metric was selected.
    if (context && !context.includes(label) && label.length <= 8) {
      return `点击「${label}」（${context.slice(0, 50)}）`
    }
    return `点击「${label}」`
  }
  if (action.action === "fill") {
    const value = action.value?.value ?? action.value?.selectedText ?? ""
    return `在「${label}」输入「${String(value).slice(0, 80)}」`
  }
  if (action.action === "select") {
    const value = action.value?.selectedText || action.value?.value || ""
    return `在「${label}」选择「${String(value).slice(0, 80)}」`
  }
  if (action.action === "key") return `按下 ${action.key || "按键"}`
  if (action.action === "scroll") {
    if (action.repeat > 1) return "滚动浏览页面"
    const top = Number(action.scroll?.top)
    const at = Number.isFinite(top) ? `到 y=${Math.round(top)}` : ""
    const tag = String(target.tag || "").toLowerCase()
    if (tag === "html" || tag === "body" || !tag) return `滚动页面${at}`
    const shortLabel = label && label.length <= 24 ? `「${label}」` : "区域"
    return `滚动${shortLabel}${at}`
  }
  if (action.action === "navigate") {
    const title = String(action.title || "")
    const base = /^https?:/i.test(title) || !title ? action.url : title
    let detail = ""
    try {
      const parsed = new URL(action.url)
      detail = parsed.hash || `${parsed.pathname}${parsed.search}`
      if (detail === "/") detail = ""
    } catch {}
    const suffix = detail && detail.length <= 80 ? `（${detail}）` : ""
    return `页面跳转到「${base}」${suffix}`
  }
  if (action.action === "submit") return `提交表单「${label}」`
  if (action.action === "open") return `打开标签「${action.title || action.url}」`
  return `${action.action || "操作"}「${label}」`
}

function actionOutcome(action, requests) {
  const document = requests.find((request) => request.kind === "navigation")
  if (document) return `导航到 ${document.url}`
  const api = requests.filter((request) => request.kind === "api")
  if (api.length) {
    const first = api[0]
    const unique = new Set(api.map((request) => `${request.method} ${request.url.split("?")[0]}`))
    const repeats = action.action === "click" && action.repeat > 1 ? `（${action.repeat} 次刷新）` : ""
    return `触发 ${unique.size} 个接口${repeats}，如 ${first.method} ${first.url.split("?")[0]}`
  }
  return ""
}

// Resource types worth showing an agent that learns the operation. Static
// assets remain in network.har but would drown the actual API calls in a digest.
const LEARNING_RESOURCE_TYPES = new Set(["XHR", "Fetch", "Document", "WebSocket", "EventSource"])

function isLearningRequest(entry, includeAssets) {
  const url = String(entry?.request?.url || "")
  if (/^(data|blob|chrome-extension|chrome|devtools):/i.test(url)) return false
  if (includeAssets) return true
  const resourceType = String(entry?._resourceType || "")
  if (LEARNING_RESOURCE_TYPES.has(resourceType)) return true
  return String(entry?.request?.method || "GET") !== "GET"
}

// Compact, LLM-friendly view of a trace: ordered steps with target identity and
// the requests that step caused. Bodies/headers are opt-in and truncated; the
// full evidence stays in the artifact directory.
export function buildTraceDigest(traceId, options = {}) {
  const maxSteps = Math.max(1, Math.min(2000, Number(options.maxSteps) || 200))
  const includeBodies = options.includeBodies === true
  const includeContext = options.includeContext === true
  const includeAssets = options.includeAssets === true
  const includeTelemetry = options.includeTelemetry === true
  const maxBodyChars = Math.max(200, Math.min(20_000, Number(options.maxBodyChars) || 1500))
  const id = String(traceId || "").trim() || latestTrace()?.traceId
  if (!id) throw new Error("YUNTI_TRACE_NOT_FOUND: no finalized trace exists. Record one first or pass traceId.")
  const directory = traceDirectory(id)
  const manifest = readJsonFile(join(directory, "manifest.json"), {})
  const startedAtMs = Date.parse(manifest.startedAt || "")
  const rawActions = readActions(directory)
  // Older traces wrote one "open" per tab that already existed at start; keep
  // them as context, not as steps the user performed. Consecutive duplicate
  // scrolls (nested containers) are collapsed here as well.
  const allActions = []
  // Navigate events can be appended asynchronously by the recorder, so sort by
  // time before collapsing; otherwise narrative order disagrees with the clock.
  const orderedRaw = [...rawActions].sort((left, right) => Date.parse(left.ts) - Date.parse(right.ts))
  for (const action of orderedRaw) {
    const isInitialOpen =
      action.action === "open" &&
      Number.isFinite(startedAtMs) &&
      Math.abs(Date.parse(action.ts) - startedAtMs) < 1000
    if (!includeContext && (action.action === "context" || action.context === true || isInitialOpen)) continue
    const previous = allActions.at(-1)
    // Two rapid messages used to allocate the same step id; drop the duplicate.
    if (previous && previous.stepId === action.stepId) {
      previous.requestIds = [...(previous.requestIds || []), ...(action.requestIds || [])]
      continue
    }
    // Consecutive scrolls on the same page are one "browse" intent. Keeping
    // every wheel tick makes a trace unreadable for the model.
    if (
      !includeContext &&
      action.action === "scroll" &&
      previous?.action === "scroll" &&
      previous.tabId === action.tabId &&
      previous.url === action.url &&
      Math.abs(Date.parse(action.ts) - Date.parse(previous.ts)) < 15_000
    ) {
      previous.repeat = (previous.repeat || 1) + 1
      previous.mergedStepIds = [...(previous.mergedStepIds || [previous.stepId]), action.stepId]
      previous.requestIds = [...(previous.requestIds || []), ...(action.requestIds || [])]
      previous.scroll = action.scroll || previous.scroll
      continue
    }
    // The same control clicked again within a few seconds (usually a retry or
    // a dashboard refresh) is one intent for a learner, not two steps.
    if (
      !includeContext &&
      action.action === "click" &&
      previous?.action === "click" &&
      previous.tabId === action.tabId &&
      previous.url === action.url &&
      previous.target?.selector === action.target?.selector &&
      Math.abs(Date.parse(action.ts) - Date.parse(previous.ts)) < 5000
    ) {
      previous.repeat = (previous.repeat || 1) + 1
      previous.mergedStepIds = [...(previous.mergedStepIds || [previous.stepId]), action.stepId]
      previous.requestIds = [...(previous.requestIds || []), ...(action.requestIds || [])]
      continue
    }
    allActions.push(action)
  }
  const actions = allActions.slice(0, maxSteps)
  const har = readJsonFile(join(directory, "network.har"), { log: { entries: [] } })
  const entries = Array.isArray(har?.log?.entries) ? har.log.entries : []
  const byStep = new Map()
  for (const entry of entries) {
    const stepId = entry?._stepId
    if (!stepId) continue
    if (!isLearningRequest(entry, includeAssets)) continue
    if (!includeTelemetry && classifyRequest(entry) === "telemetry") continue
    if (!byStep.has(stepId)) byStep.set(stepId, [])
    byStep.get(stepId).push(entry)
  }
  const steps = actions.map((action) => {
    const stepIds = action.mergedStepIds?.length ? action.mergedStepIds : [action.stepId]
    const requests = stepIds
      .flatMap((stepId) => byStep.get(stepId) || [])
      .filter((entry) => entry._tabId == null || entry._tabId === action.tabId)
      .map((entry) => digestRequest(entry, includeBodies, maxBodyChars))
    return {
      stepId: action.stepId,
      action: action.action,
      at: action.ts,
      intent: actionIntent(action),
      outcome: actionOutcome(action, requests),
      repeat: action.repeat || 1,
      page: { url: action.url || "", title: action.title || "", tabId: action.tabId ?? null },
      target: {
        selector: action.target?.selector || "",
        xpath: action.target?.xpath || "",
        tag: action.target?.tag || "",
        text: action.target?.text || "",
        contextText: action.target?.contextText || "",
        attributes: action.target?.attributes || {},
        rect: action.target?.rect || null,
      },
      value: action.value,
      inputType: action.inputType,
      scroll: action.scroll,
      dom: action.dom || null,
      screenshot: action.screenshot || null,
      requests,
    }
  })
  // Collapse an intermediate URL-only navigate record when the final document
  // load arrives right after in the same tab, and use that title for the click.
  for (let index = 0; index < steps.length - 1; index += 1) {
    const step = steps[index]
    const next = steps[index + 1]
    if (
      step.action === "navigate" &&
      next.action === "navigate" &&
      step.page.tabId === next.page.tabId &&
      Date.parse(next.at) - Date.parse(step.at) < 3000
    ) {
      steps.splice(index, 1)
      index -= 1
    }
  }
  for (const step of steps) {
    if (step.action !== "click" || !step.outcome.startsWith("导航到")) continue
    const at = Date.parse(step.at)
    const nextNavigation = steps.find(
      (candidate) =>
        candidate.action === "navigate" &&
        candidate.page.tabId === step.page.tabId &&
        Date.parse(candidate.at) >= at &&
        Date.parse(candidate.at) - at < 8000
    )
    if (nextNavigation?.page.title) step.outcome = `打开「${nextNavigation.page.title}」`
  }
  let lastTitle = ""
  const narrative = steps
    .map((step) => {
      const title = step.page.title || ""
      const prefix = title && title !== lastTitle ? `在「${title}」 ` : ""
      if (title) lastTitle = title
      const repeat = step.repeat > 1
        ? step.action === "scroll"
          ? `（共 ${step.repeat} 次）`
          : `（重复 ${step.repeat} 次）`
        : ""
      const action = `${step.intent}${repeat}`
      return step.outcome ? `${prefix}${action} → ${step.outcome}` : `${prefix}${action}`
    })
    .slice(0, 60)
  return {
    ok: true,
    traceId: id,
    path: directory,
    startedAt: manifest.startedAt,
    endedAt: manifest.endedAt,
    options: manifest.options || {},
    pages: manifest.tabs || [],
    counts: manifest.counts || { actions: allActions.length, requests: entries.length },
    narrative,
    steps,
    truncated: allActions.length > actions.length,
  }
}

export function readTraceStep(traceId, stepId, options = {}) {
  const includeBodies = options.includeBodies !== false
  const includeAssets = options.includeAssets === true
  const maxBodyChars = Math.max(200, Math.min(200_000, Number(options.maxBodyChars) || 100_000))
  const id = String(traceId || "").trim() || latestTrace()?.traceId
  if (!id) throw new Error("YUNTI_TRACE_NOT_FOUND: no finalized trace exists. Record one first or pass traceId.")
  const requestedStep = String(stepId || "").trim()
  if (!requestedStep) throw new Error("YUNTI_TRACE_STEP_INVALID: stepId is required.")
  const directory = traceDirectory(id)
  const action = readActions(directory).find((item) => item.stepId === requestedStep)
  if (!action) throw new Error(`YUNTI_TRACE_STEP_NOT_FOUND: ${requestedStep} is not in ${id}.`)
  let dom = null
  if (action.dom) {
    try {
      dom = readFileSync(join(directory, action.dom), "utf8")
    } catch {}
  }
  const har = readJsonFile(join(directory, "network.har"), { log: { entries: [] } })
  const entries = Array.isArray(har?.log?.entries) ? har.log.entries : []
  const requests = entries
    .filter((entry) => entry?._stepId === requestedStep && (entry._tabId == null || entry._tabId === action.tabId) && isLearningRequest(entry, includeAssets))
    .map((entry) => digestRequest(entry, includeBodies, maxBodyChars))
  return { ok: true, traceId: id, path: directory, step: action, dom, requests }
}
