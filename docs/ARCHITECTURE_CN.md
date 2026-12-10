# JustForward 架构说明

本文面向开发与排障，说明当前代码结构、数据流和运行边界。

## 系统组成

JustForward 由四部分组成：

- Web 面板：React + Vite（Cloudflare Kumo UI），负责管理界面和数据展示。
- 面板服务端：Express + tRPC，默认采用双端口分离监听（`54321` 仅服务 Web UI 与 `/api/trpc`，`54322` 仅服务加密 `/api/agent/*` 接口，便于 WAF 与防火墙按端口独立防护）。
- Agent：Go 程序，运行在受控 Linux 主机上，负责转发运行时、主机指标、探测、流量计数和升级。
- 发布与安装脚本：构建并安装面板、Agent 和可选运行组件。

简化数据流：

```text
Browser -> tRPC / HTTP -> Panel Server -> SQLite / MySQL / PostgreSQL
Panel Server -> SSE event -> Agent wakes immediately
Agent -> heartbeat -> desired state / actions
Agent -> status / traffic / latency / self-test reports
Agent -> iptables / nftables / realm / socat / gost (justforward-runtime)
```

## 数据库

JustForward 支持 SQLite、MySQL 和 PostgreSQL：

- `server/dbRuntime.ts` 读取数据库配置，创建对应连接或连接池，并初始化 Drizzle。
- `server/dbCompat.ts` 统一标识符、布尔值、时间、分页和统计表达式的方言差异。
- `server/dbSchema.ts` 创建缺失表、列和索引。
- `server/db.ts` 负责启动初始化、默认管理员（`JustForward / JustForward`，`mustChangePassword = true`）自动创建、一次性 backfill 和仓储 facade。
- `server/databaseSwitch.ts` 与 `server/migration.ts` 处理数据库切换和面板迁移。

全新空数据库启动时会自动建表并创建默认管理员 `JustForward / JustForward`，首次登录受 `mustChangePassword` 约束强制修改默认密码后才放行受保护接口；连接已有管理员的数据库时不会再次创建管理员。

数据库约定：

- 时间字段以 Unix epoch 秒保存，应用层映射为 `Date`。
- 流量以字节为单位。
- 原始 SQL 必须通过 `dbCompat` 处理数据库方言差异。
- 启动 backfill 使用设置标记保证幂等，不应在每次启动重复扫描全部历史数据。
- SQLite 文件、MySQL 实例和 PostgreSQL 实例分别由部署方备份。

## 请求与加载

列表页面采用服务端分页，避免一次读取和序列化完整数据集：

- 常规列表使用 `COUNT + LIMIT/OFFSET`，筛选条件在数据库执行。
- 地图等需要逐步扩展的数据使用游标分批加载。
- 下拉选择器使用轻量 options 接口，不返回证书、密钥或完整配置。
- 实时状态、流量和性能数据只补充当前页。
- 编辑、自测、批量导出等操作在用户触发时读取完整对象或完整筛选结果。

分页 DTO 和页码边界逻辑位于 `shared/pagination.ts`。Repository 负责筛选、计数和分页，Router 负责鉴权与输入校验，前端不再对完整集合做分页切片。

## 服务端目录

| 路径 | 职责 |
| --- | --- |
| `client/src` | 页面、布局、UI 组件和 tRPC client |
| `server/index.ts` | Express 启动、静态资源和路由挂载 |
| `server/routers.ts` | tRPC 根路由组合 |
| `server/routers/*` | 鉴权、输入校验和业务入口 |
| `server/repositories/*` | 数据查询、聚合和持久化 |
| `server/services/*` | 跨仓储业务流程 |
| `server/agentRoutes.ts` | Agent HTTP API 组合入口 |
| `server/agentHeartbeatRoute.ts` | Agent 心跳、期望状态和动作生成 |
| `server/agentReportRoutes.ts` | Agent 状态、流量和探测上报 |
| `server/agentEvents.ts` | Agent SSE 唤醒和升级事件 |
| `server/agentActionCommands.ts` | 端口转发与隧道结构化配置同步 |
| `server/scheduler.ts` | 流量、探测和历史清理任务 |
| `drizzle/schema.ts` | Drizzle 类型化 schema |
| `shared/*` | 前后端共用类型和纯函数 |

## Agent 通信

Agent 使用一次性挑战认证与端到端加密信封（`server/agentCrypto.ts`），SSE 用于立即唤醒，心跳负责取得期望状态和动作；不提供远程任意命令或 SSH 执行通道。

主要接口由 `server/agentRoutes.ts` 及其子路由注册：

- 注册与心跳。
- SSE 事件连接。
- 规则和隧道运行状态。
- 流量与累计计数。
- 规则和隧道延迟探测。
- 链路自测与测速。
- Agent 安装脚本与结构化升级指令（安装脚本统一源自 `scripts/install-agent.sh`，编译期内联至服务端产物；Agent、加固 GOST `gost-amd64`/`gost-arm64` 与加固 Realm `realm-amd64`/`realm-arm64` 运行时二进制及 `SHA256SUMS` 同步发布至 GitHub Releases 与 CNB Releases，安装与自升级自动探测双源延迟并按 `SHA256SUMS` 校验，失败自动回退）。

SSE 不是唯一正确性来源。连接中断时，周期心跳仍会收敛期望状态；面板重启、Agent 重启或动作失败后，期望状态对账会补发缺失配置。

## 并发模型

规则和探测数量较大时，不能由一个全局串行队列处理：

