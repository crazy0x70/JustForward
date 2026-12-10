# 环境变量

## 面板核心变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` / `AGENT_PORT` | `54321` / `54322` | Web 管理口与 Agent 通信口 |
| `SQLITE_PATH` / `DATABASE_CONFIG_PATH` | `/data/justforward.db` / `/data/database.json` | SQLite 与外部数据库配置路径 |
| `JUSTFORWARD_LOG_DIR` | `/data/logs` | 面板日志目录 |
| `JUSTFORWARD_PANEL_RUNTIME_DIR` | `/data/.panel-runtime` | Docker 免 `docker.sock` 热升级覆盖目录 |
| `JUSTFORWARD_UPGRADE_COMMAND` | 空 | 自定义后台升级命令（留空使用内置 OCI 热升级） |
| `JUSTFORWARD_PANEL_TIME_SOURCES` | 内置多源 | 逗号分隔 HTTPS 校时来源；`JUSTFORWARD_PANEL_TIME_ALLOW_SINGLE_SOURCE=true` 允许单源 |

## 外部数据库与健康检查（可选，推荐优先后台在线切换）

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `DATABASE_TYPE` / `DB_TYPE` | 空 | 强制指定 `sqlite` / `mysql` / `postgresql`（会覆盖 `database.json`） |
| `MYSQL_URL` / `MYSQL_{HOST,PORT,USER,PASSWORD,DATABASE,SSL}` | `3306` / `false` | MySQL 连接串或分项参数 |
| `POSTGRES_URL` / `POSTGRES_{HOST,PORT,USER,PASSWORD,DATABASE,SSL}` | `5432` / `false` | PostgreSQL 连接串或分项参数 |
| `JUSTFORWARD_DB_HEALTH_{INTERVAL_MS,TIMEOUT_MS,FAILURE_THRESHOLD}` | `15000` / `6000` / `3` | 数据库健康探测间隔、超时与连续失败阈值 |

## 自动下载源测速（GitHub / CNB）

面板更新检查、Docker 热升级、Agent 安装脚本与自升级均自动测试 **GitHub** 与 **CNB**（`cnb.cool/crazy0x70/JustForward`）延迟并择优回退：
- 官方镜像 `ghcr.io/crazy0x70/justforward` 与 `docker.cnb.cool/crazy0x70/justforward` 自动择优切换；私有仓库可通过 `JUSTFORWARD_IMAGE` 指定。

## Agent 安装与调试变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `JUSTFORWARD_AGENT_RELEASE_VERSION` | 自动解析最新 | 等同 `--version vX.Y.Z` |
| `JUSTFORWARD_AGENT_PROXY` | 读取配置 | 安装/运行代理覆盖，见 [Agent 代理](./agent-proxy-manager.md) |
| `JUSTFORWARD_REALM_VERSION` / `JUSTFORWARD_REALM_SHA256` | `2.9.6-justforward.1` / 自动校验 | 加固 Realm 版本与可选 SHA-256 覆盖 |
| `JUSTFORWARD_CURL_{CONNECT_TIMEOUT,LOW_SPEED_LIMIT,LOW_SPEED_TIME}` | `15` / `1024` / `180` | 下载超时与低速判定 |
| `JUSTFORWARD_VERBOSE_AGENT_{EVENTS,REPORTS}` | 空 | 详细 Agent 事件/上报调试日志（排障后建议关闭） |
