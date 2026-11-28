# 客户端配置目录与接入流程

本文说明当前源码的客户端配置流程。[下载客户端](https://github.com/jxb412/yunqiao.me/releases/latest) · [安装说明](../INSTALLATION.md) · [使用指南](../USER-GUIDE.md)

ChatGPT 桌面入口通过 `config.toml` 配置支持 Codex 的桌面版本所用的编程模型、接口地址和认证。找不到 `.exe` 或 `.app` 时仍可预览和保存共享编程配置。

| 用途 | Windows | macOS |
| --- | --- | --- |
| Codex 共享配置 | `%USERPROFILE%\.codex\config.toml` | `~/.codex/config.toml` |
| 原客户端登录文件 | `%USERPROFILE%\.codex\auth.json` | `~/.codex/auth.json` |
| 自定义 Codex 配置目录 | 已设置 `CODEX_HOME` 时使用其中的 `config.toml` | 同左 |
| Claude Code 用户配置 | `%USERPROFILE%\.claude\settings.json`，遵循 `CLAUDE_CONFIG_DIR` | `~/.claude/settings.json`，遵循 `CLAUDE_CONFIG_DIR` |
| Gemini CLI | `%USERPROFILE%\.gemini\settings.json` 与 `.env` | `~/.gemini/settings.json` 与 `.env` |

设置了 `GEMINI_CLI_HOME` 时，Gemini CLI 会在该目录下的 `.gemini` 文件夹读取上述两个文件。首次在项目中运行时，请交互打开 `gemini`，核对目录并在信任提示中选择。Gemini CLI 0.71.1 会在已信任的工作区加载用户级 `.gemini/.env`，项目中优先匹配的环境文件和当前终端的同名变量也会影响结果。[官方配置参考](https://geminicli.com/docs/reference/configuration/) · [工作区信任说明](https://geminicli.com/docs/cli/trusted-folders/)

向导显示本次实际使用的配置路径。Claude 桌面版另用系统对应的应用数据目录与 `Claude-3p/configLibrary`，不套用 Claude Code 路径；多目录有冲突时先确认位置。

如果 `CODEX_HOME`、`CLAUDE_CONFIG_DIR` 或 `GEMINI_CLI_HOME` 是相对路径，云桥按自己的启动工作目录计算绝对位置，并在预览中显示。保存在新备份清单中的配置与原件路径都是绝对路径。从另一个终端启动原客户端，或从其他目录再次启动云桥时，请将该变量设为预览中的绝对目录。手动输入变量值时，只有经过 shell 展开的 `~` 才代表主目录；变量中保留的字面 `~` 会作为普通文件夹名称。旧备份若记录了相对路径，需要从原工作目录或使用原配置环境恢复。[Codex 目录解析](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/utils/home-dir/src/lib.rs#L26) · [Gemini 目录解析](https://github.com/google-gemini/gemini-cli/blob/v0.71.1/packages/core/src/utils/paths.ts#L22)

Claude 桌面版的模型菜单按供应商的实际目录生成。云桥会保留兼容的 Claude 型号和带有真实型号的供应商路由，去掉重复项，并把所选默认模型排在首位。向导会说明有多少项未识别为 Claude 型号。升级前已接入的用户，请在“客户端接入”打开 Claude 桌面版的“更换配置”，同步模型、选择默认项、保存并重启 Claude。旧会话中的 Sonnet、Opus 和 Haiku 网关别名仍按原连接转发。[Claude Desktop 官方模型配置](https://claude.com/docs/third-party/claude-desktop/models)

## 配置流程

### 已核对的客户端参数

| 客户端 | 云桥使用的配置和核验范围 |
| --- | --- |
| Codex CLI / 支持 Codex 的桌面版本 | 普通网关模式写入 Responses 供应商。共存模式使用根级 `openai_base_url` 和 `model_catalog_json`。Windows 上用原生 CLI 0.172.0 和 0.171.0-alpha.13.2 验证了实际请求。桌面应用登录和聊天界面另行验证。[原生测试记录](CODEX-NATIVE-VALIDATION.md) |
| Claude Code / Claude Desktop | Claude Code 2.1.332 已通过回环流式对话核对认证。直连 Anthropic 使用 `ANTHROPIC_API_KEY`，云桥网关使用 `ANTHROPIC_AUTH_TOKEN`。Desktop 第三方配置按同一选择写入 `inferenceGatewayAuthScheme`，已覆盖文件读写和恢复。桌面模型菜单取决于客户端版本和供应商支持的 Claude 型号。[Claude Code 认证](https://code.claude.com/docs/en/authentication#authentication-precedence) · [Desktop 网关](https://claude.com/docs/third-party/claude-desktop/gateway) |
| Gemini CLI | 设置 `security.auth.selectedType` 和 `model.name`，保留设置文件里的注释和无关字段。0.71.1 在受信任的临时工作区读取了自定义目录下的配置，使用指定模型和 API Key 完成回环对话。[官方设置读取代码](https://github.com/google-gemini/gemini-cli/blob/v0.71.1/packages/cli/src/config/settings.ts) |
| OpenCode、Qwen Code、Kimi CLI、CodeBuddy CLI | 按向导给出的手动配置，Windows 上的 OpenCode 1.19.6、Qwen Code 0.28.7 / 0.29.0、Kimi CLI 1.52.0 和 CodeBuddy CLI 2.187.0 均向回环服务发送了预期的 Chat Completions 请求。OpenCode V2 的配置示例按开发版文档核对。[OpenCode V1](https://opencode.ai/v1/docs/providers/) · [OpenCode V2](https://github.com/anomalyco/opencode/blob/dev/services/site/src/docs/content/providers.mdx) · [Qwen](https://github.com/QwenLM/qwen-code/blob/v0.29.0/docs/users/configuration/auth.md) · [Kimi](https://moonshotai.github.io/kimi-cli/en/configuration/providers.html) · [CodeBuddy CLI](https://www.codebuddy.cn/docs/cli/models) |
| WorkBuddy、CodeBuddy IDE、ZCode 桌面版 | 按已安装版本和官方页面核对手动填写的模型、地址和认证字段，实际在线对话需在对应应用登录。ZCode CLI 提供通用连接参数。[WorkBuddy](https://www.workbuddy.cn/docs/workbuddy/From-Beginner-to-Expert-Guide/Function-Description/Model) · [CodeBuddy IDE](https://www.codebuddy.cn/docs/ide/Features/models) · [ZCode](https://zcode.z.ai/cn/docs/configuration) |
| DeepSeek / 兼容应用、Antigravity | DeepSeek 作为 API 服务提供连接参数，由支持自定义地址的客户端使用。Antigravity 官方文档中尚未查到第三方 API 地址配置入口，云桥展示其支持范围。[DeepSeek](https://api-docs.deepseek.com/) · [Antigravity](https://antigravity.google/docs/models/) |

### 从选择供应商到保存

Windows 上，云桥检测命令时会检查进程继承的 PATH，再检查系统和当前用户登记的 PATH。先打开云桥、再安装 CLI 的情况下，可在“客户端接入”重新检测。macOS 从 Finder 打开云桥时，会检查常见 Homebrew 和用户级命令目录。启动时使用选中的命令入口，因此通过 Volta 等工具安装的命令可以保留其别名。

Gemini CLI 按项目保存会话。有项目标记时，从“历史会话”复制的恢复命令会进入原项目，并在配置了 `GEMINI_CLI_HOME` 时传递这个目录。旧日志缺少项目位置时，请在原项目目录粘贴命令。子会话可供阅读，续聊请从主会话进入。[Gemini CLI 会话管理](https://geminicli.com/docs/cli/session-management/)

使用免密的本机或局域网模型服务时，Gemini CLI 与 Claude Code 仍要求原生认证。向导会选用本地网关，客户端用云桥令牌连接网关，网关按供应商设置免密转发。Codex CLI 已实测支持免密直连。保存有效的网关配置时，桌面版会按当前监听地址和端口启动已停止的网关，开机启动偏好保持原值。

1. 选择客户端、供应商和模型。运行时发现的本地 API 配置会导入供应商列表；官方 OAuth 登录记录单独识别。
2. 在“共享编程配置”查看实际路径。已有文件会标为“已发现配置”，首次配置会标为“应用时创建”。
3. 选择接入方式，预览实际文件路径和脱敏差异，点击“保存配置”。原配置会先备份；客户端正在运行或历史存在问题均不影响保存配置。
4. 查看“配置已保存”结果，再保存工作并重新启动读取这份配置的客户端。需要云桥一键重启或桌面增强时，展开“程序识别”，重新检测或选择 Windows 主程序/macOS `.app`。选择程序不会自动应用配置；更换程序会断开已有增强连接。
5. 需要撤销时使用“恢复原配置”。桌面入口和 CLI 共用同一份配置与首次备份，修改和恢复状态同步。历史处理会单独尝试，结果可按需展开。

同一份配置可以由 Codex CLI 和读取 Codex 配置的桌面版本使用。重启后客户端根据选中的 `model_provider`，使用对应供应商表的 `base_url`、`experimental_bearer_token` 和模型发送请求。桌面版本识别与配置保存分开检查，尚未识别的版本不能仅凭保存成功认定已经完成运行验证。

## 配置保存与历史处理

应用、重新应用和恢复原配置时，先完成配置文件与连接记录的保存，再独立尝试处理历史。历史处理不是保存配置的前提；正在运行的客户端不会被强行结束。

客户端已退出且历史可处理时，会完整备份当前目录的会话日志与历史索引，再修复可处理记录；损坏、重复和路径无法确认的历史原样保留。客户端仍在运行、历史被占用或无法备份时，本次历史处理暂缓或显示未完成，新配置仍保留。需要时可稍后在历史页面单独整理。

配置自身的备份、写入或连接记录保存失败时，会报告配置失败并尝试撤销本次配置修改。历史处理失败不会撤销已保存的配置，也不会显示为已完成备份或修复。其他程序产生的配置改动会保留；配置发生变化时重新预览确认即可。

恢复原配置会保留目前已有的对话正文和新建会话，只衔接到原配置的供应商区域。聊天正文、归档状态、父子任务关系和加密字段不因归属迁移改变；加密上下文的账号或供应商限制仍然存在，不能承诺跨服务续聊。范围与独立修复方法见[历史迁移指南](HISTORY-PROVIDER-MIGRATION.md)。

## 接口地址与密钥如何生效

| 接入方式 | 写入客户端的地址和密钥 | 请求路径 |
| --- | --- | --- |
| 云桥网关 | 本机网关地址、云桥访问令牌 | 客户端 → 云桥 → 所选供应商；云桥向供应商发送该供应商的 API Key 和原始模型 ID |
| 供应商直连 | 供应商 API 地址、供应商 API Key | 客户端 → 供应商；不依赖云桥网关运行 |

默认使用云桥网关，可转换协议、记录用量并应用网关功能。直连要求客户端与供应商的协议一致，且客户端适配器能够表达所需参数。供应商设置了自定义请求头或代理等需要网关处理的选项时，应使用云桥网关。官方账号与第三方模型共存也使用网关。

普通 API 模式写入 `model_provider = "yunqiao"`，并更新 `[model_providers.yunqiao]` 下的地址、Bearer 密钥与 Responses 协议。已有活动 profile 中的同名供应商覆盖会同步更新；其他供应商和 profile 保留。若同名供应商存在不兼容的 `auth` 或 `aws` 认证配置，预览会说明冲突并停止应用。新版 CLI 单独的 `--profile` 配置文件仍可能覆盖用户级设置，应确认客户端实际启动参数。

可读取的旧会话仍引用已缺失供应商时，会补充对应的兼容入口。网关模式将其请求绑定到此次选择的供应商与模型；直连使用所选服务的地址和密钥。已有独立供应商配置和官方内置供应商保留，官方登录文件不变；历史整理未完成也不影响配置保存。保存后重启原客户端加载补充的入口。

旧版配置继续兼容本地识别和插件模型目录；重新应用 API 配置时使用 `yunqiao`，旧供应商表保留，恢复仍可回到首次接入前的原文件。保存后会尝试备份并迁移旧区域历史；“历史会话 → 批量修复历史 / 区域迁移”可独立整理指定范围或处理暂缓的历史。官方账号共存通常使用客户端内置的 `openai` 标识，实际迁移目标以本次预览为准。

## 官方账号与 API 模式

普通 API 模式写入独立供应商及其 Bearer 令牌，不改写 `auth.json`。某些桌面版本可能因此暂时隐藏官方聊天或云功能；保留登录文件与保留界面中的官方身份呈现是不同的行为。

需要同时使用官方账号与第三方模型时，选择“保留官方账号并与第三方模型共存”。此模式需要有效的本机官方登录和模型目录；官方请求与第三方请求使用分开的认证。详情见 [官方账号共存](CODEX-COEXISTENCE.md)。

## 确认配置已生效

**先确认客户平时是从哪里打开原客户端的。** Windows、WSL、SSH 远端、开发容器和另一个系统用户可以各有一套安装及配置目录。云桥桌面端按运行它的本机用户和环境检测。若客户平时在 WSL 或 SSH 中运行命令，请在那个环境中按客户端指南配置，并确认填写的 API 地址能从那里访问。远端的 `127.0.0.1` 指向远端自己。

如果 ChatGPT / Codex 桌面版装在自定义目录，或客户同时保留了两个版本，可在「客户端接入 → ChatGPT 桌面版 → 程序识别」选择客户实际使用的 `.exe` 主程序或完整 `.app`。选择程序用于启动与识别；保存配置前，还要核对向导列出的配置文件绝对路径。macOS 从 Finder 启动的程序可能收不到仅在某个终端窗口导出的目录变量。

应用成功后重新打开客户端，选择配置中的模型并发起一条对话。网关模式可在云桥查看对应请求；直连模式请在客户端与供应商侧核对。若仍使用旧服务，检查原客户端的项目级配置、启动参数或环境变量是否覆盖了向导显示的文件。

Windows 和 macOS 均可先保存配置，再重启客户端。退出要求只适用于改写历史等需要独占文件的操作，不是保存客户端配置的前提。
