import { t } from "./index";
import { isPaymentCryptoError } from "../../../shared/paymentErrors";

// Some existing API responses use English instead of the catalog's Chinese
// source text. Normalize only known, exact messages at the presentation layer;
// do not change API errors, match arbitrary substrings, or translate diagnostics.
const messageAliases: Readonly<Record<string, string>> = {
  "User not found": "用户不存在",
  "renewal order requires a plan": "续费订单需要选择套餐",
  "subscription does not exist or is not owned by this user": "订阅不存在或不属于当前用户",
  "renewal plan does not match the target subscription": "续费套餐与当前订阅不一致",
  "cancelled subscriptions cannot be renewed": "已取消的订阅不能续费",
  "administrator-assigned subscriptions must be renewed by an administrator": "管理员分配的订阅需由管理员续费",
  "Database unavailable": "数据库暂时不可用，请稍后重试",
  "PASSWORD_CHANGE_REQUIRED": "请先修改初始默认密码后再继续操作",
  "SETUP_LOCKED": "检测到已有面板的初始化锁，无法直接重新初始化",
  "SETUP_MIGRATION_RUNNING": "当前有数据库迁移任务正在进行，请等待完成后重试",
  "Forward group does not exist": "转发组不存在",
  "Forward group entry port must be 1-65535": "转发组入口端口必须在 1-65535 之间",
  "Forward group has no members": "转发组没有成员",
  "Entry/exit groups cannot be used directly as forwarding rules": "入口组或出口组不能直接用于转发规则",
  "Port forwarding chain only supports host members": "转发链仅支持主机成员",
  "Host does not exist": "主机不存在",
  "Port forwarding chain entry host has no entry address": "转发链入口主机缺少入口地址",
  "Port forwarding chain host has no usable connect address": "转发链节点缺少可用连接地址",
  "Entry group host has no entry address": "入口组主机缺少入口地址",
  "Entry group host cannot also be used inside the port forwarding chain": "入口组主机不能同时出现在转发链成员中",
  "Forward group member has no valid entry agent": "转发组成员缺少有效入口主机",
};

