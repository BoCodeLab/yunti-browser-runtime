// Session store: the smallest complete model for multi-agent browser isolation.
//
// A session owns one Chrome window and the tabs it created. Tabs the user
// already owns are only reachable through an explicit borrow that requires
// confirmation. The store is pure logic over injected Chrome APIs so it can be
// unit tested without a browser, and it persists a journal in extension storage
// so a restarted service worker can still reconcile its windows.

export const SESSION_STORAGE_KEY = "yuntiSessionsV1"
export const SESSION_JOURNAL_VERSION = 1

export const SESSION_ERRORS = Object.freeze({
  SESSION_NOT_FOUND: "YUNTI_SESSION_NOT_FOUND",
  SESSION_TAB_NOT_OWNED: "YUNTI_SESSION_TAB_NOT_OWNED",
  BORROW_CONFIRM_REQUIRED: "YUNTI_BORROW_CONFIRM_REQUIRED",
  BORROW_TAB_MISSING: "YUNTI_BORROW_TAB_MISSING",
  WINDOW_UNAVAILABLE: "YUNTI_SESSION_WINDOW_UNAVAILABLE",
  INCOGNITO_UNAVAILABLE: "YUNTI_INCOGNITO_UNAVAILABLE",
})

const DEFAULT_WINDOW_URL = "about:blank"
const MAX_SESSIONS = 20

