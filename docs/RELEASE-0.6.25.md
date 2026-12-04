# 云桥 AI 0.6.25

- 修复 OpenAI Chat 兼容网关转换回复和会话历史时遗漏供应商公开返回的 `reasoning_text` 摘要。支持普通回复和流式片段，并沿用已有字段的优先顺序。[cc-switch 反馈](https://github.com/farion1231/cc-switch/issues/10242)
- 修复生成 Codex 网关模型目录时可能占用已有配置所引用文件名的问题。若引用使用相对路径，即使文件暂时缺失，云桥也会按配置文件所在目录为它保留位置。[相关路径反馈](https://github.com/BigPizzaV3/CodexPlusPlus/issues/3457)
- 包含上次夜间合入的请求日志显示改进。长错误现在可以在单元格中完整换行，便于查看末尾的诊断信息和旁边的缓存统计。[日志反馈](https://github.com/yetone/magpie/issues/8956)

[下载 0.6.25](https://github.com/jxb412/yunqiao.me/releases/tag/v0.6.25) · [安装说明](https://github.com/jxb412/yunqiao.me/blob/v0.6.25/INSTALLATION.md) · [使用指南](https://github.com/jxb412/yunqiao.me/blob/v0.6.25/USER-GUIDE.md)
