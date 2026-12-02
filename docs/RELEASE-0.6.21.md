# 云桥 AI 0.6.21

修复将 OpenAI Responses 转为 Chat Completions 时，工具参数只通过输出序号或完成事件返回而丢失的问题。并行工具调用分别保留各自参数。

供应商模型同步会核对明确声明的协议、端点和输出模态，减少把仅支持 Responses、视频生成或嵌入的模型列为当前端点可用对话模型的情况。手动添加的模型和未声明能力的条目仍可使用。

修复带有图片的工具结果转发至支持多模态函数响应的 Gemini 上游时图片退化为占位文字的问题。支持内嵌的 PNG、JPEG、WebP。旧模型、不识别的模型别名和不支持的图片来源会得到具体提示。

夜间检查先分页读取各版发布时间，然后获取报告选中的版本说明，避免历史说明过大导致请求超时。会重试 GitHub 临时取消的读取请求。

[模型端点筛选反馈](https://github.com/BigPizzaV3/CodexPlusPlus/pull/3350) · [流式工具反馈](https://github.com/BigPizzaV3/CodexPlusPlus/issues/3388) · [Gemini 工具图片反馈](https://github.com/yetone/magpie/issues/8446)

[下载 0.6.21](https://github.com/jxb412/yunqiao.me/releases/tag/v0.6.21) · [安装说明](https://github.com/jxb412/yunqiao.me/blob/v0.6.21/INSTALLATION.md) · [使用指南](https://github.com/jxb412/yunqiao.me/blob/v0.6.21/USER-GUIDE.md)
