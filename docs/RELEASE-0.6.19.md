# 云桥 AI 0.6.19

修复客户端接入向导连续添加供应商时可能覆盖上一家配置、手输模型 ID 中的空格丢失，以及刷新供应商、模型或网关地址后仍可能沿用旧预览的问题。

Copilot CLI 的模型设置现在支持注释、尾逗号及 UTF-8 BOM。模型切换保留其他字段与注释，备份可恢复首次接入前的文件。网关暂时停止时也可以先预览、保存客户端配置，开始对话前需启动网关。

修复从 0.6.12 升级后导入刚导出的备份可能误报配置已变化。首次迁移 Aurora 数据会在复制完整后再启用。桌面手动导出、导入和导入前的自动备份使用相同的 64 MiB 上限，支持带 UTF-8 BOM 的备份文件；导入成功后如果网关端口被占用，界面会分别说明导入和启动结果。

[下载 0.6.19](https://github.com/jxb412/yunqiao.me/releases/tag/v0.6.19) · [安装说明](https://github.com/jxb412/yunqiao.me/blob/v0.6.19/INSTALLATION.md) · [使用指南](https://github.com/jxb412/yunqiao.me/blob/v0.6.19/USER-GUIDE.md)
