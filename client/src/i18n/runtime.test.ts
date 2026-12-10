import assert from "node:assert/strict";
import { test } from "node:test";
import { getLanguage, getLanguagePreference, getFormatLocale, initializeLanguage, LANGUAGE_STORAGE_KEY, setLanguagePreference, t } from "./index";
import { translateErrorNotificationText, translateNotificationText } from "./messages";
import { PAYMENT_ERRORS } from "../../../shared/paymentErrors";
import { DATABASE_UNAVAILABLE_MESSAGE, SERVICE_BUSY_MESSAGE } from "../../../shared/databaseHealth";
import { EXIT_GROUP_STRATEGY_LABELS } from "../../../shared/exitStrategy";
import { kumoToastManager, toast } from "../lib/localizedToast";

test("language initialization, persistence and network/storage failures are safe", async () => {
  const original = new Map<string, PropertyDescriptor | undefined>();
  const values = new Map<string, string>();
  const sessionValues = new Map<string, string>();
  const storage = (map: Map<string, string>) => ({ getItem: (key: string) => map.get(key) ?? null, setItem: (key: string, value: string) => { map.set(key, value); }, removeItem: (key: string) => { map.delete(key); } });
  const mock = (name: string, value: unknown) => {
    if (!original.has(name)) original.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  };
  let requests = 0;
  const root = { lang: "" };
  try {
    mock("window", {});
    mock("navigator", { languages: ["en-US"] });
    mock("document", { documentElement: root });
    mock("localStorage", storage(values));
    mock("sessionStorage", storage(sessionValues));
    mock("fetch", async () => { requests++; return { ok: true, json: async () => ({ country: "CN" }) }; });
    assert.equal(setLanguagePreference("auto"), true);
    await initializeLanguage();
    assert.equal(requests, 0, "automatic mode resolves supported browser languages directly without a network request");
    assert.equal(getLanguage(), "en");
    assert.equal(getFormatLocale(), "en-US");
    assert.equal(root.lang, "en");
    mock("navigator", { languages: ["fr-FR"] });
    await initializeLanguage();
    assert.equal(requests, 1, "automatic mode queries /api/locale country hint when browser language is unsupported");
    assert.equal(getLanguage(), "zh-CN");
    mock("navigator", { languages: ["en-US"] });
    await initializeLanguage();
    assert.equal(getLanguage(), "en");
    assert.equal(t("转发规则"), "Forwarding Rules");
    assert.equal(t("Custom host <&>"), "Custom host <&>");
    assert.equal(t("__proto__"), "__proto__");
    assert.equal(t("constructor"), "constructor");
    assert.equal(translateNotificationText("User not found"), "User not found");
    assert.equal(translateNotificationText("用户不存在"), "User not found");
    assert.equal(translateNotificationText("所选用户不存在"), "The selected user does not exist");
    assert.equal(translateNotificationText("Agent stderr: User not found"), "Agent stderr: User not found");
    assert.equal(translateNotificationText("__proto__"), "__proto__");
    for (const message of Object.values(PAYMENT_ERRORS)) {
      assert.equal(/\p{Script=Han}/u.test(translateErrorNotificationText(message)), false, message);
      assert.notEqual(translateErrorNotificationText(message), message);
    }
    for (const message of [
      DATABASE_UNAVAILABLE_MESSAGE,
      SERVICE_BUSY_MESSAGE,
      "无权操作此规则",
      "隧道出口独立 PROXY Protocol 已不支持，请使用入口或转发端 PROXY Protocol 配置",
      "端口 22 已被主机上的其他服务或 Agent 占用",
      "入口主机 hk-01 的端口 443 已被主机上的其他服务或 Agent 占用",
      "入口主机 hk-01 的端口 443 已被占用",
      "入口端口必须在允许范围内：10000-20000",
      "入口端口必须在允许范围内：无可用端口",
      "入口端口必须在允许范围内：不限制",
      "多跳中转隧道已停用，请改用转发链",
      "主机不存在",
      "主机仍有关联配置，请先移除引用：rule-1, tunnel-2",
      "目标迁移隧道不存在",
      "目标迁移隧道已停用，请先启用后再迁移",
      "此隧道仍有关联转发规则 3 条，请选择迁移目标隧道或确认连同规则一并删除",
      "不能删除当前登录账户",
      "当前 MySQL 5.7.44 版本过低，请升级到 8.0.0 及以上。",
      "所选入口缺少转发工具 realm：hk-01",
      "用户名或密码错误",
      "当前密码错误",
      "入口主机离线，无法执行探测",
      "入口主机流量达量，已暂停参与转发",
      "入口规则尚未同步，请检查节点运行详情",
      "隧道整体链路测试失败，请查看分段详情",
      "所选主机当前离线，无法执行网络测试",
      "所选主机当前离线，无法启动 iperf3 服务端",
      "Agent 执行网络测试超时，请确认目标主机在线",
      "自测超时：Agent 未在15秒内上报结果，请检查 Agent 是否在线或已升级到最新版本",
    ]) {
      const translated = translateErrorNotificationText(message);
      assert.equal(/\p{Script=Han}/u.test(translated), false, message);
      assert.notEqual(translated, message);
    }
    assert.equal(translateErrorNotificationText("用户名或密码错误"), "Invalid username or password");
    assert.equal(translateErrorNotificationText("LOGIN_RATE_LIMITED:15"), "Too many login attempts. Please try again in 15 minutes.");
    assert.match(translateErrorNotificationText("自测超时：Agent 未在15秒内上报结果，请检查 Agent 是否在线或已升级到最新版本"), /15/);
    // Round 5 bilingual copy clarity & action-vs-status disambiguation
    assert.equal(t("停用 "), "Disabled ");
    assert.equal(t("停用"), "Disable");
    assert.equal(t("用户角色"), "User Role");
    assert.equal(t("拼图验证码"), "Slide Verification");
    assert.equal(t("拖动滑块对齐上下拼接图形"), "Drag slider to align image");
    assert.equal(t("确认新密码"), "Confirm New Password");
    assert.equal(t("隧道协议"), "Tunnel Protocol");
    assert.equal(t("Web 服务监听端口"), "Web Listen Port");
    assert.equal(t("查看链路延迟历史"), "View link latency history");
    assert.equal(t("检测链路延迟"), "Test Link Latency");
    assert.equal(translateErrorNotificationText("Entry agent port 17500 is already used"), "Entry host port 17500 is already in use");
    assert.equal(translateErrorNotificationText("Forward group does not exist"), "Forward group does not exist");
    assert.equal(translateErrorNotificationText("Database unavailable"), "Database temporarily unavailable. Please try again later.");
    assert.equal(translateErrorNotificationText("PASSWORD_CHANGE_REQUIRED"), "Please change the initial default password before continuing");
    assert.equal(translateErrorNotificationText("SETUP_LOCKED"), "An existing panel initialization lock was detected; direct re-initialization is blocked.");
    assert.equal(translateErrorNotificationText("SETUP_MIGRATION_RUNNING"), "A database migration is currently in progress. Wait for it to finish and try again.");
    for (const label of Object.values(EXIT_GROUP_STRATEGY_LABELS)) {
      const translated = t(label);
      assert.equal(/\p{Script=Han}/u.test(translated), false, label);
      assert.notEqual(translated, label);
    }
    assert.equal(translateErrorNotificationText("error:1E08010C:DECODER routines::unsupported"), t("密钥或证书无法解析，请检查格式或联系管理员查看日志。"));
    assert.equal(translateNotificationText("最低支付金额为 1.25"), "The minimum payment amount is 1.25");
    assert.equal(translateNotificationText("最高支付金额为 100"), "The maximum payment amount is 100");
    assert.equal(translateNotificationText("cancelled subscriptions cannot be renewed"), "Cancelled subscriptions cannot be renewed");
    assert.equal(translateErrorNotificationText("Failed to fetch"), "The network request failed. Check your connection and try again.");
    assert.equal(translateErrorNotificationText("GitHub API 请求失败：404 Not Found"), "GitHub API request failed: 404 Not Found");
    assert.equal(translateErrorNotificationText("Unknown error"), "The operation failed. Try again later or ask the administrator to check the logs.");
    assert.equal(translateErrorNotificationText("Agent stderr: error:1E08010C:DECODER routines::unsupported"), "Agent stderr: error:1E08010C:DECODER routines::unsupported");
    const addedToasts: Array<{ id?: string; title?: unknown; description?: unknown; variant?: string }> = [];
    const originalAdd = kumoToastManager.add;
    kumoToastManager.add = (options: Parameters<typeof originalAdd>[0]) => {
      const id = originalAdd(options);
      addedToasts.push({ id, title: options.title, description: options.description, variant: options.variant });
      return id;
    };
    try {
      const errorToastId = toast.error("error:1E08010C:DECODER routines::unsupported", { description: "Failed to fetch" });
      const errorToast = addedToasts.find(item => item.id === errorToastId);
      assert.ok(errorToast);
      assert.equal(errorToast.variant, "error");
      assert.equal(errorToast.title, t("密钥或证书无法解析，请检查格式或联系管理员查看日志。"));
      assert.equal(errorToast.description, "The network request failed. Check your connection and try again.");
      toast.dismiss(errorToastId);
      const loginToastId = toast.error("用户名或密码错误");
      const loginToast = addedToasts.find(item => item.id === loginToastId);
      assert.equal(loginToast?.title, "Invalid username or password");
      toast.dismiss(loginToastId);
    } finally {
      kumoToastManager.add = originalAdd;
    }
    // English labels must never leak into serialized rule fields or state IDs.
    const { parseRuleTransferFile } = await import("../lib/ruleTransfer");
    const ruleInput = { kind: "justforward.forward-rules", version: 1, scope: { type: "chain", id: 7, name: "用户链路" }, rules: [{ name: "用户规则", forwardType: "realm", protocol: "both", sourcePort: 65535, targetIp: "example.com", targetPort: 443, proxyProtocolSend: false }] };
    const englishRule = parseRuleTransferFile(ruleInput);
    const { resolveLinkAvailability } = await import("../lib/linkAvailability");
    const englishState = resolveLinkAvailability({ label: "用户链路", enabled: true, hostsLoaded: true, requiredNodes: [{ id: 17, available: true }] });
    assert.equal(englishState.status, "available");
    assert.equal(englishState.available, true);
    assert.deepEqual([...englishState.usableHostIds], [17]);
    assert.equal(setLanguagePreference("zh-CN"), true);
    await initializeLanguage();
    assert.equal(values.get(LANGUAGE_STORAGE_KEY), "zh-CN");
    assert.equal(t("转发规则"), "转发规则");
    assert.equal(getLanguagePreference(), "zh-CN");
    assert.equal(translateNotificationText("User not found"), "用户不存在");
    assert.equal(translateNotificationText("用户不存在"), "用户不存在");
    assert.equal(translateNotificationText("所选用户不存在"), "所选用户不存在");
    assert.equal(translateNotificationText("Agent stderr: User not found"), "Agent stderr: User not found");
    for (const message of Object.values(PAYMENT_ERRORS)) assert.equal(translateErrorNotificationText(message), message);
    assert.equal(translateErrorNotificationText("error:1E08010C:DECODER routines::unsupported"), "密钥或证书无法解析，请检查格式或联系管理员查看日志。");
    assert.equal(translateNotificationText("最低支付金额为 1.25"), "最低支付金额为 1.25");
    assert.equal(translateNotificationText("cancelled subscriptions cannot be renewed"), "已取消的订阅不能续费");
    assert.equal(translateErrorNotificationText("Failed to fetch"), "网络请求失败，请检查连接后重试。");
    assert.equal(translateErrorNotificationText("GitHub API 请求失败：404 Not Found"), "GitHub API 请求失败：404 Not Found");
    assert.equal(translateErrorNotificationText("Entry agent port 17500 is already used"), "入口主机端口 17500 已被占用");
    assert.equal(translateErrorNotificationText("Database unavailable"), "数据库暂时不可用，请稍后重试");
    assert.equal(translateErrorNotificationText("SETUP_LOCKED"), "检测到已有面板的初始化锁，无法直接重新初始化");
    assert.equal(translateErrorNotificationText("SETUP_MIGRATION_RUNNING"), "当前有数据库迁移任务正在进行，请等待完成后重试");
    assert.equal(translateErrorNotificationText("LOGIN_RATE_LIMITED:15"), "登录尝试过于频繁，请 15 分钟后重试");
    assert.deepEqual(parseRuleTransferFile(ruleInput), englishRule);
    const chineseState = resolveLinkAvailability({ label: "用户链路", enabled: true, hostsLoaded: true, requiredNodes: [{ id: 17, available: true }] });
    assert.equal(chineseState.status, englishState.status);
    assert.notEqual(chineseState.message, englishState.message);
    assert.equal(setLanguagePreference("auto"), true);
    mock("navigator", { languages: ["fr-FR"] });
    await initializeLanguage("https://panel.example.com");
    assert.equal(requests, 2);
    assert.equal(getLanguage(), "zh-CN");
    mock("fetch", async () => { throw new Error("offline"); });
    await initializeLanguage();
    assert.equal(getLanguage(), "zh-CN");
    // Supported browser languages take priority in auto mode without fetching /api/locale.
    mock("navigator", { languages: ["en-US"] });
    mock("fetch", async () => { throw new Error("supported browser language must not fetch /api/locale"); });
    await initializeLanguage();
    assert.equal(getLanguage(), "en");
    assert.equal(root.lang, "en");
    assert.equal(getLanguagePreference(), "auto");
    assert.equal(values.has(LANGUAGE_STORAGE_KEY), false);
    mock("navigator", { languages: ["zh-CN"] });
    await initializeLanguage();
    assert.equal(getLanguage(), "zh-CN");
    assert.equal(root.lang, "zh-CN");
    assert.equal(setLanguagePreference("zh-CN"), true);
    mock("fetch", async () => { throw new Error("manual selection must not need the server"); });
    await initializeLanguage();
    assert.equal(getLanguage(), "zh-CN");
    // Unsupported browser languages fall back to /api/locale country hints; invalid/legacy fields are ignored.
    assert.equal(setLanguagePreference("auto"), true);
    mock("navigator", { languages: ["fr-FR"] });
    for (const country of [null, "", "INVALID", "<script>", { cn: true }]) {
      mock("fetch", async () => ({ ok: true, json: async () => ({ country, setupLanguage: "en" }) }));
      await initializeLanguage();
      assert.equal(getLanguage(), "zh-CN", "invalid country hint falls back to default language and ignores legacy setupLanguage");
    }
    mock("fetch", async () => ({ ok: true, json: async () => ({ country: "US" }) }));
    await initializeLanguage();
    assert.equal(getLanguage(), "en", "valid non-Chinese country hint selects English for unsupported browser languages");
    let releaseHint!: (value: unknown) => void;
    mock("fetch", () => new Promise(resolve => { releaseHint = resolve; }));
    const staleInitialization = initializeLanguage();
    assert.equal(setLanguagePreference("en"), true);
    await initializeLanguage();
    releaseHint({ ok: true, json: async () => ({ country: "CN" }) });
    await staleInitialization;
    assert.equal(getLanguage(), "en", "a delayed country hint cannot revert a newer manual choice");
    // Deployed HTML supplies the same safe country hint without waiting for a request.
    assert.equal(setLanguagePreference("auto"), true);
    mock("document", { documentElement: root, getElementById: () => ({ textContent: JSON.stringify({ country: "US" }) }) });
    mock("fetch", async () => { throw Error("inline hints must not fetch"); });
    await initializeLanguage();
    assert.equal(getLanguage(), "en");
    // A native/remote panel must not accidentally use the local document hint.
    mock("fetch", async () => ({ ok: true, json: async () => ({ country: "CN" }) }));
    await initializeLanguage("https://native-panel.example");
    assert.equal(getLanguage(), "zh-CN");
    const blocked = { getItem() { throw new Error("disabled"); }, setItem() { throw new Error("disabled"); }, removeItem() { throw new Error("disabled"); } };
    mock("localStorage", blocked);
    assert.equal(setLanguagePreference("en"), true);
    assert.equal(sessionValues.get(LANGUAGE_STORAGE_KEY), "en");
    await initializeLanguage();
    assert.equal(getLanguage(), "en");
    mock("sessionStorage", blocked);
    assert.equal(setLanguagePreference("zh-CN"), false);
  } finally {
    for (const [name, descriptor] of original) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
});

test("language store notifies subscribers reactively and keeps rapid async toggles deterministic", async () => {
  const i18nMod = await import("./index") as Record<string, any>;
  assert.equal(typeof i18nMod.subscribeLanguage, "function", "Expected subscribeLanguage export");
  assert.equal(typeof i18nMod.useLanguage, "function", "Expected useLanguage export");

  const original = new Map<string, PropertyDescriptor | undefined>();
  const values = new Map<string, string>();
  const storage = (map: Map<string, string>) => ({
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => { map.set(key, value); },
    removeItem: (key: string) => { map.delete(key); },
  });
  const mock = (name: string, value: unknown) => {
    if (!original.has(name)) original.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  };
  const root = { lang: "" };
  const previous = getLanguagePreference();
  const observed: string[] = [];
  const unsubscribe = i18nMod.subscribeLanguage(() => { observed.push(getLanguage()); });
  try {
    mock("window", {});
    mock("navigator", { languages: ["zh-CN"] });
    mock("document", { documentElement: root });
    mock("localStorage", storage(values));
    mock("sessionStorage", storage(new Map()));

    setLanguagePreference("zh-CN");
    await initializeLanguage();
    observed.length = 0;

    setLanguagePreference("en");
    await initializeLanguage();
    assert.equal(getLanguage(), "en");
    assert.equal(root.lang, "en");
    assert.deepEqual(observed, ["en"]);

    // Rapid toggle zh-CN -> auto(delayed en) -> zh-CN must settle deterministically on zh-CN.
    setLanguagePreference("zh-CN");
    await initializeLanguage();
    observed.length = 0;

    let releaseSlowHint!: (value: unknown) => void;
    mock("navigator", { languages: ["fr-FR"] });
    mock("fetch", () => new Promise((resolve) => { releaseSlowHint = resolve; }));
    setLanguagePreference("auto");
    const staleEn = initializeLanguage();

    setLanguagePreference("en");
    const midEn = initializeLanguage();

    setLanguagePreference("zh-CN");
    const finalZh = initializeLanguage();

    releaseSlowHint({ ok: true, json: async () => ({ country: "US" }) });
    await Promise.all([staleEn, midEn, finalZh]);

    assert.equal(getLanguage(), "zh-CN");
    assert.equal(root.lang, "zh-CN");
    assert.equal(t("转发规则"), "转发规则");
  } finally {
    unsubscribe();
    for (const [name, descriptor] of original) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
    setLanguagePreference(previous);
    await initializeLanguage();
  }
});

test("transient en.json chunk load failure keeps zh-CN active so English remains retryable", async () => {
  const { registerHooks } = await import("node:module");
  const original = new Map<string, PropertyDescriptor | undefined>();
  const mock = (name: string, value: unknown) => {
    if (!original.has(name)) original.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  };
  const values = new Map<string, string>();
  const storage = (map: Map<string, string>) => ({
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => { map.set(key, value); },
    removeItem: (key: string) => { map.delete(key); },
  });
  const root = { lang: "zh-CN" };
  let failOnce = true;
  const hook = registerHooks({
    resolve(specifier, context, next) {
      if (specifier.endsWith("en.json") && failOnce) {
        failOnce = false;
        throw new Error("transient chunk load failure");
      }
      return next(specifier, context);
    },
  });
  try {
    mock("window", {});
    mock("navigator", { languages: ["zh-CN"] });
    mock("document", { documentElement: root });
    mock("localStorage", storage(values));
    mock("sessionStorage", storage(new Map()));

    const freshUrl = new URL("./index.ts?transient-en-fail-regression", import.meta.url).href;
    const fresh = await import(freshUrl) as typeof import("./index");
    fresh.setLanguagePreference("zh-CN");
    await fresh.initializeLanguage();
    assert.equal(fresh.getLanguage(), "zh-CN");

    // First attempt to switch to English fails transiently: must stay zh-CN so retry is not blocked.
    fresh.setLanguagePreference("en");
    await fresh.initializeLanguage();
    assert.equal(fresh.getLanguage(), "zh-CN");
    assert.equal(root.lang, "zh-CN");
    assert.equal(fresh.t("转发规则"), "转发规则");

    // Subsequent retry succeeds cleanly once chunk load recovers.
    await fresh.initializeLanguage();
    assert.equal(fresh.getLanguage(), "en");
    assert.equal(root.lang, "en");
    assert.equal(fresh.t("转发规则"), "Forwarding Rules");
  } finally {
    hook.deregister();
    for (const [name, descriptor] of original) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
});
