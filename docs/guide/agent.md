# 安装与维护 Agent

Agent 安装在负责转发的 Linux 主机上。安装后可在面板「主机监控」查看在线状态和检测结果。

## 交互式管理菜单与首次安装

在目标 Linux 主机以 root 零参数执行 `install-agent.sh`，会自动进入多实例感知的交互式管理菜单（默认自动测试 GitHub Releases 与 CNB Releases 延迟，择优下载 Agent、加固 GOST `gost-amd64`/`gost-arm64` 与加固 Realm `realm-amd64`/`realm-arm64` 二进制并按 `SHA256SUMS` 校验，失败时自动回退备用源，不依赖面板中转安装）：

```bash
curl -fsSL 'https://raw.githubusercontent.com/crazy0x70/JustForward/main/scripts/install-agent.sh' | sh
```

菜单会自动列出本机已安装的所有 JustForward Agent 实例及其状态，支持按编号执行：
1. **安装 / 接入面板节点**（引导输入面板地址、节点 Token、可选代理与版本，自动测速选择 GitHub / CNB 下载源）
2. **升级已安装的 Agent**（多实例主机可按编号选择单个实例或选择 `a` 升级全部）
3. **安装 / 补装转发组件**（编号选择 `gost`、`realm`、`nftables`、`iptables`、`socat`）
4. **启动 / 停止 / 重启 Agent 服务**（支持单实例或全部实例批量控制）
5. **查看 Agent 状态与最近日志**（展示服务状态与最近 50 行日志）
6. **卸载 Agent**（多实例主机可按编号精准卸载单个实例或全部卸载，并要求确认）

非交互 / 自动化参数示例（也可在面板进入「主机监控 → 添加主机」直接复制该主机的专属安装命令）：

```bash
curl -fsSL 'https://raw.githubusercontent.com/crazy0x70/JustForward/main/scripts/install-agent.sh' | \
  sh -s -- --panel 'https://panel.example.com' --token 'YOUR_AGENT_TOKEN'

# 中国大陆主机可直接从 CNB 拉取安装脚本（脚本内自动测试 GitHub / CNB 延迟并选择较快源）
curl -fsSL 'https://cnb.cool/crazy0x70/JustForward/-/git/raw/main/scripts/install-agent.sh' | \
  sh -s -- --panel 'https://panel.example.com' --token 'YOUR_AGENT_TOKEN'
```

首次安装需要 Linux 主机、root 权限，以及主机能够访问面板和下载源。Agent 不支持安装在 Windows 上。

安装后在主机列表确认状态为在线。若未上线，先检查面板地址和网络连通性，再查看 Agent 状态与日志：

```bash
systemctl status justforward-agent
journalctl -u justforward-agent -n 100 --no-pager
```

## 恢复已有主机与覆盖重装

换机或覆盖安装时，在「主机监控」找到原主机并打开该主机的专属安装命令。它会沿用原 Token 和主机身份。需要新增一台机器时，请点击「添加主机」创建独立主机与新 Token，不要复用其他主机的 Token。

在已安装过 Agent 的主机上再次执行安装脚本时，安装器会通过互斥锁（`/run/justforward-agent-installer.lock`）防止并发执行冲突，并对 `--panel` 地址做统一规范化（去除首尾空白与末尾斜杠、协议与主机名转小写、省略 `http:80` / `https:443` 默认端口），按面板身份自动管理实例槽位：

- **同面板、同 Token 覆盖安装**：自动定位该 `panelUrl` 所属槽位，仅停止该槽位系统服务与对应的 `justforward-agent` 进程后覆盖更新，严格保证同一规范化 `panelUrl` 在单机上只运行唯一一个 Agent 实例。
- **同面板更换 Token 重装（重新绑定主机）**：若检测到同一 `panelUrl` 槽位中的 `token` 发生变化（例如原主机已在同一面板删除后重新添加），安装器仅停止并清理**当前面板槽位**关联的 `justforward-agent`、`justforward-runtime`、`realm`、`socat` 转发进程、本地配置与状态目录以及该槽位命名空间下的 `nftables` / `iptables` 防火墙规则（含宿主机放行链 `JF_INPUT` / `JF_<KEY6>_IN` 及 `jf-hostfw-` 注释规则），并重新生成 `installation.json` 安装身份，绝不中断同机其他面板的运行实例。
- **同机接入多个不同面板（多实例隔离共存）**：当主机主槽位（`justforward-agent`）已被面板 A 占用，再次执行指向面板 B（不同规范化 `panelUrl`）的安装命令时，安装器会自动根据 `SHA-256(canonicalPanelUrl)` 前 12 位生成 `panelKey`，将新实例安装至独立命名槽位 `justforward-agent-<panelKey>`（独立配置目录 `/etc/justforward/instances/<panelKey>/`、独立二进制 `/usr/local/lib/justforward/<panelKey>/`、独立运行态与独立防火墙表/注释前缀），无需停用或影响已有面板实例。
- **与 `--upgrade` 的区别**：`--upgrade` 用于日常版本升级，仅替换目标槽位二进制并重启对应 `justforward-agent` 控制进程，保留本机 `config.json`、`installation.json` 以及正在承载流量的 `justforward-runtime` / `realm` 转发进程与配置。

