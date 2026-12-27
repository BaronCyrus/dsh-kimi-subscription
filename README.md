<div align="center">

<img src="docs/assets/dsh-kimi-mascot.png" width="220" height="220" alt="DSH Kimi Subscription 吉祥物：月牙工程师">

# DSH Kimi Subscription

**简体中文** · [English](README.en.md)

**用 Kimi Code 订阅，在 DSH 里写代码、查资料、看额度。**

通过订阅 API Key 或设备登录连接 Kimi Code。
模型选择、网页搜索和额度查询集成在 DeepSeek Harness，无需另配 Open Platform 按量计费密钥。

[![CI](https://github.com/BaronCyrus/dsh-kimi-subscription/actions/workflows/ci.yml/badge.svg)](https://github.com/BaronCyrus/dsh-kimi-subscription/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/dsh-kimi-subscription?logo=npm&label=npm)](https://www.npmjs.com/package/dsh-kimi-subscription)
[![npm 总下载量](https://img.shields.io/npm/dt/dsh-kimi-subscription?logo=npm&label=%E6%80%BB%E4%B8%8B%E8%BD%BD%E9%87%8F)](https://www.npmjs.com/package/dsh-kimi-subscription)
[![MIT](https://img.shields.io/badge/license-MIT-111111.svg)](LICENSE)
[![Star](https://img.shields.io/github/stars/BaronCyrus/dsh-kimi-subscription?style=flat&logo=github&label=Star)](https://github.com/BaronCyrus/dsh-kimi-subscription/stargazers)

[功能](#功能) · [安装](#安装) · [日常使用](#日常使用) · [界面预览](#界面预览) · [使用指南](#使用指南) · [更新与卸载](#更新与卸载)

</div>

## 功能

| 能力 | 使用体验 |
| --- | --- |
| **独立订阅模型** | 在 `Kimi subscription` 分组中选模型，不覆盖已有的 `kimi-coding` 或 Open Platform 配置 |
| **两种连接方式** | 使用 Kimi Code 订阅 API Key，或在设置页发起设备登录；OAuth 支持自动刷新 |
| **国内站与国际站** | 连接时选会员所在的站点：国内站 kimi.com 或国际站 kimi.ai；模型、搜索、额度和登录都走这个站点 |
| **订阅网页搜索** | 默认保持原有搜索设置，可选择按模型自动路由或使用 Kimi 搜索 |
| **额度一眼可见** | 设置页查看用量、重置时间与服务端返回的加量包余额；输入框显示紧凑余量 |
| **设置内检查更新** | 查看当前与最新版本；支持的 npm 安装可直接更新，本地开发安装另行提示 |
| **清晰的凭据边界** | 凭据由 DSH Host 管理，不通过浏览器 RPC 返回；订阅失败不会偷偷切换到其他付费模型路由 |

<a id="快速开始"></a>

## 安装

先准备好 **DeepSeek Harness** 和可用的 **Kimi Code 订阅**。尚未安装 DSH，可查看 [DSH 官方说明](https://github.com/deepseek-ai/deepseek-harness#run)。兼容范围与验证记录见 [使用指南](docs/guide.zh-CN.md#安装与兼容性)。

**已升级到 DSH 0.4.0-rc.1 的用户**请安装插件 v1.8.0 或更高版本。DSH 会在启动时跳过旧版插件。

### 1. 安装插件

打开桌面应用的**插件**页，点击**添加插件**，在**包名或地址**中填入：

```text
dsh-kimi-subscription
```

在**安装源**中选择**官方源**，然后点击**安装**。同一个输入框也接受 GitHub 仓库地址和本机插件目录的绝对路径；需要固定版本时填入 `dsh-kimi-subscription@1.8.0`。

完成后**手动重启桌面应用** —— 应用自身会提示「更改将在下次启动生效」，仅刷新页面不会重新加载 Host 中的插件。

### 2. 连接订阅

打开 **设置 → Kimi 订阅**，先在**服务站点**选开通会员的站点（国内站 kimi.com 或国际站 kimi.ai），再填入 Kimi Code 控制台生成的**订阅 API Key**，或按页面提示完成**设备登录**。连接后要换站点，先断开再重新连接。

> 订阅 API Key 与 Kimi Open Platform 的按量计费密钥不是同一种凭据。请勿混用，也不要把密钥、设备码或登录回调粘贴到公开 Issue 中。

### 3. 选择模型

在模型选择器中选择 **Kimi subscription** 分组下、你的订阅有权使用的模型，即可开始对话或编程。能在列表中看到模型，不代表账号一定具备调用权限。

<details>
<summary>检查安装 / 固定版本 / <code>.tgz</code> 安装</summary>

在桌面应用的**插件**页可以看到已安装状态与版本，也可以在那里启用、停用或卸载。

安装完成后在**安装源**旁可以切换镜像源；需要固定版本时把 `dsh-kimi-subscription@<version>` 直接填进**包名或地址**。离线或需要审计时，从 [GitHub Releases](https://github.com/BaronCyrus/dsh-kimi-subscription/releases/latest) 下载 `dsh-kimi-subscription-1.8.0.tgz`，改用该文件的绝对路径安装。

**仅用于其它 profile：** `dsh plugin --profile <name> add dsh-kimi-subscription@latest` 可用于自建 profile。不要对 `desktop` 使用它 —— CLI 会直接拒绝（`profile "desktop" is managed exclusively by the Electron application`），桌面版请走插件页。

细节见 [安装与兼容性](docs/guide.zh-CN.md#安装与兼容性)。

</details>

## 日常使用

**选模型。** 从 1.6.0 起，可新建会话，在 **Kimi subscription** 分组中选择 **Kimi K3.2 Flash**（`k3.2-flash`）。不选思考档位时，Kimi 默认使用 `high`。模型说明与常见认证问题见 [模型与订阅权限](docs/guide.zh-CN.md#模型与订阅权限)。

**看额度。** 输入框可显示 `5h 82%　7d 64%` 或 `5h 99%　mo 97%`，其中 `mo` 表示月度剩余额度，数字仅为示例。设置页可查看用量、剩余比例、重置时间及加量包信息。月度数据完整且无冲突时，还会分别显示 Code 和其他 Kimi 服务的用量占比。

**用搜索。** 打开 **设置 → Kimi 订阅 → 网页搜索**。默认「不接管」原有搜索；需要时再启用「按模型自动路由」或「始终使用 Kimi 搜索」。同时安装 Codex 订阅插件时，先看 [搜索共存说明](docs/guide.zh-CN.md#网页搜索与-codex-共存)。

## 界面预览

<p align="center">
  <img src="https://github.com/user-attachments/assets/b6d485b9-bbf4-49fe-972b-6b6bff4a0812" width="720" alt="DSH 中的 Kimi 订阅设置界面">
</p>

<p align="center">
  <img src="https://github.com/user-attachments/assets/90e68f0b-974b-4f19-a17d-5735773c3f98" width="800" alt="DSH 输入框中的 Kimi 订阅余量显示">
</p>

截图用于展示界面位置；模型、额度和按钮以所安装的版本与当前账号为准。

## 使用指南

[完整使用指南](docs/guide.zh-CN.md) 包含安装与兼容性、模型权限、额度说明、搜索路由、故障排查和卸载清理。

常用入口：[登录与凭据](docs/guide.zh-CN.md#登录与凭据) · [网页搜索与 Codex 共存](docs/guide.zh-CN.md#网页搜索与-codex-共存) · [故障排查](docs/guide.zh-CN.md#故障排查) · [更新记录](CHANGELOG.md)。

## 更新与卸载

> **从 1.3.9 或更早版本升级：** 请在插件页填写 `dsh-kimi-subscription@1.8.0` 安装，不要点旧版设置页里的「更新插件」。旧按钮安装时会绕过 pnpm 的发布冷却期：装到的版本如果发布还不满 24 小时，这个 profile 在它满 24 小时之前就装不了其他插件。装好并重启后，按钮就换成了修好的版本，以后直接点即可。

**更新：** 打开 **设置 → Kimi 订阅 → 更新插件**。它会在 `desktop` profile 目录中用 DSH 自带的 pnpm 安装精确版本，并读回 `package.json` 确认版本真的落地。安装遵守 pnpm 的发布冷却策略，不会绕过它：默认情况下 pnpm 会直接装上新版本，并把它记进 profile 的 `minimumReleaseAgeExclude`；如果给 pnpm 配了更严格的策略，按钮会提示什么时候可以更新。失败时的手动步骤见[更新与清理](docs/guide.zh-CN.md#更新与清理)。

本地 `link:` 开发安装不适用该按钮，应在对应仓库拉取代码、测试并重新构建，不要用安装命令替换开发链接。`desktop` profile 由桌面应用独占，`dsh plugin --profile desktop …` 会被 CLI 拒绝（`profile "desktop" is managed exclusively by the Electron application`）；`dsh plugin --profile <name> …` 仅适用于非桌面 profile。

**卸载：** 若启用过 Kimi 搜索，先在设置页切回「不接管」，再在桌面应用的**插件**页对本插件执行**卸载**。

安装、更新或卸载后，均请手动重启桌面应用。已经卸载、但还残留搜索补丁时，只清理本插件的标记块，具体见 [更新与清理](docs/guide.zh-CN.md#更新与清理)；不要删除整个 profile。

## 常见问题

**登录正常，但某个模型不可用？** 模型目录不按订阅档位过滤。明确的模型权限拒绝与失效凭据应分开排查，详见 [故障排查](docs/guide.zh-CN.md#故障排查)。

**额度没有显示？** 先确认选择的是 Kimi 订阅模型，再到设置页刷新余量；没有返回可用数据时，不应把缺失显示理解为额度为零。

**更新后还是旧界面？** 完全退出并重新打开桌面应用。仅刷新前端不会重载 Host 适配器。

## 安全边界

本项目是社区插件，与 DeepSeek、Moonshot AI 无隶属或背书关系。项目面向本人交互式使用；订阅适用范围请参阅 [Kimi Code Community Guidelines](https://www.kimi.com/code/docs/en/kimi-code/community-guidelines.html)。

凭据保存在 Host 侧，浏览器仅接收必要的状态与用量信息。模型请求会发送到相应的 Kimi 服务，不应将「凭据不返回浏览器」理解为离线推理。更多说明见 [SECURITY.md](SECURITY.md)。

普通问题请提交 [Issue](https://github.com/BaronCyrus/dsh-kimi-subscription/issues)；安全问题请通过 [私密漏洞报告](https://github.com/BaronCyrus/dsh-kimi-subscription/security/advisories/new) 提交，不要公开凭据或原始账号响应。

## 本地开发

```sh
git clone https://github.com/BaronCyrus/dsh-kimi-subscription.git
cd dsh-kimi-subscription
pnpm install --frozen-lockfile
pnpm run check
```

本地链接、构建与验证步骤见 [开发说明](docs/guide.zh-CN.md#本地开发)。使用 Agent 修改或发布项目时，请先阅读 [AGENTS.md](AGENTS.md)；不要手动编辑生成的 `lib/`。

## 技术依据与致谢

[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) · [Kimi Code](https://github.com/MoonshotAI/kimi-code) · [Kimi Code 模型文档](https://www.kimi.com/code/docs/en/kimi-code/models.html) · [会员说明](https://www.kimi.com/code/docs/en/kimi-code/membership.html) · [第三方工具接入](https://www.kimi.com/code/docs/en/third-party-tools/claude-code.html) · [DSH Codex Subscription](https://github.com/WSL043/dsh-codex-subscription)

第三方实现参考与许可见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

## License

[MIT](LICENSE)

## 支持作者

本插件免费开源，赞赏全凭心意。如果它让你在 DSH 里用 Kimi Code 订阅省了不少折腾，欢迎扫码支持，让插件持续跟上新模型和新版 DSH。

<table align="center">
  <tr>
    <td align="center"><img src="docs/assets/sponsor-wechat.png" width="200" alt="微信赞赏码"><br><b>微信赞赏</b></td>
    <td align="center"><img src="docs/assets/sponsor-alipay.png" width="200" alt="支付宝收款码"><br><b>支付宝</b></td>
  </tr>
</table>
