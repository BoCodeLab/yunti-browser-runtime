# Yunti 1.1.0 源码能力与升级说明

本文件描述 1.1.0 相对已发布 v0.2.9 的变化。1.1.0 已创建 [GitHub Release](https://github.com/BoCodeLab/yunti-browser-runtime/releases/tag/v1.1.0)；npm `latest` 仍为 0.2.6，本次不发布 npm。工具从 54 个增加到 79 个，其中 18 个属于原 1.0 功能，7 个用于[真人示范录制](HUMAN_TRACE.md)。原有工具名保留，新增能力以工具 schema 为准。

## 1. 多 Agent 安全底座（A）

- `yunti_session_start`：创建一个独立 Chrome 窗口作为任务会话（默认后台、不抢焦点），返回 `sessionId`、`windowId` 与初始标签。
- `yunti_session_list` / `yunti_session_status` / `yunti_session_stop`：会话枚举、状态与清理；停止时只关闭该会话创建的标签，用户自己的标签保留。
- `yunti_borrow_tab` / `yunti_return_tab`：借用用户已有标签必须先返回 `confirmationRequired`，用户同意后以 `confirm:true` 重试；用完归还。
- 页面工具新增可选 `sessionId`：传入后目标标签必须属于该会话或已被借用，否则返回 `YUNTI_SESSION_TAB_NOT_OWNED`；不传时保持旧行为。
- 会话 journal 持久化在扩展存储中，Service Worker 重启后可恢复会话表。
- 休眠标签页（Chrome Memory Saver `discarded`）会先原地 reload 唤醒，再注入；失败返回 `YUNTI_TAB_DISCARDED`，不再误报 `unsupported_tab`。
- 页面会话语义：TTL 默认 180s，页面扫描改为每 2 轮 poll；过期会话保留 30s tombstone。
- 版本漂移时只读工具降级可用、写工具继续拒绝；只读超时获得一次受控重试。

## 2. 数据与交互（B）

- `yunti_long_screenshot`：按视口分片 + OffscreenCanvas 拼接为一张 PNG，带重叠、分片上限与像素预算。
- `yunti_extract`：抽取已加载表格/列表为结构化行 + CSV，处理 rowSpan/colSpan，返回列名、行数、来源 URL 与截断标记。
- `yunti_wait_for` 新增 `state: visible|hidden|attached|detached`，用于等 spinner 消失或行挂载。
- `yunti_focus` / `yunti_blur` / `yunti_wheel` / `yunti_range_select`：补齐原生输入原语。
- `yunti_save_observation` + `yunti_step`：保存一次观察后只执行一个受支持动作；页面变化后 fail closed（`YUNTI_OBSERVATION_STALE`）。
- `yunti_debug_export`：导出 console/network/CDP 证据 JSON，可选写入 `~/.yunti_agent/artifacts`。

## 3. 平台能力（C）

- `yunti_record_video`：`chrome.tabCapture` + offscreen `MediaRecorder` 录制任务标签，浏览器支持时保存为 MP4（Chrome 126+ 常见），否则回退 WebM，通过 `chrome.downloads` 落盘；上限 30s / 20MB，超限返回 `truncated`。
- 人机协作：内容脚本上报 `isTrusted` 的人工输入；写操作在 1.5s 内检测到人工输入会返回 `YUNTI_HUMAN_TAKEOVER`（可恢复），调用 `yunti_session_resume` 后继续。
- `yunti_request_help`：设置 HELP 徽标请求人工完成登录/验证码/确认，不阻塞 Agent。
- 远程绑定：非 loopback 地址必须配置 `YUNTI_BROWSER_BRIDGE_TOKEN`，否则 bridge 拒绝启动（0.2.9 已有行为，本次补充回归测试与说明）。

## 4. 已知边界（未在本分支完成）

- 协作层只实现「人工输入让路 + 求助 + 恢复」，尚未做 BrowserSkill 级别的输入归因、跨 frame 时间校验与编辑保持。
- 录屏优先 MP4/AVC，浏览器不支持该编码时回退 WebM；远程使用 HTTPS 长轮询/反向代理，不是 BrowserSkill 式鉴权 WSS 配对。
- Canvas 视觉引用、完整请求重放、自动更新与 i18n 不在本分支范围。

## 5. 升级与验证

```bash
git checkout main
npm ci
npm test
npm run check       # syntax
npm run release:check
```

扩展需要在 `chrome://extensions` 中重新加载未打包扩展，并确认扩展版本为 1.1.0（popup 不显示版本号）。旧会话/旧 pageHandle 在升级后可能需要重新注册。真实浏览器验收还需设置 `YUNTI_E2E=1`；普通 `npm test` 的浏览器跳过项不能算通过。

1.1.0 另包含[观察阶段诊断与 CDP 性能优化](OBSERVE_TIMEOUT_DIAGNOSTICS.md)。本次验证结果见[项目状态](PROJECT_STATUS.md)。
