# 云桥 AI 0.6.36

现有 OpenCode 手动接入指南要求运行 CLI 查询版本，并始终提供命令行启动按钮。新增桌面版 V1、V2 接入选项，说明桌面版与 CLI 默认共用配置，引导用户在桌面应用中选择模型并验证连接，隐藏不适用的命令复制按钮。保留原有 CLI 接入流程、配置格式和令牌保护机制，不自动修改用户配置。已配套提供回归测试用例，未执行测试。由于所提供的源码不包含 OpenCode 安装检测适配器的实现，无法确认实际安装状态是否误判，因此不修改安装检测及连接状态判定逻辑。

https://github.com/farion1231/cc-switch/commit/04d62a086c3fc31a286b909b2e9e3767a2f8649e

[下载 0.6.36](https://github.com/jxb412/yunqiao.me/releases/tag/v0.6.36) · [安装说明](https://github.com/jxb412/yunqiao.me/blob/v0.6.36/INSTALLATION.md) · [Mac 提示“已损坏”](https://github.com/jxb412/yunqiao.me/blob/v0.6.36/INSTALLATION.md#macos-first-open) · [Git 源码安装](https://github.com/jxb412/yunqiao.me/blob/v0.6.36/INSTALLATION.md#install-from-git) · [使用指南](https://github.com/jxb412/yunqiao.me/blob/v0.6.36/USER-GUIDE.md)
