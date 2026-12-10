# 升级与备份

## 备份与恢复

- **面板导出**：进入「系统设置 → 备份恢复」，支持无密码或口令加密导出/导入配置备份。
- **宿主机文件备份**：定期备份 `./data`（SQLite 建议先停容器或使用 `.backup` 保证一致性；外部 MySQL / PostgreSQL 使用 `mysqldump` / `pg_dump`）。

## 面板升级（自动测速 GitHub / CNB）

面板更新检查与内置 OCI 热升级会自动探测 **GitHub**（`ghcr.io/crazy0x70/justforward`）与 **CNB**（`docker.cnb.cool/crazy0x70/justforward`）延迟，优先从低延迟源拉取并在失败时自动回退：

- **后台一键热升级**：在「系统设置 → 系统更新」触发免 `docker.sock` OCI 应用层热升级（持久化于 `/data/.panel-runtime`）。
- **Docker Compose 标准升级**：
  ```bash
  docker compose pull && docker compose up -d
  ```

## Agent 升级

可在面板「主机监控」批量触发在线自升级，或在节点执行 `sh ./install-agent.sh --upgrade [--panel URL | --all]`（保留现有配置与在途转发）。详见 [安装 Agent](./agent.md)。
