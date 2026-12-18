# 云桥 AI 0.6.33

- 修复 Windows 用户目录大小写变化、Claude 桌面配置带 UTF-8 BOM 时可能阻止备份恢复的问题。Codex 多开切换模型后保留用户自定的上下文预算，并提示旧会话可能沿用之前的模型。
- 修复 Windows 交互终端冷启动较慢时，窗口已打开却提示启动失败的问题。
- 本地网关启动失败时，运行概览和系统设置会提示端口被占用等具体原因。启动、重启过程中会阻止重复点击。
- 修复多供应商路由组只轮换部分密钥的问题，改进四种协议的用量统计、模型同步和余额刷新。
- 未填地址的供应商预设可以分别导入，重复导入会保留已合并的模型。按本地日历统计用量，避免夏令时切换时整天的记录重复或遗漏。
- 修复异常页面地址导致白屏、云端目录返回错位，以及插件已保存后刷新失败导致重复提交的问题。
- 改进会员登录状态恢复和 Windows 设备信息读取。手机伴侣源码修复了重新扫描会话失败时列表消失、换电脑后实时刷新等待旧请求的问题。

[下载 0.6.33](https://github.com/jxb412/yunqiao.me/releases/tag/v0.6.33) · [安装说明](https://github.com/jxb412/yunqiao.me/blob/v0.6.33/INSTALLATION.md) · [Mac 提示“已损坏”](https://github.com/jxb412/yunqiao.me/blob/v0.6.33/INSTALLATION.md#macos-first-open) · [Git 源码安装](https://github.com/jxb412/yunqiao.me/blob/v0.6.33/INSTALLATION.md#install-from-git) · [使用指南](https://github.com/jxb412/yunqiao.me/blob/v0.6.33/USER-GUIDE.md)
