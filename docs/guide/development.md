# 本地开发

源码开发与生产部署是两套流程。需要正式服务时使用 [Docker 部署](./deploy-docker.md)，不要向公网开放开发自动登录模式。

## 准备

安装 Node.js 26+，使用与 CI 一致的 pnpm 版本（当前为 `12.23.0`）。进入项目根目录：

~~~bash
pnpm install
pnpm dev:panel
~~~

dev:panel 启动真实页面、路由和组件，使用项目 .dev 目录中的隔离开发数据，并提供开发管理员自动登录。

| 项目 | 默认值 |
| --- | --- |
| 网页地址 | http://127.0.0.1:5173/ |
| 后端端口 | 3000 |
| SQLite 数据库 | .dev/justforward-dev.db |
| 数据库配置 | .dev/database.json |
| 开发登录密钥 | .dev/jwt.secret |
| 开发管理员 | dev.admin@justforward.local / justforward-dev |

以终端实际打印的地址为准。按 Ctrl+C 停止。开发库会保留上一次数据，不是每次启动重新清空。

演示数据仅在开发库首次初始化时填充，自动重载不会重建主机、隧道、规则等调试数据。如需重新生成演示数据，先停止服务并备份、移走 `.dev` 开发库，再启动；不要对生产数据库执行此操作。

端口冲突时可设置 JUSTFORWARD_DEV_SERVER_PORT / JUSTFORWARD_DEV_CLIENT_PORT 后重新启动；保持回环访问，不要将 HOST 改为公网地址后继续使用自动登录。

## pnpm dev 的区别

pnpm dev 直接启动 server/index.ts，不是隔离数据、自动登录的开发启动器。它会按实际环境及数据库配置运行后端，需要自己管理数据库和登录；不要用生产数据库随意测试。

首次测试页面建议使用 pnpm dev:panel。代理出现 ECONNREFUSED / ECONNRESET 时，检查后端是否启动成功、端口是否冲突以及终端前面的异常；不要仅屏蔽代理日志而忽略后端退出或连接被重置。

## 接口更新与加载排障

开发模式会按模块加载源码和热更新依赖，Network 的资源体积不能直接当作线上包体积；正式构建会压缩并按页面拆包。进入页面仅加载当前页，菜单悬停、键盘聚焦或触摸时预取目标页，切页保留导航，慢速网络仅在内容区显示占位。

排查加载耗时时，查看单条请求的“时间 / 计时”和 Performance 中的实际页面呈现。Network 顶部时间轴表示请求何时发起，不是单条请求耗时；底部“完成”会被后续轮询延长，开发热更新 WebSocket 长期“待处理”也是正常的。比较首屏时使用无扩展窗口、相同缓存和网络条件，不将 `chrome-extension://` 资源计入面板。

前端通过 Vite 热更新；`dev:panel` 的后端使用 Node 文件监听，修改已加载的后端路由、Repository 或共享模块后会自动重启，代理跟随实际端口。重启期间短暂的接口连接重置属于预期，启动完成后重试即可。修改启动脚本、环境变量或数据库配置后，仍需在原终端按 Ctrl+C 停止，再运行 `pnpm dev:panel`；不需要清空 `.dev` 数据。更新到此监听机制前已经启动的旧开发进程，也需先手动重启一次。

页面持续转圈或加载后空白时，在浏览器开发者工具 Network 中检查 `/api/trpc/` 请求：

- `404 / No procedure found`：优先核对前后端是否来自同一份代码、旧后端是否已停止及代理目标端口。
- `401/403`：检查运行模式、登录和账号权限，不当作数据库性能问题处理。
- `5xx`：结合后端终端和日志查看错误。
- 成功但慢：分开测量接口、数据库查询与页面渲染；批量请求可能等待同批其他接口，失败重试也会延长表面加载时间。本地数据并不意味着可以跳过接口诊断。

自动选择备用端口时，以启动日志显示的后端及页面地址为准，避免浏览器仍访问另一个旧开发实例。

## 文档编写与截图规范

如需为文档补充截图，请使用本地 `dev:panel` 的真实页面和隔离开发数据，切勿连接生产数据库或泄露真实主机与账号信息。先确认后端已加载当前代码，等待数据完成加载，关闭弹窗和错误提示后再截取需要说明的区域。

- 静态图片放在 `docs/public/` 下按功能命名；Markdown 使用对应路径并写清图意。
- Token、证书私钥、用户联系方式、数据库密码和真实来源 IP 不能出现在公开图片中。
- 只裁切和脱敏，不修改截图中的数值或拼接不存在的功能。
- 修改文档后执行 `pnpm docs:build` 与 `pnpm test:deployment-docs`，核对链接与输出页面。

## 构建时版本注入

源码中不硬编码发布版本号：`package.json` 固定为 `0.0.0-dev`，面板（`shared/versions.ts`）与 Go Agent（`agent/main.go`）默认均为 `dev`。正式版本由 GitHub Actions 在推送 `v*` 标签或手动 `workflow_dispatch` 时通过 `JUSTFORWARD_VERSION` 与 `JUSTFORWARD_AGENT_VERSION` 环境变量编译注入。

本地如需模拟正式发布注入流程，可直接传入环境变量构建和校验：

~~~bash
JUSTFORWARD_VERSION=0.1.0-rc.1 JUSTFORWARD_AGENT_VERSION=0.1.0-rc.1 pnpm check:versions
JUSTFORWARD_VERSION=0.1.0-rc.1 JUSTFORWARD_AGENT_VERSION=0.1.0-rc.1 pnpm build
JUSTFORWARD_AGENT_VERSION=0.1.0-rc.1 bash scripts/build-agent-release.sh
JUSTFORWARD_VERSION=0.1.0-rc.1 pnpm docs:build
~~~

## 常用验证

~~~bash
pnpm exec tsc --noEmit
pnpm check:versions
pnpm build
pnpm test:auth-captcha
pnpm test:login-ui
pnpm test:security-boundaries
pnpm test:i18n
pnpm test:ui
pnpm test:motion
pnpm test:startup
pnpm test:deployment-docs
pnpm docs:build
(cd agent && go test ./... && go vet ./...)
~~~

更多专项测试与构建命令见 `package.json` 和 `.github/workflows/` 工作流。修改文档可使用 `pnpm docs:dev` 预览，提交前执行 `pnpm docs:build` 检查页面与链接。

测试账号和默认开发密码仅用于本地开发，不能作为生产账号或部署文档中的默认登录凭据。
