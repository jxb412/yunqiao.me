# 夜间上游调研与发布

Windows 任务计划程序中的 `YunQiao-Nightly-Upstream` 每天北京时间 22:30 运行。任务使用当前 Windows 用户的 GitHub 登录和模型服务。机器需要能联网且该用户已登录，锁屏可以运行；错过时间时，任务计划程序会在条件恢复后补跑。

上次中断后，任务先续办待发布的版本，再从已完成的时间点逐段补查到本次启动时间。每段最多 25 小时并单独保存报告，每次最多处理四段（含续办）。遇到上游读取失败、等待 PR 或需要人工复核时，本轮停止。若剩余时间不足以完成下一段可能涉及的合并和发布，会把后续工作留给下次任务。手动预览只查看一段。

1. 每个新调研窗口分别检查 cc-switch、CodexPlusPlus 和 magpie 的发布（含预发布）、默认分支提交、Issues 及其评论、PR 及其会话留言和行内评审评论。对开启 GitHub Discussions 的仓库，还会读取主题、评论和回复。报告逐仓逐类记录数量，各取最多五条分布在整个时段的样本进入评估。未启用的讨论区会单独标明。
2. 将样本与云桥公开源码对照。PR 样本附窗口内可核实的活动和截止时状态，未合并的 PR 可作为需求线索，已合并的改动还要结合上游发布记录才能确认已发布。在独立检出目录提出模型、协议或界面等受支持范围内的小改进。没有合适的改动就只生成报告。源码选择和修改基于可核对的上游链接，模型调用按本机模型服务的计费方式结算。
3. 有改动时创建夜间分支和 PR，并准备下一个补丁版本。Windows、Apple Silicon 和 Intel Mac 的 PR 检查必须在同一轮全部通过，同一提交才可进入 `main`。首次检查若只有 GitHub 托管构建机未接到任务，且仍有等待时间，控制器会请求完整重跑一次，并在报告的 `capacity_retry` 字段记录工作流编号。每个取消的作业均须没有分配构建机、没有执行步骤，且有 GitHub 明确标注未能分配托管构建机，其他作业必须成功。手动取消、测试失败或重试仍失败均保留 PR 和原因，等待人工复核。只查一次时不会申请重跑。
4. 等待该提交在 `main` 上正式构建，核对各平台安装包的来源、文件大小及 SHA256，再发布到 GitHub 和官网。下载页通过已有的五分钟定时任务跟随正式更新接口。
5. 正式构建首次失败、超时或取消时，任务会请求 GitHub 重跑该次构建的失败作业一次。若重跑仍失败，报告记录 `needs_review`、构建链接和尝试次数，本地 `needs-review` 目录保留该提交的发布记录。后续晚间任务继续检查新的上游反馈。遇到可恢复的发布故障时，报告记录失败阶段，任务保留 `pending.json` 供下次续跑。

如果连续两次生成的修改都有对应的上游出处、格式完整，但超出自动修改范围或缺少配套测试，任务会把该时段的调研证据和原因存到 `needs-review`。报告显示 `needs_review` 和 `stage=proposal`，本次不会应用修改或发布。归档成功后，下次从后续时段继续。采集不全、模型响应格式错误、归档失败或预览都不会推进调研进度。

公开发布后，如果 GitHub 匿名 API 明确返回请求配额耗尽，任务会先检查无需登录即可直接访问该版本发布页，再通过本机 GitHub CLI 核对发布状态、标签指向、文件大小和 SHA256。任何一项不符都会停止官网同步。

本机的研究报告在 `%LOCALAPPDATA%\YunQiaoNightly\reports`，各平台构建和测试结果可在 GitHub Actions 查看。发布进行中时，其进度记录在 `%LOCALAPPDATA%\YunQiaoNightly\pending.json`。官网发布凭据使用 Windows 当前用户加密保存在项目外。[软件下载页](https://www.yunqiao.me/downloads) · [GitHub Actions](https://github.com/jxb412/yunqiao.me/actions)

查看任务的下一次运行时间和最近退出码：

```powershell
Get-ScheduledTaskInfo -TaskName 'YunQiao-Nightly-Upstream'
```

可在项目目录运行以下命令预览真实反馈。预览会使用模型服务，报告写入本机，版本和调研进度只在正式运行时更新。

```powershell
.\scripts\run-nightly-maintenance.ps1 -StateDir "$env:LOCALAPPDATA\YunQiaoNightly" -Preview
```
