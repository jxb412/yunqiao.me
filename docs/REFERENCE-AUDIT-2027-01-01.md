# 三个参考项目的社区反馈与云桥改进

2027 年 1 月 1 日，北京时间。基线为云桥 [0.6.38](https://github.com/jxb412/yunqiao.me/commit/b7feacbc4d92ab51181fc298262a1158368a6f42)。本轮开发改动见 [7ac8a21](https://github.com/jxb412/yunqiao.me/commit/7ac8a21b49ac5ae8468c266db8abfb5fbbcc46a9) 和 [4d59d76](https://github.com/jxb412/yunqiao.me/commit/4d59d7616e822c3a3c7d054d1ec0baadba2cf31b)。测试包沿用基线版本号，核对时请看构建提交。未更换正式下载或更新清单。

## 结论

客户最容易遇到的三个问题是选错配置目录、模型资料缺失和请求异常后重复等待。本轮给有多个 Claude 安装位置的客户提供了明确选择，补齐有依据的模型信息，改进了长请求、拒绝和工具调用中断的处理。另补充 Windows 多开隔离、便携版更新、WorkBuddy 手动指南和本地用量日期筛选。实际操作见[使用指南](../USER-GUIDE.md)。

最明显的差距仍在 Codex 实例独立登录及网络设置、官方客户端实际加载状态，以及逐个账号的配额管理。下文按反馈来源说明能解决的场景和验证边界。

## 取样方式

| 参考版本 | 调研范围 |
| --- | --- |
| [cc-switch v4.0.67](https://github.com/farion1231/cc-switch/releases/tag/v4.0.67) | 首轮去重后筛选 56 条 PR、52 条 Issue、25 个讨论主题。重点阅读 14 条 PR、8 条 Issue、4 个讨论的正文及相关回复，后续追加核查 WorkBuddy 等反馈。 |
| [Codex++ v2.9.28](https://github.com/BigPizzaV3/CodexPlusPlus/releases/tag/v2.9.28) | 筛选 60 条近期 PR 和 100 条社区动态，后者含 PR。未启用 GitHub Discussions，核对了 Issue、PR 及维护者回复。 |
| [magpie v0.1.8155](https://github.com/yetone/magpie/releases/tag/v0.1.8155) | 首轮检查 5 个发布、20 条提交、70 条近期 PR、100 条近期 Issue，另看当时开放的 11 条和近期关闭的 25 条 PR。复查时追加核对了 [8154 至 8155 的差异](https://github.com/yetone/magpie/compare/v0.1.8154...v0.1.8155)。未启用 Discussions，社区证据限于公开内容。 |

不同列表有重叠，未相加为总需求数。先筛标题和摘要，再读与云桥直接相关的正文、评论、提交及发布说明。以下状态按查阅时记录，开放 PR 表示有人提出实现，合并后是否已进入安装包还需查对应发布记录。此前的功能盘点见 [12 月 29 日复查](REFERENCE-AUDIT-2026-12-29.md)。

## cc-switch

| 上游证据 | 云桥核对结果与改进 |
| --- | --- |
| [输入模型 ID 后填充参数](https://github.com/farion1231/cc-switch/commit/6a5095e53ed5a09bb3bc33762b0bd43cb214a3e6)、[手填资料不完整 #5234](https://github.com/farion1231/cc-switch/issues/5234) | **已改**。供应商预设、接口地址、协议和模型 ID 相符才补齐缺失的窗口、最大输出、工具、视觉、推理能力。保留已有值，包括明确关闭的能力。未把模型同名当作能力相同的证据。 |
| [LiteLLM #7040](https://github.com/farion1231/cc-switch/pull/7040)、[接口错误 #6912](https://github.com/farion1231/cc-switch/pull/6912) 均关闭未合并 | **已改**。从列表分页中补齐有效模型资料，处理 HTTP 200 内的业务失败。保留本地模型和同步期间的手动编辑。小额价格可输入六位小数。 |
| [Windows 重启隔离 #11044](https://github.com/farion1231/cc-switch/pull/11044) 已合并 | **已改**。重启默认 Codex 时，跳过显式传入其他 `--user-data-dir` 的实例。核对默认目录、商店包、目录联接和插件调试。仅用环境变量隔离、无可识别命令行标记的外部进程仍难区分。 |
| [空工具描述 #7462](https://github.com/farion1231/cc-switch/pull/7462)、[大请求 #11214](https://github.com/farion1231/cc-switch/issues/11214) 及 [#11218](https://github.com/farion1231/cc-switch/pull/11218) 开放 | **已改**。跨协议转换时用工具名补空描述。网关对模型请求采用 32 MiB 限制，对管理 RPC 采用 4 MiB 限制，同时检查传输数据和解压后的大小。HTTP 413 给出减少音视频附件、工具输出、压缩或新开会话的建议。跳过同一供应商的其他密钥，按路由规则考虑其他端点。 |
| [WorkBuddy #11254](https://github.com/farion1231/cc-switch/issues/11254) 开放 | **已改**。本地网关手动指南允许切换 `/v1/responses`，默认仍用 Chat。仅在客户的 WorkBuddy 版本能选 Responses 时适用。[腾讯说明](https://www.workbuddy.cn/docs/workbuddy/From-Beginner-to-Expert-Guide/Function-Description/Model)未给出支持 Responses 的最低版本，单独切换 URL 不能改变报文协议。 |
| [TOML 空占位 #11250](https://github.com/farion1231/cc-switch/pull/11250) 开放、[供应商代理 #11197](https://github.com/farion1231/cc-switch/pull/11197) 已合并、[多密钥讨论 #11082](https://github.com/farion1231/cc-switch/discussions/11082) | **已有**。支持按供应商设置代理和多个密钥。为 `base_url`、`wire_api` 空占位补上独立 TOML 解析和恢复验证。 |
| [模型只显示一个 #11185](https://github.com/farion1231/cc-switch/discussions/11185)、[仍走官方账号 #10965](https://github.com/farion1231/cc-switch/discussions/10965)、[旧进程未刷新 #7700](https://github.com/farion1231/cc-switch/issues/7700) | **部分覆盖**。已有官方切回、配置预览、模型目录兼容提示和重启。写入成功只能证明文件已更新。客户端是否加载、账号是否允许显示、上游是否支持该档推理，还需分别验证。 |
| [MCP 导入讨论 #11152](https://github.com/farion1231/cc-switch/discussions/11152)、[Gemini 内置 agy 的作者说明](https://github.com/farion1231/cc-switch/pull/11211#issuecomment-8251990385)、已合并的[年度报告 #11190](https://github.com/farion1231/cc-switch/pull/11190) | **仍有差距**。可增加 VS Code MCP JSON 层级识别、CLI 来源标记、年度汇总。Gemini 自带的辅助程序不能证明已安装 Antigravity 桌面版。 |

## Codex++

| 上游证据 | 云桥核对结果与改进 |
| --- | --- |
| [便携版更新变成安装版 #3988](https://github.com/BigPizzaV3/CodexPlusPlus/issues/3988) 已关闭 | **已改**。云桥根据 Windows 启动器运行信息和程序路径交叉判断便携 EXE，匹配同架构便携包。官网备用会先核对版本、安装包 SHA-256 和清单。安装版在 GitHub 只传完便携包时可以从官网取安装包。ZIP 解压目录不按 NSIS 便携启动器识别，更新仍由用户点击下载。 |
| [用量统计 #4052 及维护者回复](https://github.com/BigPizzaV3/CodexPlusPlus/issues/4052#issuecomment-8247873006) | **已改**。为网关和本机 Codex 用量增加“今天”。按电脑本地零点划分，处理跨午夜与夏令时。保留首次显示 14 天的习惯，记住用户选定的范围。缓存细分依赖上游提供真实数据。 |
| [内联表 #4054](https://github.com/BigPizzaV3/CodexPlusPlus/pull/4054)、[hooks 数组表 #4056](https://github.com/BigPizzaV3/CodexPlusPlus/pull/4056)、[供应商 Gemini 菜单 #4065](https://github.com/BigPizzaV3/CodexPlusPlus/pull/4065) 均开放 | **已有**。云桥配置合并已有相应结构的回归用例，支持 Gemini。格式已损坏时支持先预览、另行备份再重建。多文件操作保留已写入部分，由用户决定是否手动恢复。 |
| [启动代理 #4020](https://github.com/BigPizzaV3/CodexPlusPlus/pull/4020) 已合并、[多开 Local 登录 #4048 回复](https://github.com/BigPizzaV3/CodexPlusPlus/issues/4048#issuecomment-8247873847) | **部分覆盖**。多开已有独立配置、模型和密钥。供应商出站代理只作用于对应请求，仍缺每个 Codex 进程独立设置启动代理。上游的 Local 登录与官方 OAuth 语义不同，未将其视作通用的官方多账号登录。 |
| [混合协议压缩 #4039](https://github.com/BigPizzaV3/CodexPlusPlus/issues/4039)、[缓存前缀 #4066](https://github.com/BigPizzaV3/CodexPlusPlus/issues/4066)、[失效线程 #4060](https://github.com/BigPizzaV3/CodexPlusPlus/pull/4060) | **部分覆盖**。可转换摘要支持跨模型处理。无法转换的原生会话状态须留在原模型，无法满足时返回 409。未发现压缩强制写入 `parallel_tool_calls=false` 的同一逻辑。缺少真实长会话的缓存命中率对比，线程关闭后也不会无条件重发首条消息。 |
| [同名模板缺失 #4064](https://github.com/BigPizzaV3/CodexPlusPlus/issues/4064) 开放 | **部分覆盖**。核对 [多开模型目录](../src/core/codexInstances.ts) 和 [本地模型资料](../src/core/agents/nativeModelMetadata.ts)。根据型号寻找可核实的本机资料，缺失时保守回退。仍需在界面显示模板来源、缺失原因和客户端最终可选档位。 |

## magpie

| 上游证据 | 云桥核对结果与改进 |
| --- | --- |
| [工具调用中断 #11760](https://github.com/yetone/magpie/issues/11760) 开放 | **已改**。跨协议转成 Responses 时，长度耗尽、内容过滤、错误、缺结束帧或上游误报完成，都不能把半截参数补成有效调用。有效并行调用、已生成的文本和上报的用量可以保留。保留原生协议透传行为，客户端仍需能处理原生中断。 |
| [显式关闭推理 #11979](https://github.com/yetone/magpie/issues/11979) 开放 | **已改**。兼容 `enable_thinking`、`thinking.type` 和推理强度字段。区分未指定和明确关闭，避免向要求正推理档位的旧型号强发 `none`。 |
| [内容拒绝反复重试 #12080](https://github.com/yetone/magpie/issues/12080)、[8155 路由修复](https://github.com/yetone/magpie/commit/7b9e0dbdb200e4f4b3809242d9844d27a6de4645) | **已改**。magpie 遇到特定输入图片被拒时会跳过其他 Gemini 账号。云桥对识别到的明确策略拒绝停止本轮转发，包括其他厂商。HTTP 400 和跨协议流式错误向 Responses 返回 `invalid_prompt` 与 `content_filter`，不因此降低供应商健康状态。普通参数错误仍可按配置切换。 |
| [Claude 多目录 #12060](https://github.com/yetone/magpie/issues/12060) 开放、[损坏配置 #1242](https://github.com/yetone/magpie/pull/1242) 已合并 | **已改**。Windows 普通版和商店版目录并存时由用户核实选择。桌面界面提交位置 ID，主进程重新验证目录，预览与待写文件绑定。连接、诊断、切回官方、备份恢复都核对原目录。Web 端不能指定位置。未按最后修改时间猜测运行版本。 |
| [套餐窗口 #1181](https://github.com/yetone/magpie/pull/1181) 已合并、[额度预测 #977](https://github.com/yetone/magpie/pull/977)、[本机 HTTPS #1331](https://github.com/yetone/magpie/pull/1331)、[独立升级 CLI #930](https://github.com/yetone/magpie/pull/930) 开放 | **仍有差距**。云桥已有费用、余额和用量记录。缺少按账号展示重置窗口、预测可用时长、为要求 HTTPS 的应用提供本地接入，以及清楚区分 CLI 与桌面版的独立升级流程。 |
| [嵌套重试 #12064](https://github.com/yetone/magpie/issues/12064)、[后台压缩与前台并发 #12092](https://github.com/yetone/magpie/issues/12092) | **待验证**。网关可控制自身重试，外层客户端、远程代理还可能分别重试。云桥 HTTP 链路与上游持久 WebSocket 实现不同，不能据此认定存在同一问题。 |

## 接下来最需要补什么

| 顺序 | 缺口 | 建议的验收标准 |
| --- | --- | --- |
| 1 | 客户端配置已保存，但运行中的模型和账号未切换 | 独立显示配置已写入、进程已重启、目标模型已加载三种状态。区分旧进程、目录不符、账号过滤和模型缺少模板。检测不可用时仍允许备份和配置。 |
| 2 | 多开实例的独立登录与网络 | 使用官方授权入口，分别验证取消、重新授权、选错账号和代理失效。一个实例的操作不改变其他实例的状态。 |
| 3 | 长会话与多层重试 | 按一次用户对话关联客户端和网关尝试次数。用压缩前后的请求计数、缓存命中、耗时和重复工具调用验证是否改善，避免未经确认的消息重放。 |
| 4 | 按账号展示额度 | 区分已确认的套餐、余额、重置时间和本地估算。上游未提供的数据保持未知。 |
| 5 | 客户端和扩展接入 | 为 VS Code MCP 导入、内置 CLI 和独立客户端分别展示检测来源、配置位置和还原预览。 |

## 夜间检查与人工复查的区别

12 月 31 日的夜间任务已采集三个仓库的资料并生成[云桥 PR #40](https://github.com/jxb412/yunqiao.me/pull/40)。当时 Windows 和 Intel Mac 检查通过，Apple Silicon 作业没有分配到运行机器。复查时 PR 仍开放。本轮采用其中的流式错误顺序修复和相应测试，又增加了取消、错误帧、用量及会话路由检查。未采用该 PR 的版本变更，未修改夜间任务或生产环境。

[采集程序](../scripts/nightly_upstreams.py)每个仓库的每类来源最多保留 5 个样本，按时间分散选取。采集完成说明对应来源读取成功，不能据此认定已逐条审阅所有需求。本轮人工检查扩大了样本并核实正文和回复。可优先为高频配置故障、数据恢复、重复请求等主题补充单独的待复查清单。

## 验证记录

[GitHub Actions 桌面构建 53025250136](https://github.com/jxb412/yunqiao.me/actions/runs/53025250136) 使用代码提交 `4d59d761`。Windows x64、macOS Intel、macOS Apple Silicon 和 PHP 作业均通过。三份桌面测试产物均已上传，iOS 未在此次桌面构建中运行。Windows 独立运行机还通过了客户端未运行时的打包验收，覆盖历史文件和索引的备份、修复及恢复。后续提交仅补充本文与 README 入口。

| 环境 | 检查内容与结果 |
| --- | --- |
| Windows x64 | [核心套件](../scripts/test-core-all.mjs) 73 组通过。重点包含配置恢复、官方切换、云端同步、网关 174 项、路由 59 项、[工具中断与推理转换](../scripts/test-truncated-tools.mjs)。[原生进程检查](../scripts/test-client-lifecycle-native.mjs) 13 项通过，使用临时测试进程。 |
| 界面与桌面窗口 | 本地 16 套界面回归通过，另测 WorkBuddy 手动指南。追加测试包括安装版与便携版官网备用路径、日期筛选、Claude 配置目录、模型补全。Windows 原生 Electron 窗口 4 项通过。 |
| 本机 Windows 便携 EXE | 在独立检出目录按锁文件安装依赖并核对启动模板。真实客户端运行中，初次按空闲场景检查时发现历史任务延后，继而按占用场景运行 [19 项打包验收](../scripts/test-packaged.py)、[12 项共存界面检查](../scripts/test-coexist-ui.py)、[6 项并发启动和清理检查](../scripts/test-portable-startup.py)，全部通过。核对 188 个资源。配置保存、重配及恢复成功，历史记录和索引字节保持原状。 |
| Codex CLI 0.179.0 | 真实 CLI 对接本机模拟上游，模型目录 4 个场景、直连与网关及共存 7 项、自动压缩 2 项通过。已验证即时处理历史和延后处理两种路径都能恢复对话。该版本拒绝旧式 profile 表，独立 profile 文件测试通过，未自动转换旧文件。 |
| 更新来源 | 用现有正式版启动器隔离核对运行信息，以较低版本号模拟更新检查并读取公开发布信息。安装版和便携版业务 32 项、界面 21 项通过。旧版不会因服务端更新自动获得本轮代码，未执行覆盖安装。 |
| macOS Intel 和 Apple Silicon | 核对了[同一提交的原生构建](https://github.com/jxb412/yunqiao.me/actions/runs/53025250136)上传的两份验收报告。两种架构均为 18 项通过，覆盖配置应用与恢复、历史备份、修复及恢复，各核对了 188 个资源文件。 |

### 在实际便携包中追加验证的操作

使用隔离的测试目录和虚构供应商。便携测试包 SHA-256 为 `268275a3886fdb2c890a31cc4c079777c16eb41d7507a80fe32cb69c54f0d415`。该值只对应本地未签名的测试构建。

1. 普通版和商店版 Claude 配置同时存在。向导首次预览要求选择目录，两份原文件均未变化。选择商店版后保存，原有偏好保留，普通版目录没有改动。手动恢复后两个原文件逐字节一致。
2. 在隔离的商店版目录放入无法解析的 JSON。通过“预览全新配置”核对变更，确认原文件未动。点击“备份并全新写入”后得到有效配置，手动恢复后可找回损坏文件的原始字节。
3. 在隔离的 Codex 配置目录放入语法错误的 TOML。通过上述步骤重建，用独立 TOML 解析器核对上下文窗口 272000、自动压缩阈值 244800。登录文件保持原样。再手动恢复，原配置字节一致。
4. 用量范围切至“今天”，改看本机 Codex 数据，再离开并重新进入页面，选中的范围保留。
5. 在 WorkBuddy 向导中分别选用 Chat 和 Responses，按显示的接口地址与带供应商前缀的模型 ID 请求本地网关。两条路径均得到模拟 Responses 服务返回的预期回答，服务合计收到两次请求。

本轮不使用客户真实登录、实际付费模型或生产服务器写入。Claude 的双目录场景使用隔离文件，未在两个渠道的正式客户端同时登录验证。WorkBuddy 的检查覆盖云桥向导、地址、复制结果和网关，未用 WorkBuddy 客户端实机对话。测试项目有交叉，不能把通过数相加视为覆盖全部客户环境。
