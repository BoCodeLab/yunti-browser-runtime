# 远程使用 Yunti（HTTPS 反向代理 + token）

Yunti bridge 默认只监听 `127.0.0.1`，这是最安全的本地用法。远程使用（Agent 在服务器、浏览器在本机，或反过来）目前走 **HTTPS 长轮询 + token**，不是 BrowserSkill 式鉴权 WSS 配对。

## 最小可用拓扑

```
远程 Agent ──HTTPS──> TLS 反向代理 ──HTTP──> 本机 Yunti bridge 127.0.0.1:48887
                                                    ▲
                                        浏览器扩展长轮询（bridgeUrl 指向 https://…）
```

1. 生成 token：
   ```bash
   openssl rand -hex 24
   ```
2. 用 token 启动 bridge（绑定仍建议只到本机，由反向代理暴露）：
   ```bash
   YUNTI_BROWSER_BRIDGE_TOKEN=<token> YUNTI_BROWSER_BRIDGE_ONLY=1 node mcp/server.js
   ```
   如果必须直接绑定非 loopback 地址，也必须同时设置 token，否则 bridge 拒绝启动（`YUNTI_BROWSER_BRIDGE_TOKEN is required…`）。
3. 反向代理（Caddy 示例）：
   ```
   yunti.example.com {
     reverse_proxy 127.0.0.1:48887
   }
   ```
4. 扩展「高级设置」里把 Bridge URL 改为 `https://yunti.example.com`，并填同一个 Bridge Token。
5. 验证：
   ```bash
   curl -H "x-yunti-browser-token: <token>" https://yunti.example.com/health
   ```

## 安全边界

- 没有 token 的远程绑定会被拒绝；有 token 时所有受保护路径（sessions、poll、request、console）都需要 `x-yunti-browser-token`。
- 不要直接把 bridge 暴露到公网 HTTP；必须 TLS（或只用 Tailscale/ZeroTier/Cloudflare Tunnel 这类私有通道）。
- 远程模式下大文件（录像、截图）仍通过长轮询/HTTP 返回，带宽与超时受链路影响；需要大文件时优先本地使用。
- 浏览器扩展所在 Profile 的登录态就是远程 Agent 能用的权限，授权前确认对端可信。

## 未实现（后续）

- BrowserSkill 式设备配对、续期、撤销与鉴权 WSS 反向连接。
- 远程文件上传/下载的边界与大小限制。
