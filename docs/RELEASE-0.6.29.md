# 云桥 AI 0.6.29

- **用量与账单**新增“昨天”。按运行云桥的电脑的本地日期汇总调用数、Token 和估算费用，请求日志仅显示该日最新的 200 条。切换夏令时时仍以本地零点为界。[Codex++ 社区需求](https://github.com/BigPizzaV3/CodexPlusPlus/issues/3725)
- **多轮工具对话**通过云桥从 Responses 转为 Chat 时，会将同一轮完整匹配的工具结果放回工具调用后面，再接上期间收到的用户消息。修复严格校验工具顺序的上游在续聊时报 400 的问题。[cc-switch 问题记录](https://github.com/farion1231/cc-switch/issues/10599)
- **CLI 安装识别**增加 pnpm 全局目录。即使从桌面打开云桥时没有继承终端的 PATH，也能查找 pnpm 安装在常见目录中的命令行客户端。[magpie 社区反馈](https://github.com/yetone/magpie/issues/5765)
- **Codex 网关模型目录**调整视觉能力时只更改图像输入标记。对于原生缓存已声明支持音频输入的 gpt-6.3-astra，打开或关闭视觉能力都会保留已有音频标记。

[下载 0.6.29](https://github.com/jxb412/yunqiao.me/releases/tag/v0.6.29) · [安装说明](https://github.com/jxb412/yunqiao.me/blob/v0.6.29/INSTALLATION.md) · [Mac 提示“已损坏”](https://github.com/jxb412/yunqiao.me/blob/v0.6.29/INSTALLATION.md#macos-first-open) · [Git 源码安装](https://github.com/jxb412/yunqiao.me/blob/v0.6.29/INSTALLATION.md#install-from-git) · [使用指南](https://github.com/jxb412/yunqiao.me/blob/v0.6.29/USER-GUIDE.md)
