# 云桥 AI 0.6.31

- 修复 Codex、Claude 等客户端经云桥调用 Gemini 时，工具参数含数字或布尔枚举可能返回 HTTP 400 的问题。Gemini 客户端发来的 JSON Schema 工具参数在跨协议转换时也会保留。
- 修复部分兼容 OpenAI 的供应商同步模型时只显示第一页的问题。供应商返回下一页游标时，云桥会继续读取，分页中断时会保留原有模型列表。
- 修复流式对话的用量统计。部分兼容 OpenAI 的供应商以字符串返回 token 数量，云桥现在会按数值相加，并保留空尾帧之前收到的有效用量。

相关反馈：[cc-switch #10706](https://github.com/farion1231/cc-switch/issues/10706) · [magpie #10593](https://github.com/yetone/magpie/issues/10593) · [cc-switch #10673](https://github.com/farion1231/cc-switch/pull/10673)

[下载 0.6.31](https://github.com/jxb412/yunqiao.me/releases/tag/v0.6.31) · [安装说明](https://github.com/jxb412/yunqiao.me/blob/v0.6.31/INSTALLATION.md) · [Mac 提示“已损坏”](https://github.com/jxb412/yunqiao.me/blob/v0.6.31/INSTALLATION.md#macos-first-open) · [Git 源码安装](https://github.com/jxb412/yunqiao.me/blob/v0.6.31/INSTALLATION.md#install-from-git) · [使用指南](https://github.com/jxb412/yunqiao.me/blob/v0.6.31/USER-GUIDE.md)
