# 云桥 AI 0.6.28

当本地原生模型缓存为 gpt-6.3-astra 声明 `audio` 时，云桥会保留该标记及原有输入类型，不再因此丢弃整条模型元数据。未声明音频时不会自动添加；其他型号的校验规则、用户配置和音频传输均不变。

https://github.com/BigPizzaV3/CodexPlusPlus/releases/tag/v2.9.13-beta.11

[下载 0.6.28](https://github.com/jxb412/yunqiao.me/releases/tag/v0.6.28) · [安装说明](https://github.com/jxb412/yunqiao.me/blob/v0.6.28/INSTALLATION.md) · [使用指南](https://github.com/jxb412/yunqiao.me/blob/v0.6.28/USER-GUIDE.md)

### Mac 首次打开

若提示“YunQiaoAI 已损坏，无法打开”，点 **取消**。先将下载的 DMG 或 ZIP 与本版校验清单中的同名文件核对。校验一致后，将其中的 `YunQiaoAI.app` 拖入“应用程序”，推出 DMG，再尝试打开。若仍显示同一提示，可在 Mac 的“终端”运行以下两行。若校验不符或系统明确提示恶意软件，请停止安装。[0.6.28 校验清单](https://github.com/jxb412/yunqiao.me/releases/download/v0.6.28/SHA256SUMS.txt)

```bash
/usr/bin/xattr -dr com.apple.quarantine "/Applications/YunQiaoAI.app"
/usr/bin/open "/Applications/YunQiaoAI.app"
```

[Mac 校验与故障处理](../INSTALLATION.md#macos-first-open) · [Git 源码安装命令（Windows / macOS）](../INSTALLATION.md#install-from-git)
