# 首次登录与基础配置

浏览器打开面板地址：

```text
http://服务器IP:54321
```

## 1. 默认管理员登录与强制改密

全新部署启动后会自动初始化数据库（容器内默认使用 `/data/justforward.db`，即宿主机 `./data/justforward.db` SQLite 文件），并自动创建初始管理员账号：

- **默认账号名**：`JustForward`
- **默认密码**：`JustForward`

使用默认账号密码登录后，系统会**强制进入修改初始默认密码页面**：

- **管理员账号名**：默认填入 `JustForward`，可以保持不变，也可以按需修改为自定义账号名。
- **新密码 / 确认新密码**：至少 8 位字符，且不能与初始默认密码 `JustForward` 相同。
- 在完成修改前，除修改密码与退出登录外的所有受保护接口均会被拒绝访问。

> 复用已有数据库（原有 `./data/justforward.db` 或已有管理员的外部数据库）时，系统不会重复创建 `JustForward` 账号，请直接使用原管理员凭据登录。

## 2. 界面语言

面板支持**简体中文**与**English**，打开网页时会自动读取浏览器默认语言进行切换，登录页与后台右上角均提供手动切换按钮（选择结果保存在浏览器本地）。

## 3. 切换外部数据库（可选）

如果首次启动使用了默认的本地 SQLite，后续随时可以前往「系统设置 → 备份恢复 → 数据库在线切换」在线测试并一键迁移切换至外部 MySQL（8.0.13+）或 PostgreSQL（12+）（配置会自动持久化到 `./data/database.json`）。详见 [数据库配置](./database.md)。

## 4. 登录后：设置面板后端地址

登录后第一时间进入：

```text
系统设置 -> 系统配置
```

填写「面板后端地址」。

没有域名、直连 IP 时填写 Agent 通信端口 `54322`（默认已随 `docker-compose.yml` 暴露）：

```text
http://服务器IP:54322
```

已配置 HTTPS 反向代理时填写 Agent 可达域名（双域名填 `https://agent.example.com`，单域名路径分流填 `https://panel.example.com`）：

```text
https://agent.example.com
```

::: warning 必须完成此步骤
面板后端地址直接影响 Agent 安装脚本生成、Agent 自动升级与心跳回连。后续变更地址时，需同步更新已安装 Agent 的配置文件并重启 Agent。
:::

## 5. 接入被管理主机

进入「主机监控」，点击「添加主机」，创建后复制专属一键安装命令并在目标 Linux 服务器以 root 执行（或执行零参数交互式菜单 `curl -fsSL 'https://raw.githubusercontent.com/crazy0x70/JustForward/main/scripts/install-agent.sh' | sh` 按引导填入面板地址与 Token）。详见 [Agent 安装](./agent.md)。
