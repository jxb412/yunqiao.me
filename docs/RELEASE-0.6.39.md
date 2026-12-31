# 云桥 AI 0.6.39

## 客户端接入与配置

- Windows 上同时存在 Claude 普通版和商店版配置时，电脑端向导可以选择实际使用的目录。预览、写入和恢复会核对所选位置。配置文件损坏时，可先预览全新配置，再确认备份并写入。
- 修复重启默认 Codex 时可能同时关闭其他独立资料目录实例的问题。
- 手填模型 ID 后，可按匹配的供应商预设补齐上下文、最大输出和模型能力。同步失败时保留本地模型和手动设置。
- WorkBuddy 的本地网关指南增加 OpenAI Responses 地址。仅在当前客户端明确支持该协议时选择，默认仍使用 Chat Completions。

## 对话与网关

- 修复跨协议转换时将残缺工具参数当作完整调用的问题。改进流式错误顺序、并行工具调用和用量记录。
- 改进关闭推理设置的传递。遇到明确的内容拒绝时停止本轮重试，避免把同一请求重复发送给其他账号。
- 长会话或大附件超过限制时给出处理建议。上游返回 HTTP 413 时，不再轮换同一供应商的其他密钥反复尝试。

## 用量与更新

- 网关和本机 Codex 的用量新增“今天”筛选，记住上次选择，跨午夜后自动刷新。
- Windows 便携版更新时匹配同架构的便携文件。安装版若只看到 GitHub 便携包，可点击“官网备用”查找安装包。

正在使用旧版便携包的用户，请手动下载本版便携 EXE，保存工作并从托盘退出旧版后再运行。修改客户端配置后，请重启对应客户端。

[下载 0.6.39](https://github.com/jxb412/yunqiao.me/releases/tag/v0.6.39) · [安装说明](https://github.com/jxb412/yunqiao.me/blob/v0.6.39/INSTALLATION.md) · [Mac 提示“已损坏”](https://github.com/jxb412/yunqiao.me/blob/v0.6.39/INSTALLATION.md#macos-first-open) · [Git 源码安装](https://github.com/jxb412/yunqiao.me/blob/v0.6.39/INSTALLATION.md#install-from-git) · [使用指南](https://github.com/jxb412/yunqiao.me/blob/v0.6.39/USER-GUIDE.md)
