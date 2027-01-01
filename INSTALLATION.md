# 云桥 AI · yunqiao.me 安装说明

云桥 AI 是独立的桌面工具。请先安装你要使用的 Claude、ChatGPT、Codex 或其他客户端，再用云桥连接自己的模型服务。

本说明更新于 **2027 年 1 月 2 日**，对应 **0.6.41**。Windows 与 macOS 安装包可从 [Releases 下载页](https://github.com/jxb412/yunqiao.me/releases/tag/v0.6.41)直接下载。

[打开 0.6.41 下载页](https://github.com/jxb412/yunqiao.me/releases/tag/v0.6.41) · [Mac 提示“已损坏”](#macos-first-open) · [Git 源码安装（Windows / macOS）](#install-from-git) · [使用指南](USER-GUIDE.md) · [返回介绍](README.md)

## 获取安装文件

打开 [0.6.41 发布页](https://github.com/jxb412/yunqiao.me/releases/tag/v0.6.41)，展开 **Assets**，选择与你的系统一致的文件；也可直接点击下表下载。这里提供可使用的安装文件，通常无需登录 GitHub。不要将 GitHub 自动生成的 **Source code** 压缩包当作客户端安装包。

| 系统与用途 | 0.6.41 安装文件 |
| --- | --- |
| Windows x64 安装版 | [YunQiaoAI-0.6.41-win-x64-setup.exe](https://github.com/jxb412/yunqiao.me/releases/download/v0.6.41/YunQiaoAI-0.6.41-win-x64-setup.exe) |
| Windows x64 免安装版 | [YunQiaoAI-0.6.41-win-x64-portable.exe](https://github.com/jxb412/yunqiao.me/releases/download/v0.6.41/YunQiaoAI-0.6.41-win-x64-portable.exe) |
| Windows x64 完整解压版 | [YunQiaoAI-0.6.41-win-x64.zip](https://github.com/jxb412/yunqiao.me/releases/download/v0.6.41/YunQiaoAI-0.6.41-win-x64.zip) |
| macOS Apple M 系列 | [YunQiaoAI-0.6.41-mac-arm64.dmg](https://github.com/jxb412/yunqiao.me/releases/download/v0.6.41/YunQiaoAI-0.6.41-mac-arm64.dmg) |
| macOS Intel | [YunQiaoAI-0.6.41-mac-x64.dmg](https://github.com/jxb412/yunqiao.me/releases/download/v0.6.41/YunQiaoAI-0.6.41-mac-x64.dmg) |

更新内容见 [0.6.41 版本说明](docs/RELEASE-0.6.41.md)。

macOS 同时提供 [Apple Silicon ZIP](https://github.com/jxb412/yunqiao.me/releases/download/v0.6.41/YunQiaoAI-0.6.41-mac-arm64.zip) 和 [Intel ZIP](https://github.com/jxb412/yunqiao.me/releases/download/v0.6.41/YunQiaoAI-0.6.41-mac-x64.zip)，可完整解压后将 `YunQiaoAI.app` 放入“应用程序”；一般优先使用 DMG。[SHA256SUMS.txt](https://github.com/jxb412/yunqiao.me/releases/download/v0.6.41/SHA256SUMS.txt) 可用于核对下载文件是否完整。

需要体验开发构建时，打开 [GitHub Actions 的 build 页面](https://github.com/jxb412/yunqiao.me/actions/workflows/build.yml)，选择对应平台已成功完成的构建，在 **Artifacts** 中下载；通常需要登录 GitHub，下载后先解压外层压缩包。开发构建可能包含尚未正式发布的改动。

## Windows

### 安装版

1. 下载名称以 `win-x64-setup.exe` 结尾的文件。
2. 双击安装包，按提示选择安装目录并完成安装。
3. 从桌面或开始菜单打开 **云桥AI 工具箱**。

当前安装包未做代码签名。若 Windows 显示“已保护你的电脑”，先确认文件来自上述发布页，再在提示中选择 **更多信息 → 仍要运行**。如果电脑由单位管理且没有该选项，请联系管理员安装。

### 免安装版

下载名称以 `win-x64-portable.exe` 结尾的文件，放到固定目录后双击。启动时会先显示准备提示，待准备完成后打开主窗口，请勿连续双击。

免安装版也会保存你的设置。需要找到这些数据时，进入 **系统设置 → 数据与关于 → 打开数据目录**；不要仅凭程序所在文件夹判断数据位置。

### ZIP 完整解压版

下载名称以 `win-x64.zip` 结尾的文件，将压缩包中的全部文件解压到同一个固定文件夹，再双击其中的 `YunQiaoAI.exe`。不要在压缩包内直接运行，也不要只取出这个 EXE；它需要同目录的资源和运行文件。

更新 ZIP 版时先退出云桥，把新版完整解压到新文件夹后运行，避免旧文件混入。已有的本机供应商和设置会保留；切换安装版、portable 或 ZIP 无需先删除数据。

### Windows 打不开或没有出现窗口

先检查托盘是否已有云桥窗口；使用 portable 时，等待准备提示结束。ZIP 版请确认已完整解压，文件没有被安全软件隔离；可重新解压到新文件夹重试，保留原数据目录。仍无窗口或启动后立即退出时，记录包的版本、包类型、Windows 版本和错误提示，再反馈给项目。

在云桥中点击命令行客户端的 **新终端打开**，会打开可交互的 PowerShell 窗口，原终端与会话保留。若未收到新窗口的启动确认，界面会显示失败原因；请检查终端窗口和系统拦截提示。终端成功打开后，客户端本身的登录或启动错误会显示在该窗口中。

### Windows 商店客户端的插件连接

使用 Microsoft Store 安装的 ChatGPT / Codex 桌面客户端时，云桥会按当前 Windows 用户的应用注册信息启动。若提示程序包身份、安装记录或权限问题：

1. 保存工作，从开始菜单打开目标客户端，确认该 Windows 账号能正常使用。
2. 确认后再次完全退出客户端，包括托盘和后台运行。
3. 以普通用户权限打开云桥，在 **插件中心 → 桌面插件与市场** 点击 **选择程序**，核对当前安装位置。
4. 点击 **启动并连接**（尚未启用市场时显示 **启用并连接**），等待连接状态；以 **已生效** 为准。

如果客户端已打开但连接未完成，等待窗口加载后点击 **重新连接**。提示程序已更新时重新检测和选择程序；提示没有当前账号的安装记录时，修复或重新安装客户端。不要在确认开始菜单可用后，让未退出的客户端继续占用旧连接。

## macOS

### 选择对应芯片的安装包

点击屏幕左上角 ** → 关于本机**，查看芯片或处理器信息。

| 电脑 | 选择的文件 |
| --- | --- |
| Apple M 系列芯片 | 名称以 `mac-arm64.dmg` 结尾 |
| Intel 处理器 | 名称以 `mac-x64.dmg` 结尾 |

请按电脑的实际芯片下载，不要将 Intel 与 Apple Silicon 安装包混用。

### 安装和首次打开

1. 打开对应的 DMG，将 **YunQiaoAI.app** 拖入 **应用程序 / Applications**。
2. 推出 DMG，从“应用程序”打开 **YunQiaoAI.app**，进入云桥AI 工具箱。
3. 如果系统提示“无法验证开发者”，请先按下节核对安装包。确认来源后，进入 **系统设置 → 隐私与安全性**，找到刚被拦截的云桥应用，若显示 **仍要打开**，点击后按提示确认。[Apple 的打开说明](https://support.apple.com/zh-cn/102445)

<a id="macos-first-open"></a>

### “YunQiaoAI 已损坏，无法打开”

点 **取消**。当前发布包未使用 Apple Developer ID 发布签名。这条提示也可能由文件损坏引起，请先检查下载的原始文件。

1. 打开 Mac 的“终端”，输入 `/usr/bin/shasum -a 256`，按一次空格。把下载的 **DMG 或 ZIP 文件**拖进终端，再按回车。
2. 在同一版本的校验清单中找到**完全相同的文件名**，对照行首的 64 位校验值。若不一致，重新从项目发布页下载。若 macOS 明确提示“将损坏你的电脑”或“包含恶意软件”，请停止安装。[本版 SHA256SUMS.txt](https://github.com/jxb412/yunqiao.me/releases/download/v0.6.41/SHA256SUMS.txt)
3. 校验一致后，从这份 DMG 或完整解压后的 ZIP 把 `YunQiaoAI.app` 拖入 **应用程序**。使用 DMG 时请先推出安装盘，再从“应用程序”打开云桥。
4. 若仍显示同一条“已损坏”提示，可在终端运行以下两行。第一行只移除这个应用内的下载隔离标记，第二行启动云桥。

```bash
/usr/bin/xattr -dr com.apple.quarantine "/Applications/YunQiaoAI.app"
/usr/bin/open "/Applications/YunQiaoAI.app"
```

如提示 `No such file or directory`，请在访达的“应用程序”中找到云桥。可用它的实际路径替换上面两行中的路径。若提示 `Permission denied` 或仍无法打开，请把终端原文、macOS 版本和安装包文件名发给维护者。

### Mac 上的常用操作

- 选择桌面客户端位置时，选完整的 `.app` 应用包。插件页未找到客户端或连接失败时，可点击 **选择程序**，保存后点击 **重新连接**。
- 点击命令行客户端的 **新终端打开** 时，macOS 可能询问是否允许云桥控制 Terminal；允许后才能自动打开命令行工具。
- 开启关闭窗口后保留运行时，关窗口不会停止网关。要完全退出，可按 **⌘Q** 或使用应用退出菜单。

<a id="install-from-git"></a>

## npm 从源码安装运行

先安装 **Node.js 22.x（22.13 或更高的 22.x，含 npm）** 和 **Git**。下面的命令下载当前发布标签，通过 Node.js 自带的 npx 调用 pnpm 9，按仓库锁文件安装依赖及项目补丁，再从源码启动云桥。[Node.js](https://nodejs.org/) · [Git](https://git-scm.com/downloads)

### Windows PowerShell

打开 PowerShell，进入准备存放项目的目录，依次执行：

```powershell
git clone --branch v0.6.41 --depth 1 https://github.com/jxb412/yunqiao.me.git yunqiao.me
cd yunqiao.me
npx.cmd --yes pnpm@9 install --frozen-lockfile --prod=false
npm.cmd start
```

这里使用 `npx.cmd` 和 `npm.cmd`，可直接在 PowerShell 的默认执行策略下运行。

### macOS 终端

打开“终端”，进入准备存放项目的目录，依次执行：

```bash
git clone --branch v0.6.41 --depth 1 https://github.com/jxb412/yunqiao.me.git yunqiao.me
cd yunqiao.me
npx --yes pnpm@9 install --frozen-lockfile --prod=false
npm start
```

首次安装需联网下载依赖和 Electron 运行文件。启动命令会构建所需资源并打开桌面窗口，请等待终端完成；若提示找不到 `node`、`npm` 或 `git`，确认已安装对应工具后重新打开终端。若安装时出现 `electron/install.js` 下载超时，请检查终端能否访问 GitHub 下载服务，网络恢复后重新执行安装命令；不要添加 `--ignore-scripts` 跳过下载，否则应用无法启动。

### 再次启动与更新

请保留下载的 `yunqiao.me` 源码目录。以后在该目录中执行 `npm.cmd start`（Windows PowerShell）或 `npm start`（macOS）即可打开；这种运行方式不会生成系统安装包或快捷方式。

后续更新时，可从[发布页](https://github.com/jxb412/yunqiao.me/releases)选择新版本，按照上面的步骤将对应标签克隆到新的目录，再安装依赖并启动。也可在原源码目录运行 `git fetch --tags`，用 `git switch --detach 版本标签` 切换到选定的发布版本（将“版本标签”替换为实际的 `v` 开头标签），然后重新执行依赖安装和启动命令。保留自行修改的源码后再切换版本；发布标签安装请使用上述手动更新步骤，应用内的 Git 更新按钮不适用，也不要直接执行 `git pull`。

## 首次连接模型

1. 打开 **客户端接入**，找到要配置的客户端，点击 **开始配置**。
2. 选择已有供应商，或点击 **添加供应商**，填好基础地址、协议和密钥后点击 **保存并获取模型**。列表加载失败时，可以选已有模型或手动填写准确的模型 ID。
3. 选好模型，点击 **保存并应用**。云桥先备份，再写入连接配置。无法合并的文件默认会重建，原文件中的个人设置仅保留在备份中。需先核对内容时，请取消勾选自动重建，或进入 **高级配置** 查看文件差异、测试连接或改用直连。
4. 保存工作后点击 **重新启动客户端** 并确认，云桥会强制结束该桌面客户端（包括托盘和后台运行），确认退出后再打开。命令行工具使用 **新终端打开**，原终端和会话保留。使用网关时请保持云桥运行。

Codex 的默认上下文窗口为 272000 个 token，默认自动压缩阈值为 244800 个 token（窗口的 90%）。模型资料不足或旧会话无法安全匹配模型目录时，云桥继续使用所选模型的窗口和阈值完成配置；无需先清理历史。原自定义模型目录保留，可通过恢复原配置重新使用。

ChatGPT / Codex 会先保存配置，再单独尝试历史备份与修复。若结果页提示客户端正在运行，请先保存工作并退出使用同一配置的 Codex CLI 和桌面程序，保持结果页打开。云桥会在两分钟内自动重试历史修复，完成后再打开客户端。未能处理的历史可在 **历史会话** 中检查。配置文件自身无法备份或写入时仍会提示失败，不会把历史待处理显示为已迁移。旧会话提示供应商不存在时，请升级后重新选择有效供应商和模型、保存配置，再重启客户端。自动历史修复完成后，桌面旧对话通过兼容连接使用所选供应商和模型，即使会话记录仍保留旧模型名。网关或共存模式使用期间需保持云桥运行；直连会话保留旧模型名，能否继续由上游支持情况决定。接口无权限、模型不可用或缺失聊天正文仍需分别处理。完整步骤见[历史迁移指南](docs/HISTORY-PROVIDER-MIGRATION.md)。

要在 Codex CLI 继续旧对话，进入 **历史会话**，选择记录并点击 **复制恢复命令**；Windows 使用 PowerShell，macOS 使用终端粘贴执行。命令会自动指定该会话的供应商，避免与新会话的默认供应商冲突。

标为 **手动接入** 的客户端请按向导选择模型、预览并复制本地网关参数。云桥不自动修改或备份该客户端的配置。示例中的令牌是占位文字；电脑端的 **复制真实令牌** 或 **复制可用配置（含令牌）** 才会复制可用凭据。已有配置请先自行备份、再合并。插件市场的连接和启用步骤见[使用指南](USER-GUIDE.md)。

## 更新、换电脑与卸载

**更新：** 在 **系统设置 → 版本更新 → 检查更新** 查看新版本，也可直接打开[发布页](https://github.com/jxb412/yunqiao.me/releases)。安装前退出云桥；Windows 运行新安装包，Mac 用新应用替换“应用程序”中的旧应用。预览版是否提供更新，以发布页为准。

使用 Actions 构建包时，可按本文步骤下载较新的成功构建；构建产物不等于已进入正式自动更新渠道。更新后，原有供应商与设置会保留。旧版会员会话需要用邮箱与密码重新登录一次，平台支持时即可启用后台自动续期。

**换电脑：** 在旧电脑打开 **系统设置 → 数据与关于 → 导出配置**，在新电脑安装云桥后选择 **导入配置**，然后重新应用客户端连接。导出文件含 API 密钥；客户端安装位置及本地历史需另行迁移，导入云桥配置不会自动搬走这些文件。

**卸载：** 如果客户端仍使用本地网关，先处理它的连接：由云桥自动配置的客户端可在 **客户端接入** 点击 **恢复 → 恢复原配置**，或改为可用的直连配置；手动接入的客户端需在原客户端中改回连接参数。若曾另建恢复点，请先确认恢复后的配置没有继续使用云桥本地网关，再退出并卸载云桥。Windows 从系统应用列表卸载；Mac 将应用移到废纸篓。需要删除本地数据时，先在系统设置中查看实际数据目录并保存所需备份。

## iPhone 与 iPad

当前没有可直接安装的正式 iOS App 或公开 TestFlight 入口。发布页中的 iOS 源码、模拟器文件和未签名设备文件都不能通过普通点击安装到手机。

现阶段可使用手机浏览器访问电脑的云桥控制台：电脑和手机连接同一局域网，在电脑中开启局域网监听，再输入电脑地址与访问令牌。具体操作见[使用指南](USER-GUIDE.md)。