function defaultId() {
  const uuid = globalThis.crypto?.randomUUID?.()
  return uuid ? `yunti-session-${uuid}` : `yunti-session-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

function normalizeUrl(value) {
  const url = String(value || "").trim()
  return url || DEFAULT_WINDOW_URL
}

function normalizeTabId(value) {
  const tabId = Number(value)
  return Number.isFinite(tabId) && tabId > 0 ? tabId : null
}

function sessionError(code, message, extra = {}) {
  const error = new Error(message)
  error.code = code
  error.structuredFailure = {
    code,
    retryable: code === SESSION_ERRORS.BORROW_CONFIRM_REQUIRED,
    retryBudget: code === SESSION_ERRORS.BORROW_CONFIRM_REQUIRED ? 1 : 0,
    recoveryAction:
      code === SESSION_ERRORS.BORROW_CONFIRM_REQUIRED
        ? "confirm_borrow_then_retry"
        : "list_targets_then_retry_with_owned_tab",
    resultUncertain: false,
    ...extra,
  }
  return error
}

export function createSessionStore({
  chromeApi = globalThis.chrome,
  now = () => Date.now(),
  generateId = defaultId,
  storageKey = SESSION_STORAGE_KEY,
} = {}) {
  const sessions = new Map()
  let loadPromise = null
  let persistChain = Promise.resolve()

  function publicSession(session) {
    return {
      sessionId: session.sessionId,
      name: session.name,
      state: session.state,
      windowId: session.windowId,
      ownedTabIds: [...session.ownedTabIds],
      borrowedTabIds: [...session.borrowedTabIds],
      incognito: Boolean(session.incognito),
      userId: session.userId || "",
      displayName: session.displayName || "",
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
    }
  }

  function toJournal() {
    return {
      version: SESSION_JOURNAL_VERSION,
      updatedAt: new Date(now()).toISOString(),
      sessions: [...sessions.values()].map(publicSession),
    }
  }

  function persist() {
    const snapshot = toJournal()
    persistChain = persistChain
      .catch(() => null)
      .then(() => chromeApi?.storage?.local?.set?.({ [storageKey]: snapshot }))
      .catch(() => null)
    return persistChain
  }

  async function load() {
    if (loadPromise) return loadPromise
    loadPromise = (async () => {
      try {
        const stored = await chromeApi?.storage?.local?.get?.([storageKey])
        const journal = stored?.[storageKey]
        if (!journal || !Array.isArray(journal.sessions)) return
        for (const raw of journal.sessions) {
          const sessionId = String(raw?.sessionId || "").trim()
          const windowId = Number(raw?.windowId)
          if (!sessionId || !Number.isFinite(windowId)) continue
          sessions.set(sessionId, {
            sessionId,
            name: String(raw.name || ""),
            state: String(raw.state || "active"),
            windowId,
            ownedTabIds: (raw.ownedTabIds || []).map(normalizeTabId).filter(Boolean),
            borrowedTabIds: (raw.borrowedTabIds || []).map(normalizeTabId).filter(Boolean),
            incognito: Boolean(raw.incognito),
            userId: String(raw.userId || ""),
            displayName: String(raw.displayName || ""),
            createdAt: raw.createdAt || new Date(now()).toISOString(),
            updatedAt: raw.updatedAt || new Date(now()).toISOString(),
          })
        }
      } catch {
        // A broken journal must not block new sessions.
      }
    })()
    return loadPromise
  }

  function get(sessionId) {
    return sessions.get(String(sessionId || "").trim()) || null
  }

  function requireSession(sessionId) {
    const session = get(sessionId)
    if (!session) {
      throw sessionError(
        SESSION_ERRORS.SESSION_NOT_FOUND,
        `Yunti session ${sessionId || "(missing)"} is not active. Call yunti_session_start or yunti_session_list first.`
      )
    }
    return session
  }

  function touch(session) {
    session.updatedAt = new Date(now()).toISOString()
  }

  async function tabsInWindow(windowId) {
    try {
      const tabs = await chromeApi?.tabs?.query?.({ windowId })
      return Array.isArray(tabs) ? tabs : []
    } catch {
      return []
    }
  }

  async function windowExists(windowId) {
    try {
      const window = await chromeApi?.windows?.get?.(windowId)
      return Boolean(window?.id)
    } catch {
      return false
    }
  }

  async function startSession({
    name = "",
    url = "",
    active = false,
    incognito = false,
    userId = "",
    displayName = "",
  } = {}) {
    await load()
    if (sessions.size >= MAX_SESSIONS) {
      throw sessionError(
        SESSION_ERRORS.WINDOW_UNAVAILABLE,
        `Refusing to open more than ${MAX_SESSIONS} concurrent Yunti sessions. Stop an existing session first.`
      )
    }
    // Create the window blank first: if the requested page loaded immediately,
    // its content script could register before this session is persisted, and
    // the page route would carry an empty sessionId forever.
    const requestedUrl = String(url || "").trim()
    let window
    try {
      window = await chromeApi.windows.create({
        url: DEFAULT_WINDOW_URL,
        focused: active === true,
        type: "normal",
        ...(incognito ? { incognito: true } : {}),
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const code = /incognito|off-the-record/i.test(message)
        ? SESSION_ERRORS.INCOGNITO_UNAVAILABLE
        : SESSION_ERRORS.WINDOW_UNAVAILABLE
      throw sessionError(code, `Could not create an isolated Yunti window: ${message}`)
    }
    if (!window || !Number.isFinite(Number(window.id))) {
      throw sessionError(SESSION_ERRORS.WINDOW_UNAVAILABLE, "Chrome did not return a window id for the new session.")
    }
    const initialTabs = Array.isArray(window.tabs) ? window.tabs : []
    let initialTabId = normalizeTabId(initialTabs[0]?.id)
    if (!initialTabId) {
      const tabs = await tabsInWindow(window.id)
      initialTabId = normalizeTabId(tabs[0]?.id)
    }
    const timestamp = new Date(now()).toISOString()
    const session = {
      sessionId: generateId(),
      name: String(name || "").slice(0, 120),
      state: "active",
      windowId: Number(window.id),
      ownedTabIds: initialTabId ? [initialTabId] : [],
      borrowedTabIds: [],
      incognito: Boolean(incognito),
      userId: String(userId || ""),
      displayName: String(displayName || ""),
      createdAt: timestamp,
      updatedAt: timestamp,
    }
    sessions.set(session.sessionId, session)
    await persist()
    if (requestedUrl && initialTabId) {
      try {
        await chromeApi.tabs.update(initialTabId, { url: normalizeUrl(requestedUrl) })
      } catch {
        // The caller still gets the session and tab id; navigation errors surface
        // on the first page tool call.
      }
    }
    return {
      ok: true,
      session: publicSession(session),
      windowId: session.windowId,
      tabId: initialTabId,
      browserSessionId: initialTabId
        ? `yunti-page-${initialTabId}-${String(userId || "local")}`
        : null,
    }
  }

  function listSessions() {
    return [...sessions.values()].map(publicSession)
  }

  function status({ sessionId } = {}) {
    if (sessionId) {
      const session = requireSession(sessionId)
      return { ok: true, session: publicSession(session), sessionCount: sessions.size }
    }
    return { ok: true, sessions: listSessions(), sessionCount: sessions.size }
  }

  async function stopSession({ sessionId, closeWindow = true } = {}) {
    await load()
    const session = requireSession(sessionId)
    const tabs = await tabsInWindow(session.windowId)
    const tabIds = new Set(tabs.map((tab) => normalizeTabId(tab?.id)).filter(Boolean))
    const owned = session.ownedTabIds.filter((tabId) => tabIds.has(tabId))
    // Only close tabs this session created; user tabs keep the window alive.
    if (owned.length) {
      try {
        await chromeApi.tabs.remove(owned)
      } catch {
        // A tab that already closed is not a cleanup failure.
      }
    }
    let windowClosed = false
    // A tab can still appear in the query for a moment after tabs.remove, so
    // exclude the ids we just closed before deciding the window is empty.
    const remaining = (await tabsInWindow(session.windowId)).filter(
      (tab) => !owned.includes(normalizeTabId(tab?.id))
    )
    if (remaining.length === 0) {
      if (closeWindow !== false) {
        try {
          await chromeApi.windows.remove(session.windowId)
          windowClosed = true
        } catch {
          // Chrome may already have closed the window when its last tab went
          // away; that is a successful close, not a failure.
          windowClosed = !(await windowExists(session.windowId))
        }
      }
    }
    session.state = "stopped"
    sessions.delete(session.sessionId)
    await persist()
    return {
      ok: true,
      sessionId: session.sessionId,
      closedTabIds: owned,
      windowClosed,
      preservedTabIds: remaining.map((tab) => normalizeTabId(tab?.id)).filter(Boolean),
    }
  }

  async function borrowTab({ sessionId, tabId, confirm = false, reason = "" } = {}) {
    await load()
    const session = requireSession(sessionId)
    const id = normalizeTabId(tabId)
    if (!id) {
      throw sessionError(SESSION_ERRORS.BORROW_TAB_MISSING, "yunti_borrow_tab requires a valid tabId.")
    }
    let tab
    try {
      tab = await chromeApi.tabs.get(id)
    } catch {
      throw sessionError(SESSION_ERRORS.BORROW_TAB_MISSING, `Tab ${id} no longer exists.`)
    }
    if (!confirm) {
      return {
        ok: false,
        code: SESSION_ERRORS.BORROW_CONFIRM_REQUIRED,
        confirmationRequired: true,
        sessionId: session.sessionId,
        tabId: id,
        tab: { title: tab?.title || "", url: tab?.url || "" },
        nextStepHint:
          "Borrowing a user tab takes control away from the person using it. Confirm with the user, then call yunti_borrow_tab again with confirm:true.",
      }
    }
    if (!session.borrowedTabIds.includes(id) && !session.ownedTabIds.includes(id)) {
      session.borrowedTabIds.push(id)
    }
    touch(session)
    await persist()
    return {
      ok: true,
      sessionId: session.sessionId,
      tabId: id,
      borrowed: true,
      borrowedTabIds: [...session.borrowedTabIds],
      reason: String(reason || "").slice(0, 240),
      nextStepHint: "Return the tab with yunti_return_tab as soon as this step ends.",
    }
  }

  async function returnTab({ sessionId, tabId } = {}) {
    await load()
    const session = requireSession(sessionId)
    const id = normalizeTabId(tabId)
    if (!id) {
      throw sessionError(SESSION_ERRORS.BORROW_TAB_MISSING, "yunti_return_tab requires a valid tabId.")
    }
    session.borrowedTabIds = session.borrowedTabIds.filter((value) => value !== id)
    touch(session)
    await persist()
    return { ok: true, sessionId: session.sessionId, tabId: id, borrowedTabIds: [...session.borrowedTabIds] }
  }

  function sessionForTab(tabId) {
    const id = normalizeTabId(tabId)
    if (!id) return null
    for (const session of sessions.values()) {
      if (session.ownedTabIds.includes(id) || session.borrowedTabIds.includes(id)) return session
    }
    return null
  }

  function validateTabAccess({ sessionId, tabId } = {}) {
    if (!sessionId) return { ok: true, legacy: true }
    const session = requireSession(sessionId)
    const id = normalizeTabId(tabId)
    if (!id) return { ok: true, sessionId: session.sessionId }
    if (session.ownedTabIds.includes(id) || session.borrowedTabIds.includes(id)) {
      return { ok: true, sessionId: session.sessionId, owned: session.ownedTabIds.includes(id) }
    }
    throw sessionError(
      SESSION_ERRORS.SESSION_TAB_NOT_OWNED,
      `Tab ${id} does not belong to Yunti session ${session.sessionId}. Use its own tabs, create one with yunti_session_start, or borrow it with yunti_borrow_tab after confirming with the user.`
    )
  }

  async function stopAll() {
    const ids = [...sessions.keys()]
    const results = []
    for (const sessionId of ids) {
      results.push(await stopSession({ sessionId }).catch((error) => ({ sessionId, ok: false, error: error.message })))
    }
    return results
  }

  return {
    load,
    startSession,
    listSessions,
    status,
    stopSession,
    stopAll,
    borrowTab,
    returnTab,
    sessionForTab,
    validateTabAccess,
    get,
    persist,
    // Test-only visibility into the journal shape.
    __journal: toJournal,
  }
}
