# 云桥 AI 0.6.41

## 配置客户端

- 在桌面端选择客户端、供应商和模型，点击 **保存并应用**。支持自动写入的有 Claude Code、Claude 桌面版、Codex CLI、共用编程配置的 ChatGPT 桌面版、Gemini CLI 和 GitHub Copilot CLI。连接测试、直连、权限和文件预览可在 **高级配置** 中查看。
- 选择供应商后自动获取模型，可先用本机目录，也可手动填写模型 ID。列表刷新时保留选择，已选模型消失时提示重新选择。修复手动输入后返回列表选错模型、官方登录失效后无法取消共存的问题。
- 在供应商管理页手动增删、清空或改名后，本次保存保留编辑结果。未填写的新增空行不再挡住保存。

## 备份、官方账号和旧对话

- 写入前先备份。无法合并的配置文件默认会重建，可取消勾选。原文件的个人设置保留在备份中，能正常读取的配置继续合并。修复 Codex 配置档类型错误时仍被当作可用的问题。
- 保留官方登录文件。ChatGPT / Codex 保存后尝试备份并修复历史索引。若客户端正在运行，请保存工作并退出共用配置的程序，保持结果页打开，云桥会在两分钟内自动重试历史处理，无需重新写入配置。
- 手动接入的客户端仍按各自指南操作。补充 OpenCode 桌面版、Cline CLI、ZCode 和 DeepSeek 兼容客户端的说明。

升级前请从托盘退出旧版云桥。配置完成后重启目标客户端，使用本地网关时请保持云桥运行。

[下载 0.6.41](https://github.com/jxb412/yunqiao.me/releases/tag/v0.6.41) · [安装说明](https://github.com/jxb412/yunqiao.me/blob/v0.6.41/INSTALLATION.md) · [Mac 提示“已损坏”](https://github.com/jxb412/yunqiao.me/blob/v0.6.41/INSTALLATION.md#macos-first-open) · [Git 源码安装](https://github.com/jxb412/yunqiao.me/blob/v0.6.41/INSTALLATION.md#install-from-git) · [使用指南](https://github.com/jxb412/yunqiao.me/blob/v0.6.41/USER-GUIDE.md)
