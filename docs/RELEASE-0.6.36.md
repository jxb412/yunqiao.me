# 云桥 AI 0.6.36

## 官方账号和中转切换

- 在「本地账号」选择「切回官方账号」，可只解除云桥中转，也可打开客户端完成官方授权。首次登录可从「我的供应商 → 添加供应商 → 官方账号登录」进入，无需填写 API 密钥。
- 想再次使用中转，可在「客户端接入」选择「切回上次中转」，核对模型和供应商后预览、保存。ChatGPT 桌面编程配置与 Codex CLI 共用，Claude 桌面版和 Claude Code 分别登录。
- 切换前会备份配置，保留登录文件、历史对话和当前执行权限。Codex 原配置可核实时沿用接入前的上下文窗口与压缩设置。多文件写入遇到问题会提示已保存的部分和手动恢复方式。

## 供应商与客户端

- 修复已停用的空供应商因旧连接记录无法删除的问题。删除时会核对当前模型、历史路由、独立实例及自动压缩设置。ChatGPT 和 Codex 共用一个处理入口。
- Claude Code 可分别选择 Opus、Sonnet 和 Haiku 模型。修复 Claude Code 和 Gemini CLI 混用多家中转后切回官方账号可能遗留模型的问题。
- 上游明确限制某个模型时，同一密钥的其他模型仍可使用。用量页区分网关和直连请求。查看 Codex 直连用量，请选择「用量与账单 → 本机 Codex」。
- 完善 Windows 便携版启动和 OpenCode 桌面版配置说明。升级前请保存工作并从托盘退出旧版，切换配置后重新打开对应客户端。

[下载 0.6.36](https://github.com/jxb412/yunqiao.me/releases/tag/v0.6.36) · [安装说明](https://github.com/jxb412/yunqiao.me/blob/v0.6.36/INSTALLATION.md) · [Mac 提示“已损坏”](https://github.com/jxb412/yunqiao.me/blob/v0.6.36/INSTALLATION.md#macos-first-open) · [Git 源码安装](https://github.com/jxb412/yunqiao.me/blob/v0.6.36/INSTALLATION.md#install-from-git) · [使用指南](https://github.com/jxb412/yunqiao.me/blob/v0.6.36/USER-GUIDE.md)
