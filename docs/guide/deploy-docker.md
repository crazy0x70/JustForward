# Docker 部署

## 快速启动

```bash
mkdir -p justforward && cd justforward
curl -fsSL https://raw.githubusercontent.com/crazy0x70/JustForward/main/docker-compose.yml -o docker-compose.yml
docker compose up -d
```

- 默认镜像：`ghcr.io/crazy0x70/justforward:latest`；中国大陆主机可直接拉取 CNB 配置 `curl -fsSL https://cnb.cool/crazy0x70/JustForward/-/git/raw/main/docker-compose.cnb.yml -o docker-compose.yml`（默认镜像 `docker.cnb.cool/crazy0x70/justforward:latest`，均支持 `amd64` / `arm64` 与免 `docker.sock` 热升级）。
- **双端口映射**：`"54321:54321"`（Web 管理）与 `"54322:54322"`（Agent 通信）。如需修改宿主机端口，仅改冒号左侧并在后台「系统设置 → 面板后端地址」填写 Agent 实际可达地址。

## 持久化目录与安全

| 宿主机路径 | 容器路径 | 说明 |
| --- | --- | --- |
| `./data` | `/data` | 必须使用 `bind` 挂载（含 `justforward.db`、`database.json`、`jwt.secret`、`logs/panel.jsonl`） |

- 容器入口自动修正 `/data` 权限并降权至非 root `justforward`（`10001:10001`）运行。
- 内置 `HEALTHCHECK` 每 30s 同时探测 `54321` 与 `54322` 的 `/api/database-health?probe=container`。
- 核对挂载（须为 `bind ... /data`）：
  ```bash
  docker inspect justforward-panel --format '{{range .Mounts}}{{println .Type .Source .Destination}}{{end}}'
  ```
- 日常运维：`docker compose ps`、`docker compose logs -f --tail 200`、`docker compose pull && docker compose up -d`。

下一步：[首次初始化](./first-setup.md)、[数据库配置](./database.md)、[HTTPS 与反向代理](./reverse-proxy.md)、[升级与备份](./upgrade-backup.md)。
