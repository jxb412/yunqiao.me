# 云桥 AI 0.6.27

对于未指定消息阶段的第三方模型回复，仅当整条消息是独立的浏览器完成标记时，才将其归为客户端处理的 commentary，避免把标记本身当作最终答复。此规则同时适用于普通响应和流式响应；正文或代码块中引用的标记仍作普通文本处理，模型明确指定的阶段保持不变。

https://github.com/BigPizzaV3/CodexPlusPlus/issues/3244
https://github.com/BigPizzaV3/CodexPlusPlus/issues/3244#issuecomment-7542580521

[下载 0.6.27](https://github.com/jxb412/yunqiao.me/releases/tag/v0.6.27) · [安装说明](https://github.com/jxb412/yunqiao.me/blob/v0.6.27/INSTALLATION.md) · [使用指南](https://github.com/jxb412/yunqiao.me/blob/v0.6.27/USER-GUIDE.md)
