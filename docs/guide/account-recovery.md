# 管理员账号恢复

忘记管理员密码或管理员账号被禁用时，使用随面板容器发布的交互式命令行重置工具（JustForward 不提供邮件找回密码功能）。不要删除 `./data`、重建数据库或期待 `ADMIN_PASSWORD` 环境变量重设密码。

## 在 Docker 容器内执行重置

容器需处于运行状态，容器名按实际替换（默认为 `justforward-panel`）。镜像默认以非 root 用户 `justforward`（`10001:10001`）运行面板，请使用 `-u justforward:justforward` 执行命令，避免以 `root` 读写 SQLite WAL/SHM 文件导致权限冲突：

~~~bash
# 重置管理员密码
docker exec -u justforward:justforward -it justforward-panel node dist/reset-admin-password.js

# 重置密码并同时解封被禁用的管理员账号
docker exec -u justforward:justforward -it justforward-panel node dist/reset-admin-password.js --enable-account
~~~

也可先进入容器，再执行同一个工具：

~~~bash
docker exec -u justforward:justforward -it justforward-panel sh
node dist/reset-admin-password.js
~~~

## 行为和注意事项

- 执行前先 [备份数据库](./upgrade-backup.md)，确保工具连接的是当前面板使用的数据库。
- 需要交互式终端；密码隐藏输入，不作为命令行参数传递。
- 有多个管理员时按提示选择用户名或邮箱。
- 重置后会撤销该管理员已有登录会话，并自动清除首次强制改密标记。
- 被禁用的管理员默认仍保持禁用；仅在确认需要重新启用时，为重置命令追加 `--enable-account`。
- 数据库不可连接时，应先修复连接，工具不能绕过数据库故障。

密码重置完成后立即生效，并使现有登录会话失效。
