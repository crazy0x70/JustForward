# HTTPS 与反向代理

生产环境建议用独立域名和 HTTPS。JustForward **默认采用双端口分离架构**，便于在 WAF、防火墙和反向代理上为管理端和节点端分别施加不同的防护策略：

- **`127.0.0.1:54321`（Web 管理端口）**：仅提供前端页面与管理后台 `/api/trpc`（`/api/agent/*` 返回 `404`）。
- **`127.0.0.1:54322`（Agent 通信端口）**：仅提供加密签名的 `/api/agent/*`、`/api/sync`、`/api/stream` 与健康检查（网页与 `/api/trpc` 返回 `404`）。

## 登录人机验证

JustForward 仅支持管理员在后台创建账号，不开放公共注册。登录人机验证可在 **系统设置 → 系统配置 → 登录人机验证** 中选择并即时生效，无需重启：

- **内置可视化人机验证（Local）**：零外部依赖的自托管交互式验证码（随机切换滑块拼图、文字点选、旋转、图片拼接），支持刷新重试，适用于无外网环境或内网面板。
- **Cloudflare Turnstile**：在后台填写 Site Key 与 Secret Key 后启用，适合通过公网 HTTPS 访问的面板。

管理员可按需开启或关闭人机验证；开启后账号密码登录会执行对应校验。更换方式后旧页面可能需要刷新，服务端不会接受未选中的验证方式。停用人机验证不会影响密码校验和登录限流，公网面板建议保持开启。

以下示例适用于反向代理与面板位于**同一宿主机**（宿主机可通过 `127.0.0.1:54321` 和 `127.0.0.1:54322` 访问面板）。反代在容器中时需改为对应 Docker 服务名或宿主机可达地址。

## 方案一：双域名分离反代（推荐，最利于 WAF 分别防护）

为管理后台（`panel.example.com` -> `54321`）与节点通信（`agent.example.com` -> `54322`）分配两个子域名：
- `panel.example.com` 可开启严格 WAF、人机质询、管理员 IP 白名单或零信任认证；
- `agent.example.com` 仅放行加密 Agent API，关闭网页质询与响应缓冲，且完全不暴露后台登录页。

### Caddy（双域名）

~~~text
panel.example.com {
    reverse_proxy 127.0.0.1:54321
}

agent.example.com {
    reverse_proxy 127.0.0.1:54322 {
        flush_interval -1
    }
}
~~~

### Nginx（双域名）

~~~nginx
server {
    listen 443 ssl;
    server_name panel.example.com;

    ssl_certificate /path/to/fullchain.pem;
    ssl_certificate_key /path/to/privkey.pem;
    client_max_body_size 45m;

    location / {
        proxy_pass http://127.0.0.1:54321;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Connection "";
    }
}

server {
    listen 443 ssl;
    server_name agent.example.com;

    ssl_certificate /path/to/fullchain.pem;
    ssl_certificate_key /path/to/privkey.pem;
    client_max_body_size 45m;

    location / {
        proxy_pass http://127.0.0.1:54322;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Connection "";

        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }
}
~~~

完成反代后，在后台「系统设置 → 面板后端地址」填写 `https://agent.example.com`。

## 方案二：单域名按路径分流反代

若只使用一个域名 `panel.example.com`，请将 Agent 路径分流至 `127.0.0.1:54322`，其余网页与管理接口转发至 `127.0.0.1:54321`：

### Caddy（单域名）

~~~text
panel.example.com {
    @agent path /api/agent/* /api/sync /api/sync/* /api/stream /api/stream/*
    reverse_proxy @agent 127.0.0.1:54322 {
        flush_interval -1
    }
    reverse_proxy 127.0.0.1:54321
}
~~~

### Nginx（单域名）

~~~nginx
server {
    listen 80;
    server_name panel.example.com;
    return 301 https://$host$request_uri;
}

server {
    listen 443 ssl;
    server_name panel.example.com;

    ssl_certificate /path/to/fullchain.pem;
    ssl_certificate_key /path/to/privkey.pem;
    client_max_body_size 45m;

    location ~ ^/api/(agent|sync|stream)(/|$) {
        proxy_pass http://127.0.0.1:54322;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Connection "";

        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }

    location / {
        proxy_pass http://127.0.0.1:54321;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Connection "";
    }
}
~~~

完成反代后，在后台「系统设置 → 面板后端地址」填写 `https://panel.example.com`。

建议为反向代理设置适当的 `client_max_body_size`（如 `20m`–`45m`）以支持备份文件上传；已有站点或前置 CDN 也需允许相应请求体大小，避免返回 413。

## 可信代理

面板内置默认信任本机回环、链路本地及私网 / Docker 网桥地址（`loopback, linklocal, uniquelocal`），使同机或同容器网络下的 Nginx、Caddy、Traefik、1Panel 等反向代理无需额外配置环境变量即可正确传递 `X-Real-IP`、`X-Forwarded-For` 与 `X-Forwarded-Proto`。如果前置还有 CDN 或多层代理，请在前置反代（如 Nginx `set_real_ip_from` / `real_ip_header`）统一清洗并覆盖转发头，再转发给面板。

## Agent API、SSE 与缓存

Agent 端口（`54322`）及对应反代路径（`/api/agent/*`、`/api/sync`、`/api/stream`）必须满足：

- 不缓存认证挑战、心跳、报告和事件流。
- 不删除请求体、认证头或查询参数，不额外弹出网页人机验证。
- SSE 关闭响应缓冲并允许长连接；CDN 的连接上限仍可能触发重连。
- 不将 API 改写到首页，不用静态 SPA 回退覆盖 API 错误。

建议单面板副本；仅配置粘性路由不能解决所有挑战、登录和内存状态的一致性问题。

## 设置公开地址与验证

在「系统设置 → 系统配置」填写 Agent 实际可访问的面板后端地址（双域名填 `https://agent.example.com`，单域名填 `https://panel.example.com`，直连填 `http://服务器IP:54322`）。公开地址应对应根入口，不要加入 `/login` 等页面路径。

只改此项不会自动修复仍连接旧 URL 的离线 Agent，请先在各节点同步更新面板地址配置。验证登录、Agent 心跳与 SSE、备份恢复与链路自测，不要只确认首页能打开。

反代正常后，可在防火墙中屏蔽 `54321` 与 `54322` 的公网直连，只允许反代访问（操作前确认不会阻断仍在使用直连地址的 Agent）。
