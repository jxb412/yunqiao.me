# 云桥 AI 0.6.39

云桥在补充回答阶段标记时，会暂存尚未确定阶段的助手消息。若上游通过 SSE 的 event: error 明确报错，但数据中没有 type 字段，原实现可能先输出错误、再输出暂存消息。此次改为先原样释放暂存消息，再透传错误事件，不将未完成的回答标记为最终答案。补充了普通错误、非 JSON 错误及分片传输的回归用例。未改变正常完成、无错误直接断开或模型思考配置的处理逻辑。未运行测试。

https://github.com/farion1231/cc-switch/issues/10666#issuecomment-8245111461

[下载 0.6.39](https://github.com/jxb412/yunqiao.me/releases/tag/v0.6.39) · [安装说明](https://github.com/jxb412/yunqiao.me/blob/v0.6.39/INSTALLATION.md) · [Mac 提示“已损坏”](https://github.com/jxb412/yunqiao.me/blob/v0.6.39/INSTALLATION.md#macos-first-open) · [Git 源码安装](https://github.com/jxb412/yunqiao.me/blob/v0.6.39/INSTALLATION.md#install-from-git) · [使用指南](https://github.com/jxb412/yunqiao.me/blob/v0.6.39/USER-GUIDE.md)
