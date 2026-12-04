# Agent SOCKS / HTTP 代理

## 通过代理安装 Agent

推荐 `socks5h://`，域名交给代理解析；`socks5://` 也会统一为此行为。支持用户名密码，以及 HTTP / HTTPS 代理。

先在面板创建主机并取得独立 Token。以下命令在被管理服务器以 root 执行，替换代理、面板地址和 Token：

```bash
curl --proxy 'socks5h://127.0.0.1:1080' -fsSL \
  https://raw.githubusercontent.com/crazy0x70/JustForward/main/scripts/install-agent.sh \
  -o /tmp/justforward-install-agent.sh

bash /tmp/justforward-install-agent.sh \
  --panel 'https://panel.example.com' --token 'YOUR_TOKEN' --proxy 'socks5h://127.0.0.1:1080'
```

两处代理都要指定：第一处用于下载入口脚本，`--proxy` 安装参数用于后续下载、注册、Agent 运行及升级。不要只给 `bash` 传代理，却让前面的 `curl` 直连。

带认证示例：`socks5h://username:password@proxy.example.com:1080`。用户名和密码中的特殊字符需要 URL 编码，如 `@` → `%40`。必须写端口。配置文件包含凭据，应保持 root 可读（`chmod 600`），不要发送给他人。

代理覆盖 Agent 心跳、注册、流量上报、事件流和安装/升级下载；**不代理业务转发、隧道数据、主机公网 IP 发现、ping/tcping/iperf 测试**。代理必须允许长连接访问面板。代理失效会导致 Agent 离线/升级失败，不会自动改成直连。

系统包安装仍取决于发行版的包管理器。推荐现代 Debian/Ubuntu APT 或使用 libcurl 的包管理器。Alpine `apk` 不保证支持 SOCKS：请先备齐系统依赖，或使用 HTTP 代理。

## 已有 Agent / 切回直连

主槽位 Agent 配置文件为 `/etc/justforward/agent/config.json`（多面板共存的命名槽位位于 `/etc/justforward/instances/<key>/agent/config.json`，服务名为 `justforward-agent-<key>`，各槽位代理配置完全隔离）。保留原来的 `panelUrl`、`token` 以及其他字段，只增改 `proxyUrl`：

```json
{
  "panelUrl": "https://panel.example.com",
  "token": "KEEP_YOUR_EXISTING_TOKEN",
  "interval": 30,
  "proxyUrl": "socks5h://127.0.0.1:1080"
}
```

修改后执行 `systemctl restart justforward-agent`（命名槽位为 `systemctl restart justforward-agent-<key>`，OpenRC 使用 `rc-service <service> restart`）。删除 `proxyUrl` 字段或改为 `"proxyUrl": ""` 再重启即直连，不会继承 `HTTP_PROXY` / `ALL_PROXY`。

手动升级脚本支持 `--upgrade --proxy URL` 更改代理，或 `--upgrade --no-proxy` 保存为直连；多面板宿主机请同时指定 `--panel URL`（例如 `--upgrade --panel 'https://panel-b.example.com' --proxy 'socks5h://127.0.0.1:1080'`）以仅更新目标槽位。修改代理只重启目标 Agent，不主动重启独立转发进程。
