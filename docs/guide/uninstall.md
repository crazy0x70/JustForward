# 卸载 JustForward

本页说明如何卸载面板和 Agent。卸载前请先确认是否需要备份数据库、配置和日志。

::: warning 先备份
卸载可能删除服务、程序目录、容器或数据卷。请先完成 [一致备份](./upgrade-backup.md)，再执行卸载。
:::

## 卸载前确认

只想暂停服务时请直接使用 `systemctl stop` 或 `docker stop`；不要用卸载代替停止、升级或重置密码。

建议先确认以下几点：

- 是否还需要保留用户、主机、隧道与转发规则数据。
- 是否还需要保留 Agent 主机上的转发规则。
- 是否使用 Docker 数据卷保存 SQLite 数据。
- 是否使用外部 MySQL / PostgreSQL。

如果只是暂时停用，不建议直接卸载，可以先停止服务：

```bash
# Docker 面板
docker stop justforward-panel

# Agent
systemctl stop justforward-agent
```

## 卸载面板（Docker Compose）

在 `docker-compose.yml` 所在目录先停止并移除容器（该操作会保留当前目录下的 `./data`）：

```bash
docker compose down
```

确认已备份且不再需要本地数据时，再手动删除 `./data` 与 `docker-compose.yml`：

```bash
rm -rf ./data docker-compose.yml
```

外部 MySQL / PostgreSQL 中的表和管理员账号不会被自动删除。检查是否还有残留容器或核对挂载路径：

```bash
docker ps -a | grep justforward
```

## 卸载 Agent

### 方式一：面板删除主机时自动彻底卸载（推荐，主机在线时）

当目标主机在面板中处于**在线**状态且已移除关联的隧道与转发规则依赖时，可直接在「主机监控」点击该主机的「删除」，并保持默认开启 **「同时彻底卸载远端主机上的 Agent」**：

- 确认删除后，面板会通知远端 Agent 自动清理**当前面板实例**所属的受管转发规则、防火墙表/规则注释与转发进程，禁用并移除该实例的系统服务单元，并删除该实例对应的配置、状态、日志及二进制文件后退出。若同一台服务器同时接入了其他 JustForward 面板实例（位于 `/etc/justforward/instances/<panelKey>/` 或主槽位），其他面板实例的服务、二进制、配置与业务流量将完整保留不受影响。
- 如果只是迁移主机、希望保留远端服务器上的 Agent 与配置，可在删除弹窗中关闭该开关，此时仅移除面板主机记录。

### 方式二：在服务器命令行手动卸载（适用于离线主机）

若主机已离线或已提前从面板移除记录，可登录 Agent 所在服务器零参数运行交互式管理菜单并选择 `6) 卸载 Agent`（多实例主机将自动编号列出各个面板槽位供精准选择单个或全部实例）：

```bash
curl -fsSL 'https://raw.githubusercontent.com/crazy0x70/JustForward/main/scripts/install-agent.sh' | sh
```

非交互 / 自动化参数示例：

```bash
# 单实例主机直接卸载
curl -fsSL 'https://raw.githubusercontent.com/crazy0x70/JustForward/main/scripts/install-agent.sh' | sh -s -- --uninstall

# 同机接入多个面板时，仅卸载指定面板对应的 Agent 实例
curl -fsSL 'https://raw.githubusercontent.com/crazy0x70/JustForward/main/scripts/install-agent.sh' | sh -s -- --uninstall --panel 'https://panel.example.com'

# 同机接入多个面板时，一次性卸载本机全部 Agent 实例
curl -fsSL 'https://raw.githubusercontent.com/crazy0x70/JustForward/main/scripts/install-agent.sh' | sh -s -- --uninstall --all
```

（`uninstall` 与 `--uninstall` 均可；当同机存在多个面板实例且未传 `--panel` 或 `--all` 时，安装器会列出已安装的面板地址并提示显式指定，避免误卸载其他面板节点。）

确认服务已停止并移除：

```bash
systemctl status justforward-agent
# 若为多面板命名实例（<panelKey> 为 12 位实例标识）：
systemctl list-units 'justforward-agent*'
```

::: tip 只是换面板？
如果只是更换面板服务器，请先通过 [备份恢复](./upgrade-backup.md) 导入数据，再更新 Agent 配置中的面板地址并重启服务。
:::

## 检查遗留文件

面板自动彻底卸载与一键卸载脚本默认都会移除 `/etc/justforward`、`/var/lib/justforward-agent`、`/var/log/justforward-agent` 及 `/usr/local/bin/justforward-agent`（含 `justforward-runtime`）。若卸载过程中遇到断电、断网或权限异常中断，可按需检查是否仍有残留：

**Agent 相关目录：**

```bash
# 配置文件
ls -la /etc/justforward/
# 运行时数据
ls -la /var/lib/justforward-agent/
# 日志
ls -la /var/log/justforward-agent/
```

保留这些目录可能用于恢复或分析日志。确实需要删除时，先逐项核实归属、完成备份，并确认没有其他业务依赖，不提供整段递归删除命令作为默认步骤。

**面板相关目录（Docker 部署）：**

```bash
# 查看当前部署目录下的 Compose 配置与 ./data 目录
ls -la docker-compose.yml ./data
```

需要删除 `./data` 时优先确认已完成备份，并核实当前目录路径后再操作。

## 清理转发规则

正常卸载 Agent 时会仅清理被卸载实例维护的转发规则、宿主机防火墙放行链（主槽位 `JF_INPUT` / 命名槽位 `JF_<KEY6>_IN` 与 `jf-hostfw-` 注释）及流量统计规则。如果怀疑仍有残留，可检查（多面板命名实例使用 `justforward_<key8>` 表名及 `jf-<key6>-` 注释前缀）：

```bash
nft list tables inet | grep justforward
nft -a list table inet justforward
iptables -t nat -S | grep -E 'jf-([0-9a-f]{6}-)?rule-'
ip6tables -t nat -S | grep -E 'jf-([0-9a-f]{6}-)?rule-'
iptables -t filter -S | grep -E 'JF_([0-9A-F]{6}_)?IN|jf-([0-9a-f]{6}-)?hostfw-'
```

存在残留时先核对每条规则的归属与业务依赖，再针对具体条目处理；不要把删除整张表作为通用清理步骤。

::: danger 谨慎操作
不要随意清空整台机器的 iptables 或 nftables 规则。服务器防火墙、Docker、面板和其他业务可能也依赖这些规则。只针对 JustForward 相关条目进行清理。
:::

## 保留数据后重新安装

如果你保留了数据库和配置，重新安装时注意：

- 面板后端地址要填写当前 Agent 可达的域名或 IP（直连默认为 Agent 通信端口 `54322`，Web 管理界面默认为 `54321`）。
- 如果使用 HTTPS 反代，公开地址也要写 `https://`。
- Agent 失联时，在 Agent 主机重新执行当前面板提供的安装或升级命令。
- 外部数据库地址要从面板运行环境能访问；Docker 环境不要把 `127.0.0.1` 当成宿主机数据库地址。
