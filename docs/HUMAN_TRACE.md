# Human demonstration trace (Yunti 1.1)

Record a real person's operation across browser tabs so an agent can learn the
demonstration: every click / typed value / selection / submit / navigation, the
target DOM subtree, a per-step screenshot, and the raw HTTP traffic produced by
that step.

> Security: this mode is intentionally **raw**. Request/response headers, bodies,
> URLs, cookies and password field values are stored **without redaction** under
> `~/.yunti_agent/artifacts/traces/<traceId>/`. Only record on a profile you own,
> and treat the artifact directory as credentials.

## 手动录制（推荐）

1. 点浏览器工具栏的 Yunti 图标打开弹窗；
2. 选择「全部标签」，勾选截图和请求/响应体；
3. 点「开始录制」，然后**像平时一样操作页面**（登录、搜索、提交……）；
4. 结束时点「停止并保存」；弹窗会显示本次 trace 的本机路径，点「复制产物路径」可粘贴到资源管理器打开；
5. 产物目录可直接交给 Agent 学习，或点 `yunti_trace_export` 打成 ZIP。

> 录制范围「全部标签」会附着当前所有 http(s) 标签，包含新开的页面。

## 性能与页面稳定性

- 截图只对 click/fill/select/key/submit 生成，而且使用 `chrome.tabs.captureVisibleTab`（不是 CDP 截图）：避免 Windows 上 CDP 截图导致的闪白；只截当前活动标签的可见页面。
- 滚动、导航、初始标签不截图；页面不会因为截图被临时放大/重排。
- 如果录制时仍觉得页面卡顿或闪白，可先在弹窗取消「每步元素截图」，或把范围改成「当前标签」再试。

## 把录制交给 Agent

录制结束后不需要手工找路径，弹窗提供一键交接：

1. 停止并保存后，点弹窗里的 **「复制给 Agent 的指令」**；
2. 把复制到的整句粘贴给 Agent（DSH / Codex / Claude Code / Hermes 等）；
3. Agent 调用 `yunti_trace_digest` 读取步骤序列、目标 DOM 与每步接口，需要细节时调用 `yunti_trace_step`。

Agent 侧等价命令：

```text
yunti_trace_digest({ traceId? })          # 默认最新一条；步骤 + 目标 + 每步请求
yunti_trace_digest({ includeBodies:true }) # 连请求/响应体一起（截断）
yunti_trace_step({ traceId?, stepId })     # 某一步的完整 DOM 与请求
yunti_trace_digest({ includeContext:true }) # 包含录制开始时已打开的标签
yunti_trace_digest({ includeAssets:true })  # 包含静态资源（默认只看 API/文档）
yunti_trace_list() / yunti_trace_export({ traceId })  # 列表 / ZIP 打包
```

弹窗关闭后重新打开会显示「上次录制」，同样可以复制给 Agent。

## Tools

```text
yunti_trace_start({ scope: "all" | "current", screenshots, includeBodies,
                    includeRequestHeaders, includeResponseHeaders })
yunti_trace_status()
yunti_trace_stop()
yunti_trace_list()
yunti_trace_export({ traceId })
yunti_trace_digest({ traceId?, includeBodies? })
yunti_trace_step({ traceId?, stepId })
```

- `scope:"all"` attaches every `http(s)` tab (default); `"current"` uses the
  active tab of the last focused window.
- `screenshots` defaults to `true`: a JPEG of the visible page per interaction step (requires the active tab; background-tab actions are not captured).
- `includeBodies` defaults to `true`: raw request/response bodies (2 MB per body,
  truncated with a marker when larger).
- Password inputs are captured verbatim (`inputType:"password"` in the step) so an
  agent can replay the login.

## Artifact layout

```text
~/.yunti_agent/artifacts/traces/trace-YYYYMMDD-HHmmss-xxxxxx/
  manifest.json     # trace id, options, tabs, counts, truncation
  actions.ndjson    # one JSON per human step (no embedded DOM/screenshot bytes)
  dom/step-XXXX.html# target outerHTML + up to 4 ancestor levels
  screenshots/step-XXXX.jpg
  network.har       # HAR 1.2, raw headers/bodies, each entry links a stepId
  report.md         # human-readable step table with linked request counts
```

Step fields include `stepId`, `ts`, `action` (`click|fill|select|key|scroll|submit|navigate|open`),
`tabId`, `url`, `title`, `frameUrl`, `target {selector,xpath,tag,text,attributes,rect}`,
`value`, `dom`, `screenshot`, and the `requestIds` that happened after it.

## How it works

- `extension/human-events.js` is injected into every frame at `document_start`
  (manifest + on-demand injection for tabs opened before recording).
- `extension/human-trace-recorder.js` attaches the debugger to every recorded tab,
  captures `Network.*` events (including `Network.getRequestPostData` and
  `Network.getResponseBody`), and correlates requests to the latest step by time.
- `mcp/trace-store.js` streams the bundle over the bridge into the local artifact
  root and finalizes it with `manifest.json` + `report.md`.

## Not included (next phases)

- Video recording (removed from this feature).
- Full-page DOM snapshots (only the target subtree is stored).
- Automatic replay/assertions and training-format export (JSONL) — the artifact
  is designed so these can be added without re-recording.
- Agent-generated synthetic clicks are ignored by design; only trusted input is
  recorded. CDP-level input (real mouse/keyboard or trusted automation) is recorded.

## Quick check

```bash
# Record, perform a login by hand, stop, then inspect
yunti_trace_start({scope:"all"})
yunti_trace_status()
yunti_trace_stop()
ls ~/.yunti_agent/artifacts/traces/<traceId>/
```
