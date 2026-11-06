// Human demonstration capture. Injected into every frame at document_start and
// passive until the service worker sets the recording flag in storage. It only
// reports trusted human interaction (clicks, typed values, selections, scrolls,
// submissions, in-page navigation) together with the target DOM subtree; the
// service worker correlates screenshots and network requests by step.
;(function installYuntiHumanCapture() {
  if (globalThis.__YUNTI_HUMAN_CAPTURE_INSTALLED__) return
  globalThis.__YUNTI_HUMAN_CAPTURE_INSTALLED__ = true
  try {
    document.documentElement?.setAttribute?.("data-yunti-human-capture", "1")
  } catch {}
  const STORAGE_KEY = "yuntiTraceRecording"
  const MAX_HTML = 200_000
  let recording = null
  let lastScrollAt = 0
  let lastScrollY = window.scrollY

  function active() {
    return Boolean(recording?.traceId)
  }

  function truncate(value, limit) {
    const text = String(value ?? "")
    return text.length > limit ? `${text.slice(0, limit)}\n<!-- truncated ${text.length - limit} chars -->` : text
  }

  function cssPath(element) {
    if (!element || element.nodeType !== Node.ELEMENT_NODE) return ""
    if (element.id) return `#${CSS.escape(element.id)}`
    const parts = []
    let node = element
    while (node && node.nodeType === Node.ELEMENT_NODE && node !== document.documentElement) {
      let part = node.tagName.toLowerCase()
      const parent = node.parentElement
      if (parent) {
        const same = [...parent.children].filter((child) => child.tagName === node.tagName)
        if (same.length > 1) part += `:nth-of-type(${same.indexOf(node) + 1})`
      }
      parts.unshift(part)
      node = parent
    }
    return parts.length ? parts.join(" > ") : "html"
  }

  function xpathFor(element) {
    if (!element || element.nodeType !== Node.ELEMENT_NODE) return ""
    const parts = []
    let node = element
    while (node && node.nodeType === Node.ELEMENT_NODE) {
      let index = 1
      let sibling = node.previousElementSibling
      while (sibling) {
        if (sibling.tagName === node.tagName) index += 1
        sibling = sibling.previousElementSibling
      }
      parts.unshift(`${node.tagName.toLowerCase()}[${index}]`)
      node = node.parentElement
    }
    return `/${parts.join("/")}`
  }

  function pickAttributes(element) {
    const names = ["id", "name", "type", "role", "aria-label", "placeholder", "title", "alt", "href", "data-testid", "autocomplete"]
    const attributes = {}
    for (const name of names) {
      const value = element.getAttribute?.(name)
      if (value !== null && value !== undefined && value !== "") attributes[name] = String(value)
    }
    return attributes
  }

  function describe(element) {
    if (!element || element.nodeType !== Node.ELEMENT_NODE) element = document.body
    const rect = element.getBoundingClientRect?.() || { x: 0, y: 0, width: 0, height: 0 }
    const frame = {
      top: window.top === window,
      url: location.href,
      title: document.title,
    }
    return {
      selector: cssPath(element),
      xpath: xpathFor(element),
      tag: String(element.tagName || "").toLowerCase(),
      text: truncate(element.innerText || element.textContent || "", 500).trim(),
      contextText: contextTextOf(element),
      attributes: pickAttributes(element),
      rect: {
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      },
      frame,
      outerHTML: truncate(element.outerHTML || "", MAX_HTML),
    }
  }

  function contextTextOf(element) {
    let node = element
    for (let depth = 0; node && depth < 4; depth += 1) {
      const text = String(node.innerText || "").replace(/s+/g, " ").trim()
      if (text.length >= 2) return truncate(text, 160)
      node = node.parentElement
    }
    return ""
  }

  function ancestors(element) {
    const chain = []
    let node = element?.parentElement
    for (let depth = 0; node && depth < 4; depth += 1) {
      chain.push({
        tag: String(node.tagName || "").toLowerCase(),
        selector: cssPath(node),
        html: truncate(node.outerHTML || "", 50_000),
      })
      node = node.parentElement
    }
    return chain
  }

  function valueOf(element) {
    if (!element) return undefined
    if (element instanceof HTMLSelectElement) {
      return {
        value: element.value,
        selectedText: element.selectedOptions?.[0]?.text ?? "",
        multiple: Boolean(element.multiple),
      }
    }
    if (element instanceof HTMLInputElement) {
      return {
        value: element.value,
        type: element.type,
        checked: element.type === "checkbox" || element.type === "radio" ? element.checked : undefined,
        files: element.type === "file" ? [...(element.files || [])].map((file) => file.name) : undefined,
      }
    }
    if (element instanceof HTMLTextAreaElement) return { value: element.value }
    return undefined
  }

  function send(action) {
    if (!active()) return
    const payload = {
      type: "yunti_human_action",
      traceId: recording.traceId,
      action: {
        ...action,
        url: location.href,
        title: document.title,
        frameUrl: location.href,
        topFrame: window.top === window,
        ts: new Date().toISOString(),
      },
    }
    try {
      chrome.runtime.sendMessage(payload)?.catch?.(() => {})
    } catch {}
  }

  function onClick(event) {
    if (!active() || !event.isTrusted) return
    const element = event.target instanceof Element ? event.target.closest("a,button,input,select,textarea,label,[role='button'],[role='link'],[role='checkbox'],[role='tab'],[role='menuitem']") || event.target : null
    if (!element) return
    send({
      action: "click",
      target: describe(element),
      ancestors: ancestors(element),
      modifiers: { ctrl: event.ctrlKey, meta: event.metaKey, shift: event.shiftKey, alt: event.altKey, button: event.button },
    })
  }

  function onChange(event) {
    if (!active() || !event.isTrusted) return
    const element = event.target
    if (!(element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement)) return
    send({
      action: element instanceof HTMLSelectElement ? "select" : "fill",
      target: describe(element),
      ancestors: ancestors(element),
      value: valueOf(element),
      inputType: element.type || "",
    })
  }

  function onKeyDown(event) {
    if (!active() || !event.isTrusted) return
    if (event.key !== "Enter" && event.key !== "Escape" && event.key !== "Tab") return
    const element = event.target instanceof Element ? event.target : null
    send({
      action: "key",
      key: event.key,
      target: describe(element || document.body),
      ancestors: element ? ancestors(element) : [],
      modifiers: { ctrl: event.ctrlKey, meta: event.metaKey, shift: event.shiftKey, alt: event.altKey },
    })
  }

  function onSubmit(event) {
    if (!active() || !event.isTrusted) return
    const form = event.target instanceof HTMLFormElement ? event.target : null
    send({
      action: "submit",
      target: describe(form || document.body),
      ancestors: form ? ancestors(form) : [],
      form: form ? { action: form.action, method: form.method } : null,
    })
  }

  function onScroll(event) {
    if (!active() || !event.isTrusted) return
    const now = Date.now()
    if (now - lastScrollAt < 400) return
    const target = event.target === document || event.target === window ? document.scrollingElement || document.documentElement : event.target
    if (!(target instanceof Element)) return
    const scrollTop = Math.round(target.scrollTop || window.scrollY)
    if (Math.abs(scrollTop - lastScrollY) < 120) return
    lastScrollAt = now
    lastScrollY = scrollTop
    send({
      action: "scroll",
      target: describe(target),
      ancestors: ancestors(target),
      scroll: { top: scrollTop, left: Math.round(target.scrollLeft || window.scrollX) },
    })
  }

  function onNavigation() {
    if (!active()) return
    send({ action: "navigate", target: describe(document.body), ancestors: [] })
  }

  window.addEventListener("click", onClick, true)
  window.addEventListener("change", onChange, true)
  window.addEventListener("keydown", onKeyDown, true)
  window.addEventListener("submit", onSubmit, true)
  window.addEventListener("scroll", onScroll, true)
  window.addEventListener("popstate", onNavigation)
  window.addEventListener("hashchange", onNavigation)

  try {
    chrome.storage.local.get(STORAGE_KEY).then((value) => {
      recording = value?.[STORAGE_KEY] || null
    }).catch(() => {})
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "local" || !(STORAGE_KEY in changes)) return
      recording = changes[STORAGE_KEY].newValue || null
      lastScrollY = window.scrollY
    })
  } catch {}
})()
