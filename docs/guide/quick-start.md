# 快速开始

按下面的顺序使用 Docker Compose 部署面板、接入第一台主机并跑通一条规则。正式使用前请配好 HTTPS 和备份。

## 1. 使用 Docker Compose 部署面板

确保服务器已安装 Docker 与 Docker Compose 插件，新建目录下载 `docker-compose.yml` 并启动即可（无需 `.env` 文件，所有容器内部端口与 SQLite 路径已固化在镜像内）：

~~~bash
mkdir -p justforward && cd justforward
curl -fsSLO https://raw.githubusercontent.com/crazy0x70/JustForward/main/docker-compose.yml
docker compose up -d
~~~

持久化数据自动保存在当前目录的 `./data` 子目录中，容器默认开启双监听端口：`54321`（Web 管理后台）与 `54322`（Agent 节点通信），启动后访问 `http://服务器IP:54321`。完整配置与 WAF/防火墙端口隔离说明见 [Docker 部署](./deploy-docker.md)。

## 2. 首次登录与修改默认密码

打开 `http://服务器IP:54321`，使用初始默认账号密码 `JustForward` / `JustForward` 登录，按页面提示强制修改默认密码（账号名可保持 `JustForward` 或按需修改）。复用已有 `./data` 或已有外部数据库时直接使用原管理员登录。

默认使用 `./data/justforward.db`（SQLite），无需另装数据库；如需使用外部 MySQL / PostgreSQL，登录后直接在「系统设置 → 备份恢复 → 数据库在线切换」在线测试并一键迁移切换（配置自动持久化至 `./data/database.json`）。面板在 Docker 里时，MySQL / PostgreSQL 的地址要从容器内能访问，`127.0.0.1` 指向的是容器自己。详见 [数据库配置](./database.md)。

## 3. 配置公开地址

在「系统设置 → 系统配置」填写 Agent 能访问到的面板后端地址（直连默认为 `http://服务器IP:54322`，双域名反代为 `https://agent.example.com`，单域名路径分流为 `https://panel.example.com`）。域名和反向代理见 [HTTPS 配置](./reverse-proxy.md)。

## 4. 接入主机

进入「主机监控」，点击「添加主机」，填写主机名称并创建后获取该主机的面板地址与专属 Token。

在被管理的 Linux 主机上以 root 运行零参数交互式管理菜单，选择 `1) 安装 / 接入面板节点` 按提示填入面板地址与 Token（后续升级、补装转发组件、启停服务、查看日志或卸载均可在同一菜单操作）：

~~~bash
curl -fsSL 'https://raw.githubusercontent.com/crazy0x70/JustForward/main/scripts/install-agent.sh' | sh
~~~

非交互 / 自动化参数示例（也可直接复制面板「主机监控」生成的专属安装命令）：

~~~bash
curl -fsSL 'https://raw.githubusercontent.com/crazy0x70/JustForward/main/scripts/install-agent.sh' | sh -s -- --panel 'https://panel.example.com' --token 'YOUR_AGENT_TOKEN'
~~~

命令以面板生成的为准，每台主机使用独立 Token；成功注册后主机状态自动变为在线。已有主机重装或迁移时，在「主机监控」中重新打开该主机的专属安装命令即可保留主机身份与规则。详见 [Agent 安装](./agent.md)。

主机需要通过 SOCKS / HTTP 代理访问面板时，下载脚本和执行安装两步都要指定代理，只在管道后加参数不够。完整示例见 [Agent 代理](./agent-proxy-manager.md)。

## 5. 创建链路资源

进入「隧道管理 → 端口转发」，选择刚接入的入口主机和转发工具并保存。也可以在「隧道转发」中创建 [加密隧道](./tunnels.md)（支持 GOST / Realm），第一次建议先用端口转发跑通。

NAT 主机要先在主机配置里填写可用端口范围，规则入口端口和隧道监听端口都必须在服务商实际映射的范围内。

## 6. 创建第一条规则

进入「转发规则 → 添加规则」，选择上一步保存的端口转发资源。

| 配置项 | 示例 |
| --- | --- |
| 规则名称 | 第一条规则 |
| 资源 | 上一步创建的端口转发 |
| 协议 | TCP（按真实服务选择） |
| 入口端口 | 15201（确保可用且已放行） |
| 目标地址 | 你实际服务的 IP 或域名 |
| 目标端口 | 服务真实监听端口 |
| 所属用户 | 默认自己的账户 |

目标服务要能从这台主机访问到，入口端口要在安全组和系统防火墙里放行。

## 7. 验证

等规则显示运行后执行自测，再用真实客户端连接「入口IP:入口端口」。自测的 TCP 连通只说明端口可达，UDP 和具体应用协议要用实际业务确认。

不通时记下时间、规则 ID 和相关日志，按 [故障排查](./troubleshooting.md) 逐跳检查，日志位置见 [目录与日志](./paths-logs.md)。

接下来可以在「系统设置」中配置人机验证（Cloudflare Turnstile 或内置可视化验证）和 [数据备份](./upgrade-backup.md)。
