# 安装目录、数据与日志

下列是默认路径。若安装时改过目录、容器名、Compose 项目名或环境变量，应以实际配置为准。

## 面板目录（Docker）

| 用途 | 默认位置 |
| --- | --- |
| 宿主机部署目录 | 存放 `docker-compose.yml` 的目录 |
| 宿主机持久化数据目录 | `./data`（映射至容器 `/data`） |
| Compose 配置 | `./docker-compose.yml` |
| 容器程序目录 | `/app` |
| 数据库连接配置 | `./data/database.json`（容器内 `/data/database.json`） |
| SQLite 数据库 | `./data/justforward.db`（容器内 `/data/justforward.db`） |
| 内部会话签名密钥 | `./data/jwt.secret`（容器首次启动自动随机生成，无需手动配置） |
| 旧 MySQL 配置兼容路径 | `./data/mysql.json`（容器内 `/data/mysql.json`） |

实际挂载查询：

~~~bash
docker inspect justforward-panel --format '{{range .Mounts}}{{println .Type .Source .Destination}}{{end}}'
~~~

## 面板日志

容器标准输出：

~~~bash
docker logs --tail 300 justforward-panel
~~~

当天结构化日志为 `panel.jsonl`，跨天后归档为 `panel.YYYY-MM-DD.jsonl`。按面板运行环境时区保留今天、昨天、前天，每天一个文件，启动时及每日零点自动清理过期归档。网页日志、分页、筛选和导出同时覆盖保留的三天。目录按以下顺序确定：

1. 配置了 `JUSTFORWARD_LOG_DIR` 时使用该目录。
2. 非 Windows 且 `/data` 存在时使用 `/data/logs`。
3. 其他情况（例如本地源码开发）使用进程工作目录下的 `data/logs`。

因此 Docker 容器内通常为 `/data/logs/panel.jsonl`（可通过 `JUSTFORWARD_LOG_DIR` 固定自定义位置）：

~~~bash
docker exec justforward-panel tail -n 300 /data/logs/panel.jsonl
~~~

页面可打开时，也可从「系统设置 → 面板日志」按时间、级别筛选并导出。

## Agent 路径

| 用途 | 主槽位路径（Primary Slot） | 多面板命名槽位路径（Named Slot，`<key>` 为规范化 `panelUrl` 的 12 位哈希） |
| --- | --- | --- |
| 通讯配置 | `/etc/justforward/agent/config.json` | `/etc/justforward/instances/<key>/agent/config.json` |
| 主日志（含在线自升级记录） | `/var/log/justforward-agent/agent-go.log` | `/var/log/justforward-agent-<key>/agent-go.log` |
| 持久化状态 | `/var/lib/justforward-agent/` | `/var/lib/justforward-agent-<key>/` |
| 临时运行态 | `/run/justforward-agent/` | `/run/justforward-agent-<key>/` |
| Agent 与加固 GOST 运行时 | `/usr/local/bin/justforward-agent`、`/usr/local/bin/justforward-runtime` | `/usr/local/lib/justforward/<key>/justforward-agent`、`.../justforward-runtime` |
| 服务名 | `justforward-agent` | `justforward-agent-<key>` |
| Realm 运行时（共享） | `/usr/local/bin/realm` | `/usr/local/bin/realm` |

~~~bash
tail -n 300 /var/log/justforward-agent/agent-go.log
journalctl -u justforward-agent -n 300 --no-pager
~~~

Agent 当天主日志保持为 `agent-go.log`，跨天归档为 `agent-go.YYYY-MM-DD.log`，按 Agent 运行环境时区保留今天、昨天、前天，后台自动清理过期归档，即使没有新日志也会检查。已有的单文件及目录体积保护仍生效，高频日志达到上限时可能提前裁剪；运行时独立日志继续受大小和时长限制。

三天策略针对 JustForward 自己管理的日志文件。Docker `logs`、Agent 所在宿主机的 systemd journal 等系统输出由部署环境单独管理，不会由应用删除；需要按对应的 Docker/journald/logrotate 配置限制占用。

临时运行态和监听配置由 Agent 管理，不要把编辑 `/run` 中的生成文件当成持久化设置。

代理配置保存在 Agent 的 `config.json` 中，代理 URL 可能包含密码。管理目录包含缓存脚本和元数据，权限由安装器限制；不要将其当作可以随意清空的临时目录。

## 排障时提供什么

提供面板/Agent 版本、部署方式、故障时间与时区、受影响资源 ID、操作步骤，以及故障前后的相关日志。数据库异常同时查看数据库自身日志；面板高负载同时检查宿主机和容器资源：

~~~bash
docker stats --no-stream justforward-panel
free -h
df -h
~~~

开发环境路径见 [本地开发](./development.md)。备份和恢复见 [升级与备份](./upgrade-backup.md)。

分享前隐藏密码、Token、私钥、数据库连接串、Cookie 和迁移凭据；不要公开完整 `.env`、`database.json` 或容器环境输出。详细日志仅在排障期间按需开启。