### 单实例保护、端口避让与遗留端口回收

- **按面板维度的内核级单实例锁**：`justforward-agent` 启动时按规范化 `panelUrl` 在 `/run/justforward-agent-locks/panel-<panelKey>.lock`（不可写时依次回退至 `/tmp/justforward-agent-locks/` 或配置目录）获取非阻塞排他文件锁（`flock` + `O_CLOEXEC`）并记录当前 PID。同一 `panelUrl` 重复启动第二个进程会立即拒绝退出，而不同 `panelUrl` 实例持有各自独立的锁文件可安全并行运行；由于设置了 `O_CLOEXEC`，转发子进程不会继承锁描述符，在线重启或自升级不会因转发子进程存活而阻塞抢锁。
- **宿主机占用端口感知与内部回环端口自动避让**：Agent 在注册与心跳中会自动采集宿主机当前监听的外部 TCP/UDP 端口（排除当前实例自身托管端口，包含系统服务及同机其他面板实例占用的端口）上报给面板，使面板自动分配端口、随机端口、隧道落地端口与测速任务自动避开冲突；当协议守卫（Protocol Guard）或本地故障转移（Failover）所需的 `127.0.0.1` 内部回环端口已被外部进程占用时，Agent 会在 `40000..59999` 范围内自动改选空闲回环端口并在运行期保持映射稳定，避免连接抖动。
- **实例级遗留转发进程回收**：若前序异常退出的 Agent 遗留了未受当前进程监管且不再需要的托管转发进程，新 Agent 仅在自身实例配置目录、运行目录及已登记端口范围内回收孤儿进程，不会误杀系统其他服务或同机其他面板实例的 `justforward-runtime`、`realm`、`socat` 进程；对于健康运行且可通过本实例 Unix 控制套接字平滑同步的共享 `justforward-runtime`，则会无感接管以保持存量连接不中断。

接管和换机不会自动迁移云服务商的 NAT、防火墙或网卡设置。更换机器后请确认这些网络配置仍然适用。

## 单独安装转发组件

缺少某个转发工具（`realm` / `gost` / `iptables` / `nftables` / `socat`）时，可运行零参数交互式菜单选择 `3) 安装 / 补装转发组件`，或直接使用非交互参数补装，无需重新安装 Agent：

```bash
# 交互式菜单选择转发组件
curl -fsSL 'https://raw.githubusercontent.com/crazy0x70/JustForward/main/scripts/install-agent.sh' | sh

# 非交互 / 自动化参数示例
curl -fsSL 'https://raw.githubusercontent.com/crazy0x70/JustForward/main/scripts/install-agent.sh' | \
  sh -s -- --install-tool gost
```

如需通过 HTTP/SOCKS 代理安装或运行 Agent，详见 [Agent 代理配置](./agent-proxy-manager.md)。

## 修改单台主机的面板入口

面板全局 Agent 接入地址统一在「系统设置 → 系统配置 → 面板后端地址」中配置，生成的安装与卸载命令默认使用该地址。

如果需要让某台主机通过独立域名、反向代理或非标准端口连接同一面板，可在安装时将 `--panel` 参数替换为该入口地址，或通过 SSH 修改对应实例配置文件（主槽位为 `/etc/justforward/agent/config.json`，命名槽位为 `/etc/justforward/instances/<slot>/agent/config.json`）中的 `panelUrl`，然后重启对应 Agent 服务：

