# 云桥 AI 0.6.38

## 配置写入与恢复

- ChatGPT 桌面版、Codex CLI、Claude Code、Claude 桌面版、Gemini CLI 和 Copilot CLI 优先合并现有配置。遇到无法合并的文件，可点击“预览全新配置”，核对路径后选择“备份并全新写入”。重建文件里的自定义设置需按需手动迁回。
- 保存前回读核对备份和清单。其他程序改过配置时，可在核实后另建恢复点，旧备份保留。多文件写入中途失败时，保留已写入文件，列出失败路径与手动恢复位置。
- 修复 Claude Code 环境字段异常可能影响其他设置、Copilot CLI 重复添加供应商和 Codex 恢复时遗漏项目信任记录的问题。

## 历史会话、网关和用量

- 修复 Claude 工具结果缺失导致会话无法显示、长输出被截断、工具消息误标和 Codex 提问重复。导出最多支持 2,000 条消息，达到消息或文件读取上限时提示范围。
- 修复 Gemini 推理用量漏记和截断工具调用被当作完整调用的问题。用量按本地日期统计，日志跟随所选天数，读取失败时提示重试。
- 导入备份时停用参数或脚本无效的插件，保留原内容供修改。

Windows 便携版启动时直接解压到独立目录，减少临时磁盘占用。升级前请保存工作并从托盘退出旧版。修改配置后请重新启动对应客户端。

[下载 0.6.38](https://github.com/jxb412/yunqiao.me/releases/tag/v0.6.38) · [安装说明](https://github.com/jxb412/yunqiao.me/blob/v0.6.38/INSTALLATION.md) · [Mac 提示“已损坏”](https://github.com/jxb412/yunqiao.me/blob/v0.6.38/INSTALLATION.md#macos-first-open) · [Git 源码安装](https://github.com/jxb412/yunqiao.me/blob/v0.6.38/INSTALLATION.md#install-from-git) · [使用指南](https://github.com/jxb412/yunqiao.me/blob/v0.6.38/USER-GUIDE.md)
