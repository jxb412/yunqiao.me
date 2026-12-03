# 云桥 AI 0.6.22

修复在 Anthropic Messages 与 OpenAI Chat Completions、Responses 之间转换时，客户端显示的输入和缓存用量不准确的问题。流式结算按字段保留分段到达的计数，缓存输入按目标协议口径返回。

修复 Anthropic 工具结果中的截图转到支持视觉的 Chat 上游时退化为占位文本的问题。重新编码的请求会先连续发送并行工具的结果，再在用户消息中按顺序携带图片。原生透明转发遵循原有行为。

修复夜间检查在检出主分支时下载完整历史导致超时的问题。新检出只下载当前所需提交，超时会清理本次创建的临时目录并重试一次。在 Windows 上配置了本机系统代理时，Git 可在此次任务中对项目地址使用该代理，并保留已有 Git 代理与排除设置。

[Claude 客户端缓存计数反馈](https://github.com/farion1231/cc-switch/issues/10283) · [Codex++ 用量修复](https://github.com/BigPizzaV3/CodexPlusPlus/pull/3387) · [Magpie 的工具图片修复](https://github.com/yetone/magpie/commit/ed1148ab9bbce8c0d01f13db285b11ad85020c8b)

[下载 0.6.22](https://github.com/jxb412/yunqiao.me/releases/tag/v0.6.22) · [安装说明](https://github.com/jxb412/yunqiao.me/blob/v0.6.22/INSTALLATION.md) · [使用指南](https://github.com/jxb412/yunqiao.me/blob/v0.6.22/USER-GUIDE.md)
