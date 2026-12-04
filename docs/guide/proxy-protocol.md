# PROXY Protocol

PROXY Protocol 用于在多级转发链路中传递用户的真实来源 IP，使后端服务能够识别客户端的实际地址，而不是中间节点的地址。

普通转发时，后端看到的是入口机或出口机的 IP。开启并正确配置 PROXY Protocol 后，真实 IP 信息会随数据流一起传递，后端即可获取客户端的原始地址。

---

## 工作原理

PROXY Protocol 通过在 TCP 连接建立后、业务数据发送前，插入一行包含来源 IP/端口和目标 IP/端口的头部信息来传递真实 IP。接收方解析该头部后，可将其中的地址用作客户端真实地址。

典型链路示意：

```text
用户 -> 中转（入口）-> 落地（出口）-> 后端服务
```

在这条链路中：

- 中转（入口）负责**发送** PROXY Protocol 头，将用户真实 IP 告知下一跳。
- 落地（出口）负责**接收**该头，并可选择继续向后端**发送**。
- 后端服务需要支持 PROXY Protocol，才能正确读取真实 IP。

---

## 配置项说明

PROXY Protocol 在服务端运行时、规则批量导入及兼容配置中针对 TCP 转发提供支持（当前简化的新建资源表单默认关闭，可在规则/隧道级别或导入已有配置时保留对应设置）：

| 配置项 | 含义 |
| --- | --- |
| 入口接收（`proxyProtocolReceive`） | 接收上一跳（如反代、CDN 或上游中转）传来的 PROXY Protocol 真实 IP 头 |
| 发送到目标（`proxyProtocolSend`） | 将客户端真实 IP 通过 PROXY Protocol 头发送给下游/后端服务 |
| 协议版本（`proxyProtocolVersion`） | 支持 PROXY Protocol `v1`（文本）或 `v2`（二进制） |

> **说明**：当前版本已移除独立的「出口接收入口」（`proxyProtocolExitReceive`）与「出口发送到目标」（`proxyProtocolExitSend`）选项（服务端会显式拒绝此类参数）。对于 GOST 隧道规则，入口侧启用发送后，PROXY Protocol 头会随转发数据流透明穿越隧道直达目标后端，无需在出口侧单独配置。

---

## 推荐配置

### 上游已携带 PROXY Protocol 头

适用于上游反代或上级转发本身已通过 PROXY Protocol 传入真实 IP 的场景：

1. 开启**入口接收**（`proxyProtocolReceive`），解析上游提供的真实 IP。
2. 若后端服务支持 PROXY Protocol，开启**发送到目标**（`proxyProtocolSend`），将真实 IP 透传给后端；若后端不支持，则保持关闭（此时入口会剥离 PROXY 头，向后端发送普通 TCP 数据）。

### 上游为普通 TCP 连接

适用于用户直接连接入口，上游不携带 PROXY Protocol 头的场景：

1. **入口接收保持关闭**，由入口连接地址自动获取客户端真实 IP。
2. 若后端服务支持 PROXY Protocol（如 Nginx `proxy_protocol on`、HAProxy 等），开启**发送到目标**（`proxyProtocolSend`）。

### 搭配协议防护（Protocol Guard）使用

当规则同时启用了协议防护与 PROXY Protocol 时，协议防护监听器会在入口侧透明处理 PROXY Protocol 头：开启入口接收时先解析真实来源 IP 再执行协议检测与限速，并按需向本地后端或目标继续发送 PROXY 头。

---

## 兼容性说明

| 维度 | 说明 |
| --- | --- |
| 协议支持 | 仅适用于 TCP，UDP 不支持 PROXY Protocol |
| 后端要求 | 开启发送到目标时，后端服务必须显式支持 PROXY Protocol（如 Nginx `proxy_protocol on`、HAProxy 等） |
| 面板限制 | 不支持的转发方式或场景下，面板会自动禁用或拒绝相关开关 |
| 多级转发链 | 转发链中第 1 跳按组配置的接收/发送生效；当开启发送时，后续中转跳会自动承接并透传，避免重复封装或丢弃 PROXY 头 |

---

## 常见误区

- **后端不支持时不要开启发送到目标**：后端会将 PROXY 头当作业务数据处理，导致连接异常或协议解析错误。
- **上游未发送时不要开启入口接收**：入口会等待一个并不存在的 PROXY 头，导致连接挂起或解析失败。
- **UDP 流量无效**：PROXY Protocol 不适用于 UDP，UDP 转发无法通过此方式传递真实 IP。
- **不要尝试启用旧版出口独立开关**：出口侧独立的 `proxyProtocolExitReceive` / `proxyProtocolExitSend` 已不再支持，隧道场景只需在入口/规则侧配置接收与发送即可。

