# 版本与文档更新

- **查看版本**：面板版本显示在「系统设置 → 系统更新」及底部信息，文档构建信息见 `build-info.json`。
- **发布机制**：源码不硬编码发布版本号（`package.json` 固定 `0.0.0-dev`，`shared/versions.ts` 与 `agent/main.go` 默认 `dev`），推送 `v*` 标签或手动触发 `build-release.yml` 时由 CI 注入语义化版本，并通过 `gh release create --notes-file` 发布版本说明与 `SHA256SUMS`。
- **同步发布源**：Docker 镜像与 Agent / GOST / Realm 二进制同步发布至 GitHub Releases 与 CNB Releases。
- 升级步骤见 [升级与备份](./upgrade-backup.md)。
