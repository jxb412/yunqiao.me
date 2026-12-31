# 云桥 AI 0.6.37

## 配置与供应商

- 修复 Codex 使用单行内联表保存供应商或当前配置档时，接入预览可能失败的问题。仅展开需要修改的表，先确认其他设置保持一致再写入。保留钩子、功能开关和其他配置档，仍可通过原始备份手动恢复。
- 修复 Claude Code、Gemini CLI 已改用其他直连供应商，旧连接记录仍阻止删除的情况。能唯一确认新目标时可删除旧供应商，同时保护当前使用的供应商。
- 模型同步与连接测试区分登录或拦截网页、认证、权限、限流等情况。备用地址的 404 不再覆盖主要错误。同步失败时保留本地模型，可以手动填写模型 ID 继续配置。

## 本机用量与桌面插件

- 本机 Codex 用量支持响应级记录，修复压缩途中切换模型时可能漏记、重复统计或计入错误模型的问题，继续兼容旧版累计记录。
- 减少桌面插件列表返回和筛选时的重复计算。搜索内容按需生成，刷新或切换工作空间后使用新列表。

升级前请保存工作并从托盘退出旧版。修改客户端配置后，请重新打开对应客户端。

[下载 0.6.37](https://github.com/jxb412/yunqiao.me/releases/tag/v0.6.37) · [安装说明](https://github.com/jxb412/yunqiao.me/blob/v0.6.37/INSTALLATION.md) · [Mac 提示“已损坏”](https://github.com/jxb412/yunqiao.me/blob/v0.6.37/INSTALLATION.md#macos-first-open) · [Git 源码安装](https://github.com/jxb412/yunqiao.me/blob/v0.6.37/INSTALLATION.md#install-from-git) · [使用指南](https://github.com/jxb412/yunqiao.me/blob/v0.6.37/USER-GUIDE.md)