```bash
sudo systemctl restart justforward-agent
```

该修改只影响所选主机的 Agent 通信，不会改变用户访问面板或业务转发的地址。反向代理需由管理员配置，并正确支持 Agent API 和 SSE 持续连接。

如果 `panelUrl` 填写错误导致 Agent 离线，重新修正该主机 `config.json` 中的 `panelUrl` 并重启对应 Agent 服务即可恢复。

## 升级

可在主机监控页面触发单实例在线升级，也可以登录 Agent 主机运行零参数交互式菜单并选择 `2) 升级已安装的 Agent`（多实例主机可按编号选择单个或全部实例）：

```bash
curl -fsSL 'https://raw.githubusercontent.com/crazy0x70/JustForward/main/scripts/install-agent.sh' | sh
```

非交互 / 自动化参数示例：

```bash
curl -fsSL 'https://raw.githubusercontent.com/crazy0x70/JustForward/main/scripts/install-agent.sh' | \
  sh -s -- --upgrade
```

- 当主机仅安装 1 个实例时，`--upgrade` 直接升级该实例；若需要修改已有实例连接的面板地址，请先在面板更新配置后修改对应槽位 `config.json` 中的 `panelUrl` 并重启服务（或使用新面板安装命令重新安装并卸载旧槽位）。
- 当主机共存多个面板实例时，`--upgrade` 默认依次升级本机全部已安装实例；也可通过 `--upgrade --panel 'https://panel.example.com'` 仅升级匹配该面板地址的现有实例。升级可能短暂重启 Agent 或转发运行时。

## 卸载

可通过零参数交互式菜单选择 `6) 卸载 Agent`（多实例主机自动编号列表供选择单个或全部实例）：

```bash
curl -fsSL 'https://raw.githubusercontent.com/crazy0x70/JustForward/main/scripts/install-agent.sh' | sh
```

非交互 / 自动化参数示例：

```bash
# 单实例主机直接卸载
curl -fsSL 'https://raw.githubusercontent.com/crazy0x70/JustForward/main/scripts/install-agent.sh' | \
  sh -s -- --uninstall

# 多实例主机卸载指定面板实例（不影响其他面板实例）
curl -fsSL 'https://raw.githubusercontent.com/crazy0x70/JustForward/main/scripts/install-agent.sh' | \
  sh -s -- --uninstall --panel 'https://panel.example.com'

# 多实例主机一次性卸载全部实例
curl -fsSL 'https://raw.githubusercontent.com/crazy0x70/JustForward/main/scripts/install-agent.sh' | \
  sh -s -- --uninstall --all
```

卸载会停止目标实例及该实例管理的转发服务、防火墙规则并清理其配置与状态文件。同机存在多个实例且未指定 `--panel` 或 `--all` 时，脚本会列出当前已安装的面板地址并拒绝盲目卸载，防止误删其他面板节点。

## 常用路径

| 用途 | 主槽位（默认单实例 / 首个面板） | 命名实例槽位（同机第 2+ 个面板 `<key>`） |
| --- | --- | --- |
| 系统服务名 | `justforward-agent` | `justforward-agent-<key>` |
| 面板地址、Token 和代理配置 | `/etc/justforward/agent/config.json` | `/etc/justforward/instances/<key>/agent/config.json` |
| 托管运行时与 Realm 配置 | `/etc/justforward/runtime/`、`/etc/justforward/realm/` | `/etc/justforward/instances/<key>/runtime/`、`.../realm/` |
| Agent 与运行时二进制 | `/usr/local/bin/justforward-{agent,runtime}` | `/usr/local/lib/justforward/<key>/justforward-{agent,runtime}` |
| 面板级单实例锁与控制套接字 | `/run/justforward-agent-locks/panel-<key>.lock`、`/run/justforward-agent/gost-api/` | `/run/justforward-agent-locks/panel-<key>.lock`、`/run/justforward-agent-<key>/gost-api/` |
| Agent 主日志（含在线自升级记录） | `/var/log/justforward-agent/agent-go.log` | `/var/log/justforward-agent-<key>/agent-go.log` |
| 持久化状态与计数基线 | `/var/lib/justforward-agent/` | `/var/lib/justforward-agent-<key>/` |

配置文件包含 Agent Token 和代理凭据，应保持 `chmod 600` 权限，请勿公开或发送给他人。
