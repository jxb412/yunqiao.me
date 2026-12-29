# 参考项目对照检查

检查时间是 2026 年 12 月 19 日。检查对象是云桥当前分支和三个公开参考项目的 Releases、默认分支提交、Issues、PR 及可访问的讨论内容。检查没有读取或写入任何服务器凭据、Git 凭据或真实 API 密钥。

## 已补上的问题

- Gemini 原生工具调用的 `thoughtSignature` 会在请求、普通响应和流式响应中保留。跨到 OpenAI Chat 等其他协议时不会把这个字段带过去。
- 网关用量记录保存客户端提供的 `reasoning_effort`。用量页面会显示 `off`、`low`、`medium`、`high` 或未提供时的 `—`。

## 仍然存在的差距

| 优先级 | 现状 | 影响 | 参考依据 |
| --- | --- | --- | --- |
| 高 | 第三方 Codex 历史连接的 `compact` 端点仍返回 501。官方共存连接可以压缩。 | 长会话不能通过该入口完成压缩。 | [cc-switch PR #10368](https://github.com/farion1231/cc-switch/pull/10368)，[云桥 server.ts](../src/core/gateway/server.ts) |
| 中 | Codex 多开实例没有按实例唤回窗口的入口。 | 窗口最小化或隐藏后，用户难以找回指定实例。 | [CodexPlusPlus issue #3843](https://github.com/BigPizzaV3/CodexPlusPlus/issues/3843) |
| 中 | 历史页只扫描当前 `CODEX_HOME`，不会把每个独立多开实例的会话库汇总到同一页。 | 多开后的会话需要切换资料目录后分别查看。 | [CodexPlusPlus v2.9.14-beta.1](https://github.com/BigPizzaV3/CodexPlusPlus/releases/tag/v2.9.14-beta.1) |
| 中 | 桌面扩展的调试连接断开后需要手动重新连接。 | 客户端重启或调试目标更新后，插件功能可能暂时不可用。 | [CodexPlusPlus commit](https://github.com/BigPizzaV3/CodexPlusPlus/commit/dadfea61bd6167b5619968cd3487942e0972aa14) |
| 中 | 同一供应商密钥下的 429 冷却是密钥级别。 | 一个模型被限流时，同一密钥的其他模型也会短暂避开。 | [Magpie commit](https://github.com/yetone/magpie/commit/7f2831cdbca948a012f4a80f91d25e843fcc0639) |
| 低 | 没有实现 Pi 使用的 Google Interactions 路由。 | 只支持 Interactions 的调用方不能使用当前网关。 | [Magpie release v0.1.6771](https://github.com/yetone/magpie/releases/tag/v0.1.6771) |
| 低 | 一个供应商当前只有一个协议和一个基础地址，不能把同一服务的多个协议模型目录合并。 | 多协议中转需要拆成多个供应商配置。 | [Magpie PR #1006](https://github.com/yetone/magpie/pull/1006) |

## 夜间检查状态

计划任务仍存在，下一次按任务配置在北京时间 22:30 运行。最近几次报告没有完成候选评估，原因是本机配置的 Responses 供应商返回 HTTP 502。脚本已经对 502、503、504 做两次延迟重试，但重试后仍失败会保留失败报告，不会伪造更新成功。当前发布页仍是 0.6.33。

## 验证

- `pnpm.cmd test` 全量套件通过。
- `pnpm.cmd build` 通过。
- `python scripts/test-usage-ui.py` 通过 9 项浏览器检查。
- `python scripts/test-client-history-switch-ui.py` 通过 16 项浏览器检查，`browserErrors` 为空。
- `git diff --check` 通过。
