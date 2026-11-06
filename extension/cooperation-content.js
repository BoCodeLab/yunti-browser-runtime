// Frame-level cooperation probe. Injected into every frame (including
// about:blank) at document_start so trusted input inside iframes also makes the
// agent yield. It intentionally reports only a timestamp, never keystrokes.
;(function installYuntiCooperationProbe() {
  let lastReportAt = 0
  const report = (event) => {
    if (!event?.isTrusted) return
    const now = Date.now()
    if (now - lastReportAt < 250) return
    lastReportAt = now
    try {
      chrome.runtime.sendMessage({ type: "yunti_human_input" })?.catch?.(() => {})
    } catch {}
  }
  for (const type of ["mousedown", "keydown", "touchstart"]) {
    window.addEventListener(type, report, true)
  }
})()
