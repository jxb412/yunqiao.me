# 云桥与 magpie 功能核对

[复查总表和本轮修复](REFERENCE-AUDIT-2026-12-29.md)

北京时间 2026-12-29 20:05 读取 [正式版 v0.1.7983](https://github.com/yetone/magpie/releases/tag/v0.1.7983)，与当时 main [033d72c31](https://github.com/yetone/magpie/commit/033d72c31a9812fd084d2d6b77fc4dfc973495f3) 相同。云桥基线为 0a39950 及当前工作区，以下判断针对本次审查开始时。检查限于公开资料、源码和本地模拟，不代表完成两款产品的实机互通。

## 近期动态

- [v0.1.7983](https://github.com/yetone/magpie/releases/tag/v0.1.7983) 在 Skydive 内部出错时隔离单个会话，作者注明是预防措施。云桥没有同一模块，不列成云桥现存故障。
- [v0.1.7982](https://github.com/yetone/magpie/releases/tag/v0.1.7982) 发布插件嵌入和重排模型声明，关联 [已关闭的 #10417](https://github.com/yetone/magpie/issues/10417)。[v0.1.7978](https://github.com/yetone/magpie/releases/tag/v0.1.7978) 允许用户为请求钩子指定最长 5 分钟等待。[v0.1.7977](https://github.com/yetone/magpie/releases/tag/v0.1.7977) 修复横向及倒置图片文字遮蔽。[v0.1.7975](https://github.com/yetone/magpie/releases/tag/v0.1.7975) 对聊天与 Artifact 保留的回复部分及字节设上限。
- 已合并 PR 包括 [#1181 按路由密钥显示套餐窗口](https://github.com/yetone/magpie/pull/1181) 和 [#1242 保留损坏的 JSON 配置](https://github.com/yetone/magpie/pull/1242)。[开放 PR](https://github.com/yetone/magpie/pulls?q=is%3Apr+is%3Aopen) 共 11 条，含 [#977 预测额度能否用到重置时](https://github.com/yetone/magpie/pull/977)、[#1074 存档和 OTLP 脱敏](https://github.com/yetone/magpie/pull/1074)、[#930 Windows Codex CLI 更新说明](https://github.com/yetone/magpie/pull/930)。[#1222 Gemini 空回复转移](https://github.com/yetone/magpie/pull/1222) 已关闭未合并。PR 状态只说明该请求进度，不排除已有其他实现。
- 开放 Issues 包括 [#11876 Claude 切回后旧会话不能续聊](https://github.com/yetone/magpie/issues/11876)、[#11870 第三方模型用量被归到官方账号](https://github.com/yetone/magpie/issues/11870)、[#11874 多账号隔离](https://github.com/yetone/magpie/issues/11874)、[#11873 并发会话闲置时间](https://github.com/yetone/magpie/issues/11873)、[#11863 限权网关密钥对资源库的权限](https://github.com/yetone/magpie/issues/11863)。用作回归场景，云桥是否存在同类问题待验。
- [Discussions](https://github.com/yetone/magpie/discussions) 未启用，仓库元数据 has_discussions=false，接口返回 HTTP 410。未读取 Discord 或非公开讨论。

## 覆盖与客户影响

| 功能与参考依据 | 云桥现状 | 影响与对应代码 |
| --- | --- | --- |
| [四协议代理](https://github.com/yetone/magpie/blob/v0.1.7983/internal/gateway/ir.go#L1-L20) | 已实现基础互转 | Anthropic Messages、OpenAI Chat、Responses、Gemini 均有 JSON/SSE 适配。src/core/protocol/index.ts 及各编解码器，gateway/server.ts。签名、跨端续聊等专有参数仍需分别验证。 |
| [顺序、轮换、权重](https://github.com/yetone/magpie/blob/v0.1.7983/internal/provider/routing.go#L26-L35) | 已实现 | gateway/router.ts:36–90、179–219。成员与密钥的权重分开，冷却过滤。云桥采用周期分配，短时流量可成簇。 |
| [用量、配速、智能选择](https://github.com/yetone/magpie/blob/v0.1.7983/README.md#L176-L188) | 部分 | router.ts:220–247，Groups.tsx:7–12。usage 按本次网关成功次数，pace 按供应商窗口最高使用率，smart 按失败次数与优先级。providerBalance.ts:174 将余额写独立缓存，未发现自动回填 quota.windows，缺窗口时不能按剩余时间和额度调度。 |
| [会话留在回答账号](https://github.com/yetone/magpie/blob/v0.1.7983/README.md#L188) | 部分 | gateway/sessionAffinity.ts 用供应商和模型哈希记忆，支持本次运行及 30 天。密钥仍轮换，跨密钥的缓存和账号一致性待验。 |
| [模型限流](https://github.com/yetone/magpie/commit/7f2831cdbca948a012f4a80f91d25e843fcc0639) | 部分 | 基线 server.ts:749–761、router.ts:254 处理 Retry-After、密钥冷却和后备尝试。检查时单模型 429 也会影响同一密钥的其他模型。本轮已处理上游明确指明模型的限流。参考提交针对 agy-tui，不能套用到所有普通 429。 |
| [并发与排队](https://github.com/yetone/magpie/blob/v0.1.7983/internal/gateway/concurrency.go#L16-L23)、[每分钟请求](https://github.com/yetone/magpie/blob/v0.1.7983/internal/gateway/rpm.go) | 缺失 | 未见同类按账号或密钥的并发队列和 RPM 预算。云桥 maxOutput 是单次输出上限，不解决多人叠加。 |
| [速度、价格、适配上下文](https://github.com/yetone/magpie/blob/v0.1.7983/internal/provider/routing.go#L36-L79)、嵌套组和意图分流 | 缺失 | store/types.ts:69–85 和 router.ts:179–247 仅六种模式、供应商和模型成员。 |
| [订阅多账号和多 Key](https://github.com/yetone/magpie/blob/v0.1.7983/README.md#L165-L174) | 部分 | 云桥多 API Key 与故障转移已实现。localClients.ts、gateway/coexist.ts 主要是官方身份识别及 Codex 共存。无证据表明 Claude 等官方订阅能作为多账号网关池自动轮转。 |
| [配置切换、导入及恢复](https://github.com/yetone/magpie/blob/v0.1.7983/README.md#L111-L113) | 部分 | agents/adapters.ts、agents/configFiles.ts、localClients.ts 提供按客户端预览、原子写入、备份、手动恢复。部分应用为手动指南，未验证对所有格式保留原有注释与排版。 |
| [隐私遮蔽](https://github.com/yetone/magpie/blob/v0.1.7983/README.md#L132-L150) | 部分 | plugins/masking.ts:40–118 实现文本、工具输入与返回、回复还原。未见图片 OCR、细分规则和脱敏审计页。含密钥截图仍应先自行遮盖，直连不经过网关。 |
| [中间件和供应商插件](https://github.com/yetone/magpie/blob/v0.1.7983/README.md#L212-L243) | 部分 | plugins/middleware.ts:202–293 支持内置规则、自定义同步 onRequest，执行上限 100 ms。未见通用 onEvent、onResponse、插件账号登录或嵌入/重排模型端点。桌面增强插件另属功能。 |
| [Web 控制台和局域网](https://github.com/yetone/magpie/blob/v0.1.7983/README.md#L269-L276) | 部分 | gateway/server.ts:190–217、328，security.ts:5–43。支持 Web 控制台、远程动作白名单与令牌。未见各人独立限额、撤销或分角色管理，勿把管理员令牌作为多人分发凭据。 |
| [CLI/TUI](https://github.com/yetone/magpie/blob/v0.1.7983/README.md#L64-L77) | 部分 | package.json:22 与 src/main/gateway-cli.ts 有无界面启动及 --host、--port、--data。未见 magpie 同类的 provider/group/quota 管理子命令和 TUI。 |
| [用量与同步](https://github.com/yetone/magpie/blob/v0.1.7983/README.md#L254-L276) | 部分 | 云桥有 Usage.tsx、providerBalance.ts、configBackup.ts。未发现可用的 OTLP 外发、S3 和 GitHub 加密同步流程，仅 WebDAV 字段不能证明同步可用。 |

本轮补测单模型与全局限流、并发竞态和兜底转发，详见总表。仅在本机模拟上游，不涉及实际账号。
