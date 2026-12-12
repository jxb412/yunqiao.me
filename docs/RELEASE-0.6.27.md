# 云桥 AI 0.6.27

- 修复 Codex 自行记录项目信任状态后，云桥预览成功却无法保存 ChatGPT 桌面版或 Codex CLI 配置的问题。切换供应商和恢复原配置时保留这些信任记录。
- Windows 写入现有配置遇到短时文件占用会重试，每次替换前重新核对内容。网关运行产生的密钥使用时间及外观设置变化也不会再使配置预览失效。
- 遇到持续占用、磁盘空间不足、已有备份异常或其他配置冲突时，向导显示可安全识别的原因及实际回滚结果。
- 如果当前 Codex 配置有效，但先前生成的备份已丢失，或文件与上次接入的内容有冲突，可以选择“备份当前配置并重新预览”。再次确认保存后，以这次修改前的配置作为新恢复点，保留仍在磁盘上的旧备份。

[下载 0.6.27](https://github.com/jxb412/yunqiao.me/releases/tag/v0.6.27) · [安装说明](https://github.com/jxb412/yunqiao.me/blob/v0.6.27/INSTALLATION.md) · [使用指南](https://github.com/jxb412/yunqiao.me/blob/v0.6.27/USER-GUIDE.md)
