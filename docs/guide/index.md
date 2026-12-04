# 文档目录

JustForward 是一款基于 Cloudflare Kumo UI 打造的轻量端口转发与加密隧道管理面板，通过 Go Agent 管理 Linux 主机上的转发资源、业务规则、用户权限、流量和延迟。各组件当前版本见 [版本与文档更新](./releases.md)。

## 第一次使用

[部署前准备](./preparation.md) → [选择部署方式](./deploy-panel.md) → [首次初始化](./first-setup.md) → [安装 Agent](./agent.md) → [创建隧道或端口转发](./tunnels.md) → [添加规则](./rules.md)。

只想先跑通一条规则，直接看 [快速开始](./quick-start.md)。

## 按需求查找

| 你要做什么 | 从这里开始 |
| --- | --- |
| 全新安装 | [快速开始](./quick-start.md) → [首次初始化](./first-setup.md) |
| 了解页面与常用操作 | [界面与常用操作](./interface.md) |
| 规则不通、流量不更新、探测异常 | [故障排查](./troubleshooting.md)、[流量和延迟](./traffic-latency.md) |
| 设置单规则额度或用户权限 | [转发规则](./rules.md) |
| 升级与备份恢复 | [升级与备份](./upgrade-backup.md) |
| 重置管理员密码 | [管理员账号恢复](./account-recovery.md) |
| Agent 使用 SOCKS / HTTP 代理 | [安装、运行与升级代理](./agent-proxy-manager.md) |
| 查看流量趋势与排行 | [运维看板](./operations.md) |

## 面板部署与配置

| 文档 | 内容 |
| --- | --- |
| [部署总览](./deploy-panel.md) | Docker Compose 正式部署与本地开发模式说明 |
| [Docker 部署](./deploy-docker.md) | Docker Compose 部署、端口映射、./data 持久化与日常管理 |
| [数据库配置](./database.md) | SQLite / MySQL / PostgreSQL、容器网络和连接故障 |
| [HTTPS 与反向代理](./reverse-proxy.md) | 证书、SSE、可信代理和缓存 |
| [环境变量](./env-vars.md) | 容器内置默认参数与可选高级环境变量参考 |
| [首次初始化](./first-setup.md) | 语言、数据库、管理员、公开地址与 Token |

## Agent、隧道与转发

| 文档 | 内容 |
| --- | --- |
| [安装 Agent](./agent.md) | 每主机独立 Token、安装与升级 |
| [Agent 代理](./agent-proxy-manager.md) | SOCKS / HTTP 安装、运行与升级 |
| [主机监控](./hosts.md) | 主机状态、端口限制及资源监控 |
| [隧道管理](./tunnels.md) | 隧道转发（GOST / Realm 多入口/多出口）与端口转发（iptables / nftables / Realm / socat / GOST） |
| [转发规则](./rules.md) | TCP+UDP 默认协议、多行远程地址、端口自动分配与单规则限额 |
| [流量和延迟](./traffic-latency.md) | 用量、探测、自测和图表 |
| [PROXY Protocol](./proxy-protocol.md) | 传递客户端地址及兼容条件 |

## 运维与排障

| 文档 | 内容 |
| --- | --- |
| [运维看板](./operations.md) | 流量趋势与用户/主机/规则/资源排行 |
| [安装目录、数据与日志](./paths-logs.md) | Docker 容器、数据卷、Agent 路径和诊断信息 |
| [管理员账号恢复](./account-recovery.md) | 容器内交互式密码重置与账号解封 |
| [升级与备份](./upgrade-backup.md) | 加密与无密码备份导出/恢复、升级操作 |
| [版本与文档更新](./releases.md) | 组件版本与构建状态 |
| [常见问题排查](./troubleshooting.md) | 从面板、Agent 到规则和隧道逐层定位 |
| [卸载与数据保留](./uninstall.md) | 卸载范围与不可逆数据删除 |

## 开发参考

- [本地开发](./development.md)：隔离 SQLite 数据、自动登录和验证命令。
- [架构参考](../ARCHITECTURE_CN.md)：项目模块与数据流。
