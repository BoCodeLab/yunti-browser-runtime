// Long-screenshot planning and stitching helpers.
//
// The page is captured in viewport-sized slices (with a small overlap so sticky
// headers and repeated rows do not cut a control in half) and stitched in the
// service worker with OffscreenCanvas. Planning is pure so it can be tested
// without a browser; capture/stitch run in the extension.

export const DEFAULT_OVERLAP_PX = 80
export const DEFAULT_MAX_SEGMENTS = 40
export const DEFAULT_MAX_OUTPUT_PIXELS = 40_000_000

export function planScrollSegments({
  pageHeight,
  viewportHeight,
  overlap = DEFAULT_OVERLAP_PX,
  maxSegments = DEFAULT_MAX_SEGMENTS,
} = {}) {
  const total = Math.max(1, Math.floor(Number(pageHeight) || 0))
  const viewport = Math.max(1, Math.floor(Number(viewportHeight) || 0))
  const safeOverlap = Math.max(0, Math.min(Math.floor(Number(overlap) || 0), viewport - 1))
  const limit = Math.max(1, Math.floor(Number(maxSegments) || DEFAULT_MAX_SEGMENTS))
  const step = Math.max(1, viewport - safeOverlap)
  const segments = []
  for (let offset = 0; offset < total && segments.length < limit; offset += step) {
    const height = Math.min(viewport, total - offset)
    segments.push({ offset, height })
    if (offset + height >= total) break
  }
  const last = segments.at(-1) || { offset: 0, height: total }
  return {
    segments,
    totalHeight: total,
    viewportHeight: viewport,
    overlap: safeOverlap,
    truncated: last.offset + last.height < total,
  }
}

export function computeOutputSize({ width, segments } = {}) {
  const safeWidth = Math.max(1, Math.ceil(Number(width) || 0))
  const height = (segments || []).reduce((sum, segment) => sum + (Number(segment.height) || 0), 0)
  return { width: safeWidth, height: Math.max(1, Math.ceil(height)) }
}

export function assertCaptureBudget({
  width,
  height,
  deviceScaleFactor = 1,
  maxPixels = DEFAULT_MAX_OUTPUT_PIXELS,
} = {}) {
  const scale = Math.max(0.1, Number(deviceScaleFactor) || 1)
  const pixels = Math.max(1, Math.ceil(Number(width) || 0)) * Math.max(1, Math.ceil(Number(height) || 0)) * scale * scale
  if (pixels > maxPixels) {
    const error = new Error(
      `YUNTI_LONG_SCREENSHOT_TOO_LARGE: ${Math.round(pixels)} device pixels exceeds the ${maxPixels} budget. Narrow the clip, lower maxSegments, or capture viewport slices.`
    )
    error.code = "YUNTI_LONG_SCREENSHOT_TOO_LARGE"
    error.structuredFailure = {
      code: "YUNTI_LONG_SCREENSHOT_TOO_LARGE",
      retryable: true,
      retryBudget: 1,
      recoveryAction: "reduce_capture_scope_then_retry",
      resultUncertain: false,
    }
    throw error
  }
  return { pixels, deviceScaleFactor: scale }
}

export function summarizeSegments(plan) {
  return {
    segmentCount: plan.segments.length,
    totalHeight: plan.totalHeight,
    truncated: plan.truncated,
    overlap: plan.overlap,
  }
}
