# 云桥 AI 0.6.34

确认云桥的原生模型元数据校验使用固定推理档位列表，遇到 persistent 时会拒绝整个模型模板，可能导致网关模型目录生成失败或刷新时继续使用旧目录。本次仅为 gpt-6.3-astra 及其官方前缀形式兼容原生声明的 persistent 档位，保留原始档位顺序、描述和默认值，不主动添加未声明的能力，不改变已有模型选择或用户关闭思考的设置，也不放宽其他模型的校验。补充原生元数据、目录生成及刷新回归用例。未发现所提供的目录刷新代码会直接改写用户的推理档位配置；测试尚未执行。

https://github.com/BigPizzaV3/CodexPlusPlus/pull/3659
https://github.com/yetone/magpie/issues/11083

[下载 0.6.34](https://github.com/jxb412/yunqiao.me/releases/tag/v0.6.34) · [安装说明](https://github.com/jxb412/yunqiao.me/blob/v0.6.34/INSTALLATION.md) · [Mac 提示“已损坏”](https://github.com/jxb412/yunqiao.me/blob/v0.6.34/INSTALLATION.md#macos-first-open) · [Git 源码安装](https://github.com/jxb412/yunqiao.me/blob/v0.6.34/INSTALLATION.md#install-from-git) · [使用指南](https://github.com/jxb412/yunqiao.me/blob/v0.6.34/USER-GUIDE.md)
