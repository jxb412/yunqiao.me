# 云桥 AI 0.6.26

修复 Claude Code 发送文本附件时，请求成功但上游模型看不到正文的问题。网关转换协议或启用隐私遮蔽时，现在会保留纯文本、字符串内容及文本块数组中的正文和排列顺序。受支持的附件内图片按目标协议的视觉能力处理，标题、文件名和说明与附件保持在同一条消息中。PDF 和远程文档引用仍需支持原始格式的上游处理。

修复夜间更新生成的分支名包含下划线时无法提交候选改动的问题。已有的待处理分支可以继续使用。若发布子程序拒绝参数，报告会标明失败步骤。

https://github.com/farion1231/cc-switch/issues/10327#issuecomment-7438131090

[下载 0.6.26](https://github.com/jxb412/yunqiao.me/releases/tag/v0.6.26) · [安装说明](https://github.com/jxb412/yunqiao.me/blob/v0.6.26/INSTALLATION.md) · [使用指南](https://github.com/jxb412/yunqiao.me/blob/v0.6.26/USER-GUIDE.md)
