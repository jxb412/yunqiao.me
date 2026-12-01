# 云桥 AI 0.6.20

修复 Claude Code、Claude Desktop、Codex 和 Gemini CLI 在生成配置期间遇到客户端同时保存时，可能覆盖原客户端修改的问题。向导手工添加模型只追加该模型，保留后台刚同步的模型及其参数。

配置预览和写入都会检查字节数。接近 4 MiB 的标准 JSON 在符合限制时可紧凑保存，含无效 UTF-8 或确实超限的配置会在改动前提示。原始备份保留字节、BOM 和换行。

配置导出重新读取当前数据。另一个实例改写配置后，保存前会核对磁盘版本。导入前会核对备份结构，导入中途失败会恢复到操作前的文件状态。手动导出会识别正在使用的配置和还原文件，避免选错文件名后覆盖它们。

Gemini CLI 的配置、扫描、历史和终端启动遵循自定义用户目录。修改设置会保留 JSON 注释和其他字段，写入 `.env` 会保留其他变量的多行值、注释和换行。预览会隐藏环境密钥及多行续值。改进 VS Code 在自定义扩展目录和便携环境下对 Cline 和 GitHub Copilot Chat 的识别。

对支持匿名访问的本机或私有 IPv4 模型服务，启用空密钥槽即可通过网关接入。配置向导、连接测试和模型目录使用一致的判断，匿名请求不会发送空认证头。

[下载 0.6.20](https://github.com/jxb412/yunqiao.me/releases/tag/v0.6.20) · [安装说明](https://github.com/jxb412/yunqiao.me/blob/v0.6.20/INSTALLATION.md) · [使用指南](https://github.com/jxb412/yunqiao.me/blob/v0.6.20/USER-GUIDE.md)
