# 部署前准备

## 面板服务器

面板服务器是运行 JustForward 后台与 Web 界面的机器。

| 项目 | 建议 |
| --- | --- |
| 系统 | Linux（Docker 镜像基于 `debian:stable-slim`，支持 `amd64` / `arm64`） |
| CPU | 1 核起步，推荐 2 核以上 |
| 内存 | 1 GB 起步，推荐 2 GB 以上 |
| 磁盘 | 10 GB 以上 |
| 端口 | 默认双端口分离监听：`54321`（Web 管理）与 `54322`（Agent 通信）；修改对外端口只需调整 `docker-compose.yml` 中 `ports` 左侧宿主机端口 |

如需通过域名与 HTTPS 访问面板，建议准备域名并配合 Nginx 或 Caddy 反向代理，详见 [反向代理与 HTTPS](./reverse-proxy.md)。

延迟历史最多保留 30 天，采样频率和主机/规则数量会影响数据库体积、备份时间及内存占用。正式部署保持单面板实例，定期验证备份恢复。

## 被管理服务器（Agent）

被管理服务器运行 JustForward Agent，负责接收结构化配置并执行端口转发、隧道转发、状态上报与链路测速。

要求：

- Linux 系统（`amd64` / `arm64`，支持 systemd、Alpine OpenRC 与 SysV）。
- 具备 root 权限，且可访问面板地址（域名或 IP + 端口）。
- 下载程序和依赖时需能访问 GitHub Releases 下载源（受限网络可使用面板 GitHub 下载加速或 [Agent 代理配置](./agent-proxy-manager.md)）。
- 如需 IPv6 转发，主机需具备可用的 IPv6 地址。
- 需同时在云厂商安全组和系统防火墙中放行业务入口端口及隧道承载端口。

Agent 相关路径：

| 路径 | 说明 |
| --- | --- |
| `/etc/justforward/agent/config.json` | Agent 配置文件 |
| `/var/log/justforward-agent/` | Agent 日志目录 |
| `/var/lib/justforward-agent/` | Agent 运行数据目录 |

## 端口规划

| 端口 | 用途 |
| --- | --- |
| `54321` | Web 管理面板默认监听端口（仅提供网页与 `/api/trpc`） |
| `54322` | Agent 通信专用端口（仅提供加密 `/api/agent/*` 接口） |
| `80` / `443` | 使用域名 + HTTPS 反向代理时使用 |
| 自定义入口端口 | 转发规则业务入口端口（按需规划，留空按序自动分配） |
| 隧道监听端口 | GOST / Realm 隧道出口承载端口 |

::: warning 注意
云厂商安全组、系统防火墙和面板内部端口策略都会影响连通性。转发不通时，请同时确认安全组和系统防火墙已放行对应端口。
:::
