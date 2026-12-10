# 升级和备份

## 升级前建议

先备份并查看 [GitHub Release](https://github.com/crazy0x70/JustForward/releases) 更新日志，确认面板与 Agent 的兼容要求。升级可能变更数据库结构，不要将“替换旧镜像”视为完整回退方案。

同时保存 `docker-compose.yml`、反代配置、TLS 证书与外部数据库连接配置。备份含密码和私钥，应限制读取并加密保存；备份完成后验证能够恢复。

### 面板备份导出与恢复

网页可用时，在「系统设置 → 备份恢复」导出面板备份。支持两种模式：

- **无密码明文备份**：密码留空即可导出/导入，适合离线本地快速迁移或内网保管。
- **加密备份**：设置自定义密码后采用 AES-256-GCM + scrypt 加密导出，导入时需输入对应密码。

请妥善保存备份文件及密码，应用导出不能替代外部反向代理配置与 TLS 证书的备份。

### `./data` 目录与 SQLite 备份

**不要在容器正在写入 SQLite 时仅拷贝单个 `justforward.db` 主文件而忽略 `-wal` / `-shm`**；WAL 中可能还有未合并的数据，导致备份不完整。

推荐在维护窗口短暂停止容器后，完整备份 `docker-compose.yml` 同级的 `./data` 目录：

~~~bash
backup_dir="$(mktemp -d /root/justforward-backup.XXXXXX)"
docker compose stop
cp -a ./data "$backup_dir/data"
cp -a ./docker-compose.yml "$backup_dir/docker-compose.yml"
docker compose start
~~~

外部 MySQL / PostgreSQL 的业务表不在 `./data` 目录中，需要单独备份数据库。

### 备份 MySQL

~~~bash
mysqldump --single-transaction -h 127.0.0.1 -u justforward -p justforward > justforward.sql
~~~

替换实际连接参数；使用新的文件名，避免覆盖旧备份。`--single-transaction` 适用于事务表，备份期间避免 DDL 变更。

### 备份 PostgreSQL

~~~bash
pg_dump -h 127.0.0.1 -U justforward -d justforward -Fc -f justforward.dump
~~~

使用与服务器兼容的 `pg_dump` 版本和新的文件名。不要将密码写进命令行。

## 面板升级（Docker Compose）

### 会话签名密钥说明

面板会话签名密钥由容器在首次启动时自动随机生成并持久化在 `./data/jwt.secret`（权限 `0600`），无需手动配置环境变量。升级时保持 `./data` 目录挂载不变即可保留所有登录态与数据。

### 面板后台在线升级（推荐）

Docker Compose 部署默认支持在面板后台直接完成升级，无需挂载 `docker.sock`：

1. 进入「系统设置 → 系统配置 → 版本升级」，点击 **「检查更新」**。
2. 检测到新版本后点击 **「升级」** 并确认，面板会在后台拉取对应版本镜像应用层并完成 SHA-256 校验，写入持久化目录 `./data/.panel-runtime` 后自动重启生效。

### 标准镜像升级（Docker Compose）

如需同时更新基础系统镜像或手动升级，在 `docker-compose.yml` 所在目录执行：

```bash
docker compose pull && docker compose up -d
```

若 `docker-compose.yml` 中固定了版本标签（例如 `ghcr.io/crazy0x70/justforward:v0.0.1`），先将标签改为目标版本再执行上述命令。

升级完成后可核对运行容器实际使用的镜像和程序版本：

```bash
docker inspect --format '{{.Config.Image}} {{.Image}} {{index .Config.Labels "org.opencontainers.image.version"}}' justforward-panel
docker exec justforward-panel node -p 'process.env.JUSTFORWARD_IMAGE_VERSION || require("/app/package.json").version'
```

### 自动选择下载源（GitHub / CNB 测速）

面板主机与各个 Agent 节点均会在本机自动测试访问 **GitHub** 与 **CNB（`cnb.cool/crazy0x70/JustForward`）** 的延迟，无需在后台手动配置下载加速地址：

- **面板版本检查与热升级**：面板服务器自动探测 GitHub 与 CNB 延迟，优先使用延迟更低的 Release 源及对应官方镜像仓库（`ghcr.io/crazy0x70/justforward` 或 `docker.cnb.cool/crazy0x70/justforward`），失败时自动回退至备用源。
- **Agent 安装命令与在线自升级**：面板生成的安装命令以及各节点运行的 `install-agent.sh` / Agent 自升级程序会在目标主机本地测速，自动选择延迟更低的源拉取 `SHA256SUMS` 与二进制并在校验失败或不可达时自动回退另一源。
- 如需修改 Compose 基础镜像源，直接将 `docker-compose.yml` 中的 `image` 改为 `docker.cnb.cool/crazy0x70/justforward:latest` 即可。

## Agent 升级

可以在面板中选择主机批量升级 Agent，也可以单独选择某台主机升级。面板触发的在线自升级会由 Agent 在本机自动测速选择 GitHub 或 CNB Releases 下载并按 `SHA256SUMS` 校验替换二进制（失败时自动回退备用源，同时沿用节点配置中的 `proxyUrl`）。

也可以在 Agent 主机零参数运行交互式管理菜单并选择 `2) 升级已安装的 Agent`（多实例主机可按编号选择单个或全部实例）：

```bash
curl -fsSL 'https://raw.githubusercontent.com/crazy0x70/JustForward/main/scripts/install-agent.sh' | sh
```

非交互 / 自动化参数示例：执行 `scripts/install-agent.sh --upgrade`（无需重复填写 Token），也支持 `--upgrade --proxy URL` / `--upgrade --no-proxy`，详见 [代理说明](./agent-proxy-manager.md)。

如果 Agent 因面板地址变化而失联，可登录 Agent 主机修改对应槽位 `config.json` 中的 `panelUrl` 并重启服务，或使用新面板提供的安装命令重新接入。

查看 Agent 日志：

```bash
tail -n 300 /var/log/justforward-agent/agent-go.log
journalctl -u justforward-agent -n 300 --no-pager
```

## 浏览器未保存已生成的加密备份

Safari 等浏览器可能在服务器已经完成加密导出后，因站点下载权限或浏览器策略阻止本地保存。这种情况不会导致服务器持续生成备份，也不需要重新开始导出：

1. 保持当前「系统设置 → 备份恢复」页面打开。
2. 允许该站点下载文件。
3. 点击页面中的「再次保存已生成备份」。

只有页面明确提示服务器导出失败时才重新导出。

## 更换服务器与跨库迁移

如需更换服务器，或在 SQLite / MySQL / PostgreSQL 之间切换，请在原面板「系统设置 → 备份恢复」中导出备份文件（支持留空无密码或密码加密），再在新面板的「系统设置 → 备份恢复」导入恢复。如需原地切换数据库后端，也可在「系统设置 → 备份恢复 → 数据库在线切换」中直接配置目标数据库并执行切换。

## 卸载

如果需要卸载面板或 Agent，请先确认是否需要保留数据库、配置和转发规则，再参考 [卸载 JustForward](./uninstall.md)。