- 同一主机、端口或资源的冲突动作保持顺序，避免旧动作覆盖新配置。
- 不同资源通过有限并发 worker 执行，避免单个慢任务阻塞全局。
- 心跳使用合并和互斥控制，避免同一 Agent 重复构建期望状态。
- 状态、流量和延迟上报按资源键有序，不同资源并行落库。
- Agent 共享运行时先完成同步，再并行处理可独立的端口动作。
- 每个动作携带版本、时间或资源身份，迟到结果不能覆盖较新的期望状态。

增加并发时必须保留同资源顺序和全局上限；直接无上限启动 goroutine 或 Promise 会把排队问题转成 CPU、文件描述符或数据库连接耗尽。

Web 转发规则的批量写入单独采用受限内存队列（`server/ruleTaskQueue.ts`），一次执行一项、不同任务轮转，削平集中写入峰值；它不接管 Agent 心跳、上报及部署 worker。任务只保留用户 ID / 会话 ID，执行前重新鉴权并复用原 CRUD 权限、库存及审计路径，不缓存权限或重放结果不明的写入。每用户最多 3 个未完成任务，全局最多 100 个任务、20,000 项及 8 MiB 待执行载荷，单次最多 5,000 项 / 2 MiB；完成结果最多保留 15 分钟。进程重启不恢复未执行任务，前端通过实例 ID 和任务 ID 识别丢失状态，提示核对而不是自动重新提交。此队列不是多实例共享的持久队列；多进程部署需会话粘滞，或另外实现共享任务存储。

### 展示查询缓存

- `server/displayQueryCache.ts` 为规则列表/汇总、主机列表/状态/指标、链路流量提供进程内短缓存。同键并发请求只执行一次加载，按用户、角色、查询范围和筛选条件隔离。
- 列表缓存 2 秒、不返回过期列表；非关键指标缓存 2 秒，随后最多 8 秒可先返回旧值并合并后台刷新。主机物理指标可在已授权查看者之间复用，授权检查仍在每次请求中执行。
- 修改前后清理受影响用户及管理员展示缓存，管理员修改清理全部展示缓存；切换数据库时清空。失效前启动的查询不能回填旧缓存。`hosts.watchMetrics` 仅续订指标订阅，不清理缓存。
- 新展示缓存最多 2,000 键、24 MiB 序列化数据；该值不是 Node.js 进程内存上限。首页/运维汇总保留原有独立缓存和后台刷新频率。
- 上述展示加载与首页/运维汇总共享 8 个加载槽，最多排队 64 项、排队最多 1.5 秒，超限返回“服务繁忙，请稍后重试”。限制的是加载任务，不是全站 HTTP 请求数或数据库连接数；已经执行的 SQL 不会因排队超时而提前释放槽位。
- 用户与有效会话通过一次联合查询读取，鉴权读取独立限制为 8 个并发、256 项排队、最长等待 2 秒。只限制积压，不缓存鉴权结果；数据库繁忙或查询失败不清除登录凭证，也不跳过鉴权。主要实时页面轮询失败后退避至 5/10/20/30 秒，成功后恢复原间隔。
- 主机指标、流量与指标订阅批量读取主机及权限，避免对每台可见主机重复查库；每次请求实时检查权限，不缓存权限。
- 鉴权、禁用/注销、授权判定及流量限制执行不使用这些展示缓存。优化不依赖数据库方言，SQLite、MySQL、PostgreSQL 均适用。

## Agent 运行时

Agent 主流程：

1. 读取 `/etc/justforward/agent/config.json`。
2. 注册并建立 SSE 连接。
3. 通过心跳取得完整或增量期望状态。
4. 对共享 GOST（`justforward-runtime`）与 Realm 运行时进行对账。
5. 执行结构化端口转发与隧道动作（`iptables` / `nftables` / `realm` / `socat` / `gost`）。
6. 上报监听状态、流量、延迟、自测和主机指标。

主要文件：

| 路径 | 内容 |
| --- | --- |
| `agent/main.go` | Agent 主程序、动作调度和运行态对账 |
| `agent/actions.go` | 动作执行与并发阶段 |
| `agent/metrics.go` | 流量、延迟和主机指标 |
| `agent/port_forward_runtime.go` | 端口转发与 Realm/Socat/内核 NAT 运行时 |
| `agent/gost_additive_sync.go` | GOST 共享运行时增量同步 |
| `agent/host_firewall.go` | 宿主机防火墙（UFW/firewalld/iptables/nftables）槽位级自动放行与回收 |
| `agent/instance_context.go` | 多面板同机隔离槽位布局与命名空间映射 |

持久状态主要位于 `/var/lib/justforward-agent`，日志默认位于 `/var/log/justforward-agent`。托管服务和配置使用 `/etc/justforward`、`justforward-*.service` 及独立运行时二进制。

## 兼容与迁移

面板和 Agent 的日常运行路径只读取当前格式，已经取消的旧格式由独立迁移工具一次性转换，不再长期保留旧解析分支。旧服务清理和数据库 schema backfill 属于升级可靠性或现行模型，不能仅凭名称带有 `legacy` 就删除。

跨版本迁移与跨库切换请先在后台导出备份（见 [升级和备份](./guide/upgrade-backup.md)）。

## 维护边界

- Router 不应重新实现 Repository 已有筛选和分页。
- 前端列表不应通过“先取全部再切页”规避分页接口。
- Agent 运行态判断必须区分配置已启用、进程已监听和健康探测可用。
- 新 backfill 需要幂等标记、失败日志和可重复执行策略。
