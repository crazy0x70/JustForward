# 环境变量参考

JustForward Docker 镜像已将所有常规运行参数直接固化在容器内并默认启用双端口隔离（`NODE_ENV=production`、Web 管理端口 `54321`、Agent 通信端口 `54322`、SQLite 路径 `/data/justforward.db`、数据库配置 `/data/database.json`、内部会话密钥 `/data/jwt.secret` 与日志目录 `/data/logs`）。

**常规 Docker Compose 部署不需要配置任何 `environment:`**，只需在 `docker-compose.yml` 中设置 `ports` 宿主机映射与 `./data:/data` 挂载；系统设置、面板后端地址、人机验证与数据库切换均可在面板网页后台完成并自动持久化到 `./data`。

本页仅作为进阶排障或特殊环境下的可选环境变量参考。

## 修改后如何生效

如确需在 `docker-compose.yml` 的 `services.justforward.environment` 中添加高级环境变量，保存后在 `docker-compose.yml` 所在目录执行：

~~~bash
docker compose up -d --force-recreate justforward
~~~

仅执行 `docker restart` 不会更新容器环境变量。

## 容器内置默认参数（通常无需覆盖）

| 变量 | 容器内默认值 | 说明 |
| --- | --- | --- |
| `NODE_ENV` | `production` | 运行模式，镜像已固定为 `production`。 |
| `PORT` | `54321` | 容器内 Web 管理端口（仅提供前端与管理后台 `/api/trpc`，屏蔽 `/api/agent/*`）。改对外访问端口只需改 `ports` 左侧宿主机端口（如 `"8080:54321"`）。 |
| `BACKEND_PORT` | `54322` | 容器内 Agent 节点通信专用端口（仅提供加密 `/api/agent/*` 接口，屏蔽网页与管理后台）。改对外端口只需改 `ports` 左侧宿主机端口（如 `"8081:54322"`）并在后台设置面板后端地址；仅在特殊测试场景设为 `0` 时退回单端口共用模式。 |
| `JUSTFORWARD_PORT_MANAGEMENT` | `docker` | 标识 Docker 容器运行模式，镜像已内置。 |
| `DATABASE_CONFIG_PATH` / `DB_CONFIG_PATH` | `/data/database.json` | 面板持久化数据库连接配置的位置（对应宿主机 `./data/database.json`）。 |
| `SQLITE_PATH` | `/data/justforward.db` | SQLite 数据文件路径（对应宿主机 `./data/justforward.db`）。 |

::: tip 默认管理员密码与重置
全新部署首次启动会自动创建默认管理员 `JustForward` / `JustForward`，首次登录强制修改密码。`ADMIN_PASSWORD` 不是有效配置；如忘记密码，请使用 [管理员账号恢复](./account-recovery.md) 的容器内重置命令，不要通过环境变量重置。
:::

::: tip 反向代理与会话密钥
- 会话签名密钥由面板容器首次启动自动随机生成并持久化在 `./data/jwt.secret`（权限 `0600`），无需手动配置。
- 反向代理由前置反代工具（Nginx / Caddy / 1Panel 等）按标准转发头处理，面板默认信任本机回环及私网 / Docker 网桥反代地址（`loopback, linklocal, uniquelocal`），无需额外配置。详见 [HTTPS 与反向代理](./reverse-proxy.md)。
:::

## 可选高级运行时变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `JUSTFORWARD_PUBLIC_PORT` | 空（自动从请求识别） | 可选，显式声明 Docker 宿主机对外 Web 端口。 |
| `JUSTFORWARD_PUBLIC_BACKEND_PORT` | 空 | 可选，显式声明 Docker 宿主机对外独立 Agent 端口（通常直接在后台「系统设置 → 面板后端地址」配置即可）。 |
| `JUSTFORWARD_PANEL_TIME_SYNC` | `true` | 启动并定期校准旧版 Agent 加密协议使用的面板时钟；不会修改宿主机系统时间（宿主机请自行配置 NTP / chrony）。 |
| `JUSTFORWARD_PANEL_TIME_SOURCES` | 内置多个 HTTPS 来源 | 可选，使用逗号分隔的可信 HTTPS 地址覆盖默认校时来源。 |
| `JUSTFORWARD_PANEL_TIME_ALLOW_SINGLE_SOURCE` | `false` | 是否允许仅一个 HTTPS 来源可用时校准；单源无法交叉验证，仅建议在可信内网场景开启。 |
| `JUSTFORWARD_UPGRADE_COMMAND` | 空 | 可选，自定义后台触发升级命令；为空时在 Docker 部署下默认启用内置 OCI 应用层热升级（免挂载 `docker.sock`）。 |
| `JUSTFORWARD_PANEL_RUNTIME_DIR` | `/data/.panel-runtime` | 可选，指定 Docker 在线热升级覆盖层的持久化目录。 |

## 可选外部数据库环境变量（推荐优先使用后台在线切换）

