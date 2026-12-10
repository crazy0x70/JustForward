# Docker 部署

面板主控端统一采用 **Docker Compose** 部署，无需 `.env` 文件，也无需额外面板安装脚本。容器内部已固化运行参数并**默认启用双端口分离监听**（`NODE_ENV=production`、Web 管理端口 `54321`、Agent 通信端口 `54322`、数据目录 `/data` 与 SQLite 路径 `/data/justforward.db`），只需设置宿主机端口映射并挂载同级 `./data` 目录即可。

## 快速部署

确保服务器已安装 Docker Engine 与 Docker Compose 插件后执行：

~~~bash
mkdir -p justforward && cd justforward
curl -fsSLO https://raw.githubusercontent.com/crazy0x70/JustForward/main/docker-compose.yml
docker compose up -d
docker compose logs --tail 100 justforward
~~~

也可以直接在部署目录创建 `docker-compose.yml`：

~~~yaml
name: justforward

services:
  justforward:
    image: ghcr.io/crazy0x70/justforward:latest
    container_name: justforward-panel
    restart: unless-stopped
    extra_hosts:
      - "host.docker.internal:host-gateway"
    ports:
      - "54321:54321"  # Web panel UI & admin API
      - "54322:54322"  # Agent communication API
    volumes:
      - ./data:/data
    logging:
      driver: local
      options:
        max-size: "20m"
        max-file: "3"
~~~

部署完成后访问 `http://服务器IP:54321`，使用默认账号密码 `JustForward` / `JustForward` 登录并按提示强制修改默认密码（账号名可改可不改）。界面语言自动跟随浏览器设置，右上角可随时在中英文之间切换。

> 生产环境建议将 `image` 固定为已发布且构建完成的版本标签（例如 `ghcr.io/crazy0x70/justforward:v0.0.1`），中国大陆主机可将 `image` 替换为 CNB 国内镜像 `docker.cnb.cool/crazy0x70/justforward:latest`（同样支持 `linux/amd64` / `linux/arm64` 及后台免 `docker.sock` 热升级）；同时建议在宿主机启用 `systemd-timesyncd` 或 `chrony` 保持系统时钟同步（Docker 容器与宿主机共享时钟，不要为校时给容器加 `privileged` 或 `SYS_TIME`）。

## 双端口隔离与映射说明

容器默认同时启动两个相互隔离的 HTTP 监听端口，便于在 WAF、防火墙、安全组上针对管理后台与节点通信分别制定安全规则：

- **`54321`（Web 管理端口）**：仅提供前端页面与管理后台 `/api/trpc`、`/api/locale`、`/api/database-health`（访问 `/api/agent/*`、`/api/sync`、`/api/stream` 返回 `404`）。可放心套用 WAF 人机质询、管理员 IP 白名单或 VPN 内网限制。
- **`54322`（Agent 通信端口）**：仅提供 HMAC+AES-256-CTR 加密签名的 `/api/agent/*`、`/api/sync`、`/api/stream` 与 `/api/database-health`（访问网页与后台 `/api/trpc` 返回 `404`）。可在防火墙仅放行节点 IP 或套用纯 API / SSE 防护策略，绝不暴露管理登录面。
- **自定义宿主机端口**：只需修改 `ports` 冒号左侧宿主机端口（例如 `"8080:54321"` 与 `"8081:54322"`），右侧 `:54321` / `:54322` 固定不变，修改后执行 `docker compose up -d` 重建容器即可。若修改了 `54322` 左侧宿主机端口或启用了反代域名，请登录面板前往「系统设置 → 面板后端地址」填写 Agent 实际可达的地址（如 `http://服务器IP:8081` 或 `https://agent.example.com`）。

## 持久化数据与数据库

| 项目 | 默认位置 |
| --- | --- |
| 宿主机部署目录 | 存放 `docker-compose.yml` 的任意目录（例如 `./justforward`） |
| 宿主机持久化数据目录 | `./data`（映射至容器 `/data`） |
| Compose 配置 | `./docker-compose.yml` |
| 容器程序 | `/app` |
| SQLite 文件 | `./data/justforward.db`（容器内 `/data/justforward.db`） |
| 外部数据库连接配置 | `./data/database.json`（容器内 `/data/database.json`，在后台切换数据库时自动写入） |
| 内部会话签名密钥 | `./data/jwt.secret`（首次启动自动生成，权限 `0600`） |
| 面板结构化日志 | `./data/logs/panel.jsonl`（容器内 `/data/logs/panel.jsonl`） |

如需使用外部 MySQL（8.0.13+）或 PostgreSQL（12+），推荐直接以默认 SQLite 启动后，进入后台「系统设置 → 备份恢复 → 数据库在线切换」在线测试并一键迁移（配置自动持久化保存在 `./data/database.json`）。详见 [数据库配置](./database.md)。

可通过以下命令确认容器实际挂载目录：

~~~bash
docker inspect justforward-panel --format '{{range .Mounts}}{{println .Type .Source .Destination}}{{end}}'
~~~

> 正常情况下应看到 `bind <宿主机./data绝对路径> /data`。在后台切换 SQLite 文件路径时请始终保持在 `/data/` 目录下（切勿写到 `/app/` 或挂载到 `/app/data`），且不要在 `docker-compose.yml` 中注入旧版数据库环境变量覆盖 `./data/database.json`。若宿主机此前安装过旧版面板托管服务，请先确认宿主机没有残留 `systemd` 单元、定时器或定时任务自动覆写 `docker-compose.yml`。

### 非 root 运行与内置健康检查

- 面板容器启动入口会自动修复 `/data` 属主，再通过 `setpriv` 降权为非 root 用户 `justforward`（`10001:10001`）运行 Node 进程，挂载宿主机 `./data` 目录时会自动处理权限。
- 镜像内置 Docker `HEALTHCHECK`，每 30 秒通过本机回环同时探测 `54321` 与 `54322` 的 `/api/database-health?probe=container`（绕过代理环境变量）：双监听与数据库均正常时返回 `200`，数据库不可用时返回 `503`。
- 会话签名密钥在容器首次启动时自动随机生成并持久化在 `./data/jwt.secret`（权限 `0600`），无需手动配置；升级时保持 `./data` 目录不变即可保留所有登录态与数据。

## 日常管理与升级

在 `docker-compose.yml` 所在目录执行：

~~~bash
# 查看状态与日志
docker compose ps
docker compose logs -f --tail 300

# 升级到最新镜像（建议先备份 ./data）
docker compose pull && docker compose up -d

# 重启容器
docker compose restart
~~~

`docker compose restart` 只重启已有容器，修改 `docker-compose.yml` 后请执行 `docker compose up -d` 重建容器。完整备份与升级流程见 [升级与备份](./upgrade-backup.md)。

## 下一步

完成 [首次登录与基础配置](./first-setup.md)，配置 [HTTPS](./reverse-proxy.md)。需要找文件、查看日志、恢复管理员或卸载时，分别参考 [目录与日志](./paths-logs.md)、[账号恢复](./account-recovery.md) 与 [卸载说明](./uninstall.md)。
