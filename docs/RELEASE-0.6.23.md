# 云桥 AI 0.6.23

- Windows 能识别安装在系统 Program Files 目录的桌面客户端。检查命令行工具时，旧 npm 目录里残留的无扩展名脚本不会再遮住 PATH 后面的可启动程序。
- Google Antigravity 与 Antigravity IDE 现在在客户端列表中分别显示。在 Windows 上按 IDE 的产品清单识别，在 macOS 上核对应用包标识。第三方网关配置尚未验证，两个客户端均使用官方登录。
- 恢复 Codex 供应商配置时，保留桌面端重启后更新的本地通信管道地址。最初备份的配置文件仍可逐字节核对。
- 手动导出配置时保护客户端配置切换日志、历史切换日志和 Codex 历史修复备份，防止“另存为”覆盖恢复所需的文件。
- OpenAI Responses 明确报告达到输出上限时，转换后的 Claude 和 Chat 回复会传达对应的截断原因，包括工具参数只返回一部分的情况。

[下载 0.6.23](https://github.com/jxb412/yunqiao.me/releases/tag/v0.6.23) · [安装说明](https://github.com/jxb412/yunqiao.me/blob/v0.6.23/INSTALLATION.md) · [使用指南](https://github.com/jxb412/yunqiao.me/blob/v0.6.23/USER-GUIDE.md)
