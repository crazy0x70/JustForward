# 部署面板

本页是部署入口。面板主控端统一采用 Docker Compose 部署，再完成首次登录改密、公开地址设置与 Agent 接入。面板负责管理，实际业务转发由 Linux 主机上的 Agent 与转发运行时执行。

## 部署方式

| 方式 | 适用场景 | 下一步 |
| --- | --- | --- |
| Docker Compose（正式部署） | 所有生产与自托管环境，仅需 `docker-compose.yml` 与同级 `./data` 目录 | [Docker 部署](./deploy-docker.md) |
| 源码开发 | 修改代码、验证页面和接口；不用于公网生产 | [本地开发](./development.md) |

正式部署推荐单面板实例。数据库默认使用本地 SQLite（`./data/justforward.db`），也支持在线迁移切换至外部 MySQL（8.0.13+）或 PostgreSQL（12+）；使用外部数据库不会自动获得多副本部署能力。

文档对应当前源码，面板镜像同步发布至 `ghcr.io/crazy0x70/justforward` 与 `docker.cnb.cool/crazy0x70/justforward`（`linux/amd64` / `linux/arm64`）；Agent、加固 GOST（`gost-amd64` / `gost-arm64`）与加固 Realm（`realm-amd64` / `realm-arm64`）运行时二进制及 `SHA256SUMS`（共 7 项发布资产）同步发布在 GitHub Releases 与 CNB Releases，面板更新检查、节点安装与自升级会自动测试 GitHub / CNB 延迟择优下载并自动回退。

## 推荐顺序

1. 阅读 [部署前准备](./preparation.md)，规划端口、防火墙和数据库。
2. 按 [Docker 部署](./deploy-docker.md) 下载 `docker-compose.yml` 并执行 `docker compose up -d`。
3. 访问面板并完成 [首次登录与基础配置](./first-setup.md)（使用默认账号 `JustForward / JustForward` 登录并强制改密）。
4. 配置 [域名、HTTPS 和反向代理](./reverse-proxy.md)，填写 Agent 实际可访问的公开地址。
5. 在「主机监控」点击「添加主机」，复制专属命令并 [安装 Agent](./agent.md)。
6. 先创建链路资源，再 [创建转发规则](./rules.md)。

## 重置管理员密码

见 [管理员账号恢复](./account-recovery.md)。无需删除数据库，也不要通过重建数据目录来重置已有管理员。

## 配置域名和 HTTPS

见 [HTTPS 与反向代理](./reverse-proxy.md)。必须完整转发 API 和 SSE，不缓存 Agent 认证、报告与事件流。

## 首次进入面板

见 [首次登录与基础配置](./first-setup.md)。复用已有数据库时使用原管理员账号，不会因重建容器自动生成新管理员。

## 配置与运维索引

- [Agent SOCKS / HTTP 代理安装、运行和升级](./agent-proxy-manager.md)
- [数据库配置与连接排查](./database.md)
- [环境变量及生效方式](./env-vars.md)
- [安装目录、数据与日志](./paths-logs.md)
- [升级与备份](./upgrade-backup.md)
- [卸载与数据保留](./uninstall.md)