export function translateNotificationText(message: string): string {
  const source = Object.hasOwn(messageAliases, message) ? messageAliases[message] : message;
  const loginRateLimited = /^LOGIN_RATE_LIMITED:(\d+)$/.exec(source);
  if (loginRateLimited) {
    return t("登录尝试过于频繁，请 {0} 分钟后重试", [Math.max(1, Number(loginRateLimited[1]))]);
  }

  const selfTestTimedOut = /^自测超时：Agent 未在(\d+)秒内上报结果，请检查 Agent 是否在线或已升级到最新版本$/.exec(source);
  if (selfTestTimedOut) {
    return t("自测超时：Agent 未在 {0} 秒内上报结果，请检查 Agent 是否在线或已升级到最新版本", [selfTestTimedOut[1]]);
  }

  const amount = /^(最低|最高)支付金额为 (\d+(?:\.\d+)?)$/.exec(source);
  if (amount) return t(amount[1] === "最低" ? "最低支付金额为 {0}" : "最高支付金额为 {0}", [amount[2]]);

  const entryPortUsed = /^Entry agent port (\d+) is already used$/.exec(source);
  if (entryPortUsed) return t("入口主机端口 {0} 已被占用", [entryPortUsed[1]]);

  const chainHostCount = /^Port forwarding chain requires (\d+)-(\d+) enabled hosts$/.exec(source);
  if (chainHostCount) return t("转发链需要配置 {0}-{1} 台已启用主机", [chainHostCount[1], chainHostCount[2]]);

  const multiEntryExternalPort = /^入口主机 (.+) 的端口 (\d+) 已被主机上的其他服务或 Agent 占用$/.exec(source);
  if (multiEntryExternalPort) {
    return t("入口主机 {0} 的端口 {1} 已被主机上的其他服务或 Agent 占用", [multiEntryExternalPort[1], multiEntryExternalPort[2]]);
  }

  const multiEntryPortUsed = /^入口主机 (.+) 的端口 (\d+) 已被占用$/.exec(source);
  if (multiEntryPortUsed) {
    return t("入口主机 {0} 的端口 {1} 已被占用", [multiEntryPortUsed[1], multiEntryPortUsed[2]]);
  }

  const singleExternalPort = /^端口 (\d+) 已被主机上的其他服务或 Agent 占用$/.exec(source);
  if (singleExternalPort) {
    return t("端口 {0} 已被主机上的其他服务或 Agent 占用", [singleExternalPort[1]]);
  }

  const portPolicyRange = /^(.+?)必须在允许范围内：(.+)$/.exec(source);
  if (portPolicyRange) {
    return t("{0}必须在允许范围内：{1}", [t(portPolicyRange[1]), t(portPolicyRange[2])]);
  }

  const missingTool = /^所选入口缺少转发工具 (.+?)：(.+)$/.exec(source);
  if (missingTool) {
    return t("所选入口缺少转发工具 {0}：{1}", [missingTool[1], missingTool[2]]);
  }

  const hostInUse = /^主机仍有关联配置，请先移除引用：(.+)$/.exec(source);
  if (hostInUse) {
    return t("主机仍有关联配置，请先移除引用：{0}", [hostInUse[1]]);
  }

  const tunnelRulesBound = /^此隧道仍有关联转发规则 (\d+) 条，请选择迁移目标隧道或确认连同规则一并删除$/.exec(source);
  if (tunnelRulesBound) {
    return t("此隧道仍有关联转发规则 {0} 条，请选择迁移目标隧道或确认连同规则一并删除", [tunnelRulesBound[1]]);
  }

  const mysqlTooOld = /^当前 MySQL (\d+\.\d+\.\d+) 版本过低，请升级到 (\d+\.\d+\.\d+) 及以上。$/.exec(source);
  if (mysqlTooOld) {
    return t("当前 MySQL {0} 版本过低，请升级到 {1} 及以上。", [mysqlTooOld[1], mysqlTooOld[2]]);
  }

  const mysqlUnknownVersion = /^无法识别当前 MySQL 版本，请确认使用 MySQL (\d+\.\d+\.\d+) 及以上版本。$/.exec(source);
  if (mysqlUnknownVersion) {
    return t("无法识别当前 MySQL 版本，请确认使用 MySQL {0} 及以上版本。", [mysqlUnknownVersion[1]]);
  }

  const dbHostUnresolved = /^无法解析数据库地址 (.+?)。如果面板通过 Docker\/1Panel 部署，请确认这个主机名在面板容器内部可解析，或改用数据库容器服务名、同网络容器名、宿主机内网 IP 或可访问的域名。$/.exec(source);
  if (dbHostUnresolved) {
    return t("无法解析数据库地址 {0}。如果面板通过 Docker/1Panel 部署，请确认这个主机名在面板容器内部可解析，或改用数据库容器服务名、同网络容器名、宿主机内网 IP 或可访问的域名。", [dbHostUnresolved[1]]);
  }

  return t(source);
}

// Only normalize recognizable low-level errors in error toasts. Logs, custom
// Agent/plugin output and user-defined content are not rewritten.
export function translateErrorNotificationText(message: string): string {
  if (isPaymentCryptoError(message)) return t("密钥或证书无法解析，请检查格式或联系管理员查看日志。");
  if (/^(?:fetch failed|Failed to fetch|NetworkError when attempting to fetch resource\.|Load failed)$/.test(message)) {
    return t("网络请求失败，请检查连接后重试。");
  }
  const githubApiError = /^GitHub API 请求失败(?:：(.*))?$/.exec(message);
  if (githubApiError) {
    const detail = githubApiError[1]?.trim();
    return detail ? t("GitHub API 请求失败：{0}", [detail]) : t("GitHub API 请求失败");
  }
  if (/^(?:Unknown error|Internal server error|INTERNAL_SERVER_ERROR)$/i.test(message)) {
    return t("操作失败，请稍后重试或联系管理员查看日志。");
  }
  return translateNotificationText(message);
}