默认自动使用本地 SQLite（`./data/justforward.db`），登录后前往「系统设置 → 备份恢复 → 数据库在线切换」即可在线测试并一键迁移至 MySQL / PostgreSQL（自动持久化到 `./data/database.json`）。如需在首次启动前强制通过环境变量指定外部数据库，可使用以下变量：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `DATABASE_TYPE` / `DB_TYPE` | 空 | 可选，强制指定 `sqlite`、`mysql` 或 `postgresql`。设置后后台切换数据库不会在重启后生效，除非移除该变量。 |
| `MYSQL_URL` | 空 | MySQL 连接串，优先于分项配置。 |
| `MYSQL_HOST` / `MYSQL_PORT` / `MYSQL_USER` / `MYSQL_PASSWORD` / `MYSQL_DATABASE` / `MYSQL_SSL` | `3306` / `false` | MySQL 分项连接参数。Docker 内不要把宿主机数据库写成 `127.0.0.1`，请使用 `host.docker.internal` 或内网 IP。 |
| `POSTGRES_URL` / `POSTGRESQL_URL` / `PG_URL` | 空 | PostgreSQL 连接串，优先于分项配置。 |
| `POSTGRES_HOST` / `POSTGRES_PORT` / `POSTGRES_USER` / `POSTGRES_PASSWORD` / `POSTGRES_DATABASE` / `POSTGRES_SSL` | `5432` / `false` | PostgreSQL 分项连接参数。 |

## 数据库连接池与健康检查

MySQL 和 PostgreSQL 连接池由面板按主机数量自动管理（`16/24/32` 档位），无需手动配置连接数。健康检查参数仅在特殊高延迟网络下按需调整：

| 变量 | 默认值 | 范围 / 说明 |
| --- | --- | --- |
| `JUSTFORWARD_DB_HEALTH_INTERVAL_MS` | `15000` | 探测间隔，`5000`–`300000` 毫秒。 |
| `JUSTFORWARD_DB_HEALTH_TIMEOUT_MS` | `6000` | 独立连接建立和探测 SQL 各自的超时预算，`1000`–`60000` 毫秒。 |
| `JUSTFORWARD_DB_HEALTH_FAILURE_THRESHOLD` | `3` | 连续失败确认次数，`1`–`10`；`1` 表示首次失败立即判定。 |

## 自动下载源测速（GitHub / CNB）

面板更新检查、Docker 热升级镜像拉取、Agent 安装脚本与 Agent 在线自升级均会在各自所在主机自动测试 GitHub 与 CNB（`cnb.cool/crazy0x70/JustForward`）的延迟，优先从低延迟源下载并在失败时自动回退备用源，无需额外配置加速地址环境变量：

- 官方镜像仓库 `ghcr.io/crazy0x70/justforward` 与 `docker.cnb.cool/crazy0x70/justforward` 会根据面板测速结果自动择优与回退；若使用自定义私有仓库，通过 `JUSTFORWARD_IMAGE` 指定即可。
- 节点主机执行 `scripts/install-agent.sh` 时会自动探测 GitHub 与 CNB 延迟；如需在受限网络走代理，可使用 `--proxy` 参数或 `JUSTFORWARD_AGENT_PROXY`。

## Agent 安装脚本相关变量

以下变量在 Linux 转发节点执行 `scripts/install-agent.sh` 时可选使用：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `JUSTFORWARD_AGENT_RELEASE_VERSION` | 自动解析最新 Release | 指定 Agent 安装器下载资产所在的 GitHub Release 标签（等同 `--version vX.Y.Z`）。 |
| `JUSTFORWARD_AGENT_PROXY` | 未指定时读取 Agent 配置 | 安装器的显式代理覆盖，推荐使用 `--proxy URL` / `--no-proxy`。详见 [Agent 代理](./agent-proxy-manager.md)。 |
| `JUSTFORWARD_REALM_VERSION` | `2.9.6-justforward.1` | 加固 Realm 运行时版本（随 JustForward Release 一同发布 `realm-amd64` / `realm-arm64` 并通过 `SHA256SUMS` 校验）。 |
| `JUSTFORWARD_REALM_SHA256` | 自动从 Release `SHA256SUMS` 获取 | 可选，显式覆盖 `realm-<arch>` 资产的 64 位 SHA-256 校验值（也可按架构设置 `JUSTFORWARD_REALM_AMD64_SHA256` / `JUSTFORWARD_REALM_ARM64_SHA256`）。 |
| `JUSTFORWARD_CURL_CONNECT_TIMEOUT` | `15` | 下载连接超时时间（秒）。 |
| `JUSTFORWARD_CURL_LOW_SPEED_LIMIT` | `1024` | 下载低速判断阈值（字节/秒）。 |
| `JUSTFORWARD_CURL_LOW_SPEED_TIME` | `180` | 下载允许低速持续时间（秒）。 |

## 调试日志变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `JUSTFORWARD_VERBOSE_AGENT_EVENTS` | 空 | 开启更详细的 Agent 事件日志。 |
| `JUSTFORWARD_VERBOSE_AGENT_REPORTS` | 空 | 开启更详细的 Agent 上报日志。 |
| `JUSTFORWARD_LOG_DIR` | `/data/logs` | 指定面板日志文件目录。 |

排查完成后建议关闭详细调试日志，避免长期写入大量日志。
