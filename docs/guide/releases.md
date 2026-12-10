# 版本与文档更新

## 版本注入机制

JustForward 源码中**不硬编码正式发布版本号**（`package.json` 固定为 `0.0.0-dev`，面板与 Go Agent 源码默认版本均为 `dev`）。正式发布版本号在 **GitHub Actions 构建时**统一注入到所有产物中：

| 组件 | 源码默认 | 发布时版本来源 |
| --- | --- | --- |
| 面板（前端 + 后端） | `dev`（`package.json`: `0.0.0-dev`） | GitHub Actions 通过 `JUSTFORWARD_VERSION` / `JUSTFORWARD_AGENT_VERSION` 经 Vite 与 esbuild 编译注入 |
| Docker 镜像 | `dev` | `.github/workflows/build-release.yml` 通过 `build-args` 传入 `JUSTFORWARD_VERSION` 与 `JUSTFORWARD_AGENT_VERSION`，并写入 `JUSTFORWARD_IMAGE_VERSION` 与 OCI 标签，发布至 `ghcr.io/<owner>/justforward` |
| Go Agent（发布产物 `justforward-agent-linux-amd64` / `justforward-agent-linux-arm64`） | `dev`（`agent/main.go`） | GitHub Actions 通过 `scripts/build-agent-release.sh` 与 Go `-ldflags "-s -w -X main.Version=..."` 编译注入 |
| GOST 加固运行时（发布产物 `gost-amd64` / `gost-arm64`，节点安装为 `/usr/local/bin/justforward-runtime`） | `3.3.3-justforward.2` | 固定上游补丁版本（基于 `go-gost/gost v3.3.3` / `go-gost/x v0.28.1`） |
| Realm 加固运行时（发布产物 `realm-amd64` / `realm-arm64`，节点安装为 `/usr/local/bin/realm`） | `2.9.6-justforward.1` | 固定上游补丁版本（基于 `zhboner/realm v2.9.6`，内置 Linux kTLS 零拷贝、热重载控制 API、故障切换与 SNI 路由） |

完整发布历史与变更记录请查看 [GitHub Releases](https://github.com/crazy0x70/JustForward/releases)（工作流在发布时自动生成简洁的功能、安全与问题修复摘要，通过 `--notes-file` 写入 Release）。

## 触发发布与构建时注入

`main` 分支提交与 Pull Request 会触发持续集成工作流 `.github/workflows/ci.yml`（执行脚本语法、版本号规范、TypeScript 类型检查、单元与集成测试、面板与文档构建及 Go Agent 测试，不发布镜像或 Release）。正式构建、多架构镜像推送、GitHub Release 与文档站发布统一收敛在 `.github/workflows/build-release.yml`（`Build, Release and Deploy`）中：

1. **手动触发 `Build, Release and Deploy`（`workflow_dispatch`）或推送 `v*` 标签**：
   - 在 Actions 页面手动运行 `Build, Release and Deploy` 时仅需输入 `version`（必填，例如 `0.1.0` 或 `v0.1.0`），工作流会将该版本号统一注入到面板镜像与 Agent；也可推送符合语义化版本的标签（如 `v0.1.0`、`v0.1.0-rc.1`）；
   - 单次工作流并行完成校验与构建：`build-panel` 完成脚本静态检查、TypeScript 类型检查、前端/后端打包以及全量核心单元与集成验证测试；`build-agent` 独立编译多架构 Linux Go Agent（`justforward-agent-linux-amd64` / `justforward-agent-linux-arm64`）、加固 GOST 运行时二进制（`gost-amd64` / `gost-arm64`）与加固 Realm 运行时二进制（`realm-amd64` / `realm-arm64`）并生成 `SHA256SUMS`；`docker-build` 与 `docker-merge` 构建无 `node_modules`、无内置 Agent 资产的多架构 Debian `stable-slim` GHCR 镜像（`linux/amd64` + `linux/arm64`）并合并清单；
   - 所有产物构建并验证通过后，由 `release` 任务校验 `SHA256SUMS` 并原子化创建或更新 [GitHub Releases](https://github.com/crazy0x70/JustForward/releases)，一次性上传 Agent 二进制、GOST 运行时二进制、Realm 运行时二进制与 `SHA256SUMS` 校验文件（发布说明由工作流自动生成简洁的功能与漏洞修复摘要并通过 `--notes-file` 写入）；若仓库启用了 GitHub Pages，随后自动构建并部署对应版本的 VitePress 文档站。

因为 GitHub Release 会在面板验证测试、多架构 GHCR Docker 镜像、Agent、GOST 与 Realm 运行时全部就绪后再原子发布，用户部署或升级最新版本时不会遇到镜像或节点产物不全的半发布状态。

## 升级说明

- 面板支持在后台「系统设置 → 版本升级」点击「检查更新 → 升级」直接在线后台热升级（免挂载 `docker.sock`，自动探测 GitHub 与 CNB 延迟后优先从 `ghcr.io/crazy0x70/justforward` 或 `docker.cnb.cool/crazy0x70/justforward` 拉取并 SHA-256 校验新版应用层至 `./data/.panel-runtime` 后重启生效，失败时自动回退备用源），也支持在宿主机执行 `docker compose pull && docker compose up -d` 完整升级容器镜像。
- Agent 在线自升级与独立安装脚本 `scripts/install-agent.sh` 均会在本机自动测速选择 GitHub 或 CNB Releases 下载，并按 `SHA256SUMS` 校验替换 Agent、GOST 运行时（`gost-amd64` / `gost-arm64`，节点安装路径 `/usr/local/bin/justforward-runtime`）与 Realm 运行时（`realm-amd64` / `realm-arm64`，节点安装路径 `/usr/local/bin/realm`）二进制（支持节点 `proxyUrl`，主源失败时自动回退备用源）；独立安装脚本默认自动解析最新 Release，也可通过 `--version` 显式指定目标版本。
- 正在运行的转发进程会在新版本重启后生效，建议在维护窗口操作。
- 升级前请先通过「系统设置 → 备份恢复」完成 [备份](./upgrade-backup.md)，升级后使用真实 TCP/UDP 流量与链路探测验证。
- 链路测速要求所有参与主机在线并运行匹配版本的 JustForward Agent，同时放行测试所需的临时端口范围。详见 [隧道管理](./tunnels.md)。
- Agent 代理支持 HTTP / HTTPS / SOCKS5（仅用于面板通信与二进制下载，不代理转发业务流量），详见 [Agent 代理指南](./agent-proxy-manager.md)。

## 版本检查与自动测速源选择

面板在管理员访问后台时按 30 分钟缓存自动测试 GitHub 与 CNB 延迟并检查最新 Release，不自动执行命令或静默升级。可在「系统设置 → 系统配置」开启或关闭「自动检查更新」。

## 源码、安装包和文档站

- **源码**：主分支始终保持无硬编码发布版本状态（`dev`），通过 `pnpm check:versions` 防止误提交硬编码版本号。
- **文档站**：由 `docs/` 目录通过 VitePress 独立构建部署，注入 `JUSTFORWARD_VERSION`（或在 tag 构建）时左上角显示 `JustForward v<version>`，默认开发构建显示 `JustForward`，[构建信息](../build-info.json) 对应写入版本号或 `dev`。
