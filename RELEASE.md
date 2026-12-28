# 发布与插件索引

包名：`dsh-doubao-dock`。仓库：[Jensen0925/dsh-doubao-dock](https://github.com/Jensen0925/dsh-doubao-dock)。

## 给使用者

### GitHub

在 Harness 插件管理页使用 Git 仓库地址安装：

```text
https://github.com/Jensen0925/dsh-doubao-dock.git
```

也可以使用命令行安装，将 `YOUR_PROFILE` 替换为实际 profile：

```bash
dsh plugin --profile YOUR_PROFILE add github:Jensen0925/dsh-doubao-dock
```

Git 安装会通过 `prepare` 编译宿主模块，生成未随 Git 提交的 `dist/`。浏览器入口为已提交的 `client.js`，本项目没有 `src/client.ts` 构建步骤。若 Harness 提示需要允许构建脚本，请先检查代码来源，在对应 profile 中允许后重试。npm 发布包已包含编译文件。

### npm

在 Harness 插件管理页的安装入口输入包名：

```text
dsh-doubao-dock
```

已发布版本与时间以 [npm 页面](https://www.npmjs.com/package/dsh-doubao-dock) 的实际记录为准。单独运行 `npm install` 只安装文件，不会在 Harness 中启用插件。也可从 [GitHub Releases](https://github.com/Jensen0925/dsh-doubao-dock/releases) 下载已发布的 `.tgz`，校对同次发布的 `SHA256SUMS` 后交给宿主安装。

### 自定义插件索引

支持格式 1 自定义插件索引的 Harness 版本，可启用「自定义插件索引」，在「插件 → 发现」的索引源中添加：

```text
https://raw.githubusercontent.com/Jensen0925/dsh-doubao-dock/main/market-index.json
```

索引使用 npm 来源，安装目标为 `dsh-doubao-dock@<版本>`，与直接输入包名安装来自同一发布包；条目的发布时间来自 registry。添加后刷新索引，核对所列版本和来源再安装。索引由本项目维护，不表示官方审核、安全认证、推荐或其他市场已收录。使用方法与明文账号备份边界见 [README.md](README.md) 和 [SECURITY.md](SECURITY.md)。

### 社区市场

[awesome-deepseek-harness-plugins](https://github.com/imsai-sh/awesome-deepseek-harness-plugins) / [DSH 1024 Store](https://deepseek1024.com/) 有独立的收录流程。npm 发布、社区 PR 提交、审核合并和网站同步是不同阶段，以对应 PR 与市场页面为准；本项目的发布流程不会自动投稿。维护者投稿步骤见下文「社区目录投稿」。

## 给维护者

`dsh-doubao-dock@0.7.5` 已于 2026-12-11 发布到 npm 与 GitHub Releases，包含提交 `a7eafb0` 的工具调用恢复与签名桥请求修复。符合隔离条件的无效工具调用最多纠正一次，提示提供完整参数 schema，不携带被拒绝的回复或参数；未知工具、原生交接、生图及压缩等场景不自动纠正。参数按支持的 JSON Schema 子集严格校验，未知关键字、无效 schema、正则错误或超出单次及整批时间预算时拒绝调用。共用签名桥的账号检查与额度刷新仅查询当前所选账号；手动模型同步和额度刷新可准备签名桥，停用或取消会终止准备并阻止迟到派发。允许同账号 `sid_guard` 元数据刷新，稳定登录 Cookie 变化仍阻断请求，完整已核验快照继续固定用于派发；生成的工作区文件操作拒绝已有符号链接路径组件。

本地 `pnpm check` 与正式发布工作流均已通过，1,902 项测试通过、8 项跳过；正式验证覆盖 Node.js 22/24、Chrome UI/CDP、Harness 插件安装与包校验。npm 发布时间为北京时间 2026-12-11 14:31:34.755，GitHub Release 于 14:29:37 发布；npm `latest` 与插件索引均指向 0.7.5，索引使用 npm 的真实发布时间。npm 与 GitHub Release 安装包逐字节一致，GitHub Release 提供安装包与 `SHA256SUMS`。新增验证采用离线夹具及 issue #9 标题回显的重构 SSE，未新增真实账号端到端测试。

`dsh-doubao-dock@0.7.4` 已于 2026-12-10 发布到 npm 与 GitHub Releases，插件索引按 npm 的真实发布时间同步指向 0.7.4。完善签名桥探测失败时的重试指引，并更正 0.7.3 的发布状态说明。保留 3 秒被动诊断预算，下一次对话会再次检查并按需启动客户端。正式发布工作流的 Node.js 22/24、Chrome UI/CDP、Harness 插件安装与包校验全部通过。

`dsh-doubao-dock@0.7.3` 已于 2026-12-10 发布到 npm 与 GitHub Releases；npm 发布时间为 2026-12-10 01:37:49 UTC，GitHub Release 于 01:36:23 UTC 发布，插件索引使用 npm 发布时间。该版本包含豆包工作 Windows 进程与内部签名页兼容、重启时保留有主窗口的整组进程，以及积分刷新长错误消息的浮层布局修复。兼容性验证使用离线夹具；尚未完成 Windows 官方客户端及其签名 SDK 的真实验收。

`dsh-doubao-dock@0.7.1` 已于 2026-12-08 发布到 npm 与 GitHub Releases，插件索引按 npm 的真实发布时间同步指向 0.7.1。修复内部页凭据绑定、jar 读取后切号、未发送取消误登记意图及诊断取消边界，并包含设置页显式主题覆盖修复。正式发布工作流的 Node.js 22/24、Chrome UI/CDP、Harness 插件安装与包校验全部通过；npm 与 GitHub Release 安装包逐字节一致。原贡献归属与验证范围见[内部页签名桥验证记录](docs/bridge-internal-page-validation.md)；尚未完成真实官方客户端内部页签名 SDK 验收。

`dsh-doubao-dock@0.7.0` 已于 2026-12-08 发布到 npm 与 GitHub Releases，插件索引按 npm 的真实发布时间同步指向 0.7.0。包含同账号验证恢复、请求结果持久屏障、模型配置并发保护、游标与文件容量边界、签到不确定结果保护，以及桥接流背压和取消清理。另含 Windows 自定义路径、Chrome 内部页身份及标题回显修复；验证使用离线与模拟数据，未新增真实账号端到端测试。

`dsh-doubao-dock@0.6.0` 已于 2026-12-07 发布到 npm 与 GitHub Releases，插件索引按 npm 的真实发布时间同步指向 0.6.0。正式发布工作流已通过 Node.js 22/24、Chrome 界面和 Harness 插件安装检查。

`dsh-doubao-dock@0.5.1` 已于 2026-12-06 发布到 npm 与 GitHub Releases，包含 Harness 本地工具交接、生图显示与原图下载，以及本轮审查确认的签名桥页面来源、未闭合工具围栏和跨帧图片去重修复。本地 1,111 项测试、模拟界面及安装包检查通过；正式发布工作流的 Node.js 22/24、Chrome 界面和 Harness 插件安装检查全部通过。GitHub Release 提供安装包与 `SHA256SUMS`，npm `latest` 和插件索引均指向 0.5.1，索引采用 registry 的真实发布时间。本轮没有新增真实账号端到端验证。

`dsh-doubao-dock@0.5.0` 已于 2026-12-06 发布到 npm 与 GitHub Releases，整合普通模型图片输入、图片卸载恢复与上传请求频控，以及项目绑定、生图、流式恢复和凭据密封存储等更新。本地 `pnpm check` 已通过，包含 1,061 项离线测试；分支 CI 与正式发布工作流的 Node.js 22/24、Chrome 界面及 Harness 插件安装检查均已通过。GitHub Release 提供安装包与 `SHA256SUMS`，npm `latest` 和插件索引均指向 0.5.0，索引使用 registry 的真实发布时间。真实图片识别验证仅覆盖豆包 Pro 的合成 PNG 普通对话与带工具任务协议，范围见[上游支持记录](docs/UPSTREAM-SUPPORT.zh.md)。

`dsh-doubao-dock@0.4.3` 已于 2026-12-05 发布到 npm 与 GitHub Releases，将自动签到开始时间调整为每天北京时间 09:00，并在领取前复查时间及跨日状态；手动签到不受影响。发布工作流已通过，GitHub Release 提供安装包与 `SHA256SUMS`，插件索引按 npm 的真实发布时间同步指向 0.4.3。

`dsh-doubao-dock@0.4.2` 已于 2026-12-04 发布到 npm 与 GitHub Releases，优化流式解析、会话存储、状态读取与前端格式化，修复响应读取、登录清理、停用后的操作及迟到响应等边界问题。发布工作流已通过，GitHub Release 提供安装包与 `SHA256SUMS`，插件索引按 npm 的真实发布时间同步指向 0.4.2。性能数据与验证范围见[工程审查记录](https://github.com/Jensen0925/dsh-doubao-dock/blob/v0.4.2/docs/AUDIT-2026-12-04.md)。

`dsh-doubao-dock@0.4.1` 已于 2026-12-04 发布到 npm 与 GitHub Releases，主要修复会话续接、请求频控、原生工具交接及上下文压缩，并减少自动标题和普通对话的额外请求。发布工作流已通过，GitHub Release 提供安装包与 `SHA256SUMS`，插件索引按 npm 的真实发布时间同步指向 0.4.1。

`dsh-doubao-dock@0.4.0` 已于 2026-12-03 发布到 npm 与 GitHub Releases，新增默认关闭的自动签到和包含逐账号结果的活动记录，并调整每日登录检查缓存、签到取消与恢复、额度缓存恢复。发布工作流已通过，GitHub Release 提供安装包与 `SHA256SUMS`，插件索引按 npm 的真实发布时间同步指向 0.4.0。

`dsh-doubao-dock@0.3.2` 已于 2026-12-03 发布到 npm 与 GitHub Releases，修复签到页面的跳转恢复和启动阶段对短暂中间页的等待。

`dsh-doubao-dock@0.3.0` 已于 2026-12-02 发布到 npm 与 GitHub Releases，新增可选账号池自动切换和多账号手动一键签到，并同步设置页、截图及文档。

`dsh-doubao-dock@0.2.2` 已于 2026-11-30 发布，优化模型列表中启用选项的选中状态样式，并移除未使用的 `.env.example`。npm、GitHub Release 与插件索引均已更新。

`dsh-doubao-dock@0.2.1` 已于 2026-11-30 发布，主要修复扫码登录与会话保存问题，并根据上游推理档位校准模型能力标识。

`dsh-doubao-dock@0.2.0` 已于 2026-11-29 发布，发布提交为 `chore: release v0.2.0`，Git 标签为 `v0.2.0`。npm、GitHub Release 和插件索引各有独立状态；只有 npm registry 已返回该版本，才算 npm 发布成功。

`0.1.0` 已于 2026-11-28 发布。此前 `v0.1.1` 的发布尝试失败，`0.1.1` 从未发布到 npm；保留已有提交、标签和失败记录，随后使用 `v0.2.0` 完成发布，不移动或覆盖旧标签。

### 一次性的首次配置与认证

开发和打包使用 `package.json` 固定的 pnpm `10.18.3`，Node.js 需满足 `^22.19.0 || >=24.9.0`。`npm` 用于 registry 查询、Trusted Publisher 配置和 CI 发布；无需另建 `package-lock.json`。

日常发布由 GitHub Actions 通过 OIDC 完成，不配置长期 `NPM_TOKEN` 或 `NODE_AUTH_TOKEN`，也不将 npm 登录凭据、2FA 验证码或 `.npmrc` 写入仓库、日志或 Actions Secrets。GitHub Release 使用仓库内置的 `GITHUB_TOKEN`。

首次配置或修复 Trusted Publisher 时，包维护者需在本机完成 npm 登录和 npm 要求的人工 2FA。`npm trust` 要求 npm `11.15.0` 或更新版本；本机旧版 npm 可通过 `npm exec --package=npm@11 -- npm ...` 调用新版命令。认证与前提见 [npm trust 官方文档](https://docs.npmjs.com/cli/v11/commands/npm-trust)。

```bash
npm login --registry=https://registry.npmjs.org/
npm whoami --registry=https://registry.npmjs.org/
npm trust list dsh-doubao-dock --registry=https://registry.npmjs.org/
```

确认当前账户有该包的管理权限，且尚未配置正确绑定时，执行：

```bash
npm trust github dsh-doubao-dock --file release.yml --allow-publish --registry=https://registry.npmjs.org/
npm trust list dsh-doubao-dock --registry=https://registry.npmjs.org/
```

确认列表中的仓库和工作流匹配，且权限包含 `publish`。以下三个参数必须正确：

- `--file` 只填 `release.yml`，不能填 `.github/workflows/release.yml`，否则会报 `GitHub Actions workflow must be just a file not a path`。
- `--allow-publish` 授予工作流直接发布权限。漏掉权限标志会报 `At least one permission flag is required`，不会建立绑定；此时 CI 的 OIDC 发布仍会失败。
- 每条命令都显式使用 `--registry=https://registry.npmjs.org/`。`npm login` 的 `--registry` 不会修改后续命令的默认 registry；如果默认源是内网或第三方镜像，未指定源的 `npm trust` 仍可能发给镜像，返回 `400 Bad Request` 或不支持 trusted publishing 的警告。

需要先校验参数时，在创建命令上加 `--dry-run`；它不会建立发布绑定，完成后仍需运行不带该参数的创建命令，再用 `npm trust list` 确认：

```bash
npm trust github dsh-doubao-dock --file release.yml --allow-publish --dry-run --registry=https://registry.npmjs.org/
```

该命令从 `package.json` 的 `repository.url` 推断 `Jensen0925/dsh-doubao-dock`。在 npm 网页中配置时，字段应与下表一致：

| 字段 | 本仓库的值 |
| --- | --- |
| Provider | GitHub Actions |
| Organization or user | `Jensen0925` |
| Repository | `dsh-doubao-dock` |
| Workflow filename | `release.yml`，只填文件名 |
| Environment name | 留空，工作流未设置 environment |
| Allowed actions | 允许直接执行 `npm publish` |

已有绑定先检查其内容；需要更换时，由维护者确认并撤销错误绑定后重新配置。新绑定如因未及时发布而过期，按 npm 页面提示重新建立。详见 [npm Trusted Publishing](https://docs.npmjs.com/trusted-publishers/)。

### 版本号与准备提交

普通提交不修改版本号，也不发布 npm；推送 `main` 只运行 CI。后续改动先记录在 [CHANGELOG.md](CHANGELOG.md) 的下一版本草稿中。准备新发行时才运行版本脚本，版本号必须高于当前 `package.json`，并且尚未发布到 npm。

以下命令中的 `NEXT_VERSION` 统一替换为本次确定的新版本号（不含 `v` 前缀），不要重复使用已发布的版本：

```bash
node scripts/release.mjs NEXT_VERSION
```

脚本同步 `package.json`、服务端 `VERSION`、宿主请求 User-Agent、浏览器入口的备用显示版本，以及中英文 README 的安装包文件名。随后人工更新 [CHANGELOG.md](CHANGELOG.md)，核对描述、截图与实际功能。准备脚本不替代发布，也不提前把未发布版本写入插件索引。

```bash
corepack enable
pnpm install --frozen-lockfile
pnpm check
pnpm test:ui
pnpm pack
node scripts/check-archive.mjs dsh-doubao-dock-NEXT_VERSION.tgz
```

`pnpm check` 包含发布一致性检查 `pnpm check:release`；`pnpm pack` 的 `prepack` 也会执行该检查。界面测试使用模拟数据；需要首次安装浏览器时先运行 `pnpm exec playwright install chrome`。若本机没有 `corepack`，先运行 `npm install --global corepack`。

`check-archive.mjs` 检查安装包必需文件、包名与版本、临时和私有文件路径，并扫描常见文本 token、登录会话和私钥模式；CI 打包后也运行它。它不能证明所有凭据都已排除，也不会识别图片内容，发布前仍需逐张查看文档截图，确认没有真实账号、登录凭据或其他私人信息。

审查 `git diff`，只暂存本次已经核对的文件，再检查 `git diff --cached`，然后创建本次发布提交：

```bash
git commit -m "chore: release vNEXT_VERSION"
git push
```

先等分支 CI 通过，也可以在 Actions 页面选择发布工作流进行一次手动验证。`workflow_dispatch` 的 `dry_run` 默认是 `true`，只运行检查与打包，不发布 npm 或 GitHub Release。发布工作流即使是 dry-run 也会检查目标版本尚未发布；保留已发布版本号的普通提交应使用 CI 验证。

### 正式发布

在已经审核、检查通过的发布提交上创建新标签，再推送该标签：

```bash
git tag -a vNEXT_VERSION -m "vNEXT_VERSION"
git push origin vNEXT_VERSION
```

推送 `v*` 标签会触发正式发布。手动运行时，只有显式设置 `dry_run=false` 并选择已存在的版本标签才允许发布；所选标签必须与该提交的 `package.json` 版本一致。分支上的手动验证应保持默认 dry-run。

工作流复用完整 CI，在 Node.js 22/24 检查类型、离线测试、构建和安装包，另外运行 Chrome UI 检查与 DeepSeek Harness `0.2.2-rc.5`、`0.3.0-rc.1`、`0.3.0-rc.2`、`0.3.0-rc.3` 和 `0.4.0-rc.1` 插件安装检查。正式发布前确认标签匹配且目标版本尚未发布，发布使用禁用依赖缓存的检查结果，下载通过检查的安装包并验证 SHA256，然后用 OIDC 将同一份 `.tgz` 发布到 npm，附带 provenance。

正式版使用 npm `latest`，带预发布标识的版本使用 `next`。npm 发布成功后，工作流创建 GitHub Release，附上安装包、`SHA256SUMS` 和自动生成的发布说明；预发布版本标记为 Pre-release。

```bash
gh run list --workflow=release.yml --limit 5
gh run view RUN_ID --log-failed
npm view dsh-doubao-dock@NEXT_VERSION version dist.tarball --registry=https://registry.npmjs.org/
npm view dsh-doubao-dock dist-tags --json --registry=https://registry.npmjs.org/
```

将 `RUN_ID` 替换为实际运行编号。失败时先按日志确定是检查、OIDC、npm 发布还是 GitHub Release 阶段失败，不以标签存在或页面上出现版本号判断发布成功。若 npm 已有该版本而 GitHub Release 创建失败，应补完 GitHub Release，不重复发布该 npm 版本；若需要修改已打标签的代码，准备新版本与新标签，不强推旧标签。

### npm 发布后更新索引

`market-index.json` 是本项目维护的第三方插件索引，不表示 DeepSeek 官方审核、推荐或市场已收录。添加该索引源与从 npm/GitHub 安装插件是不同操作，具体入口取决于宿主支持的索引功能。

准备新版本期间，索引继续指向已经发布的版本；只有目标版本已能从 npm registry 读取后才更新索引。

确认目标版本已能从官方 npm registry 读取后，执行：

```bash
node scripts/release.mjs --repin
pnpm check:release
git diff -- market-index.json
```

`--repin` 读取 npm 的真实发布时间并更新索引，不手填当前时间，不把仅有 Git 标签或失败的发布尝试当作已发布版本。审查后单独提交并推送索引：

```bash
git add market-index.json
git commit -m "chore: repin index for vNEXT_VERSION"
git push
```

目标版本尚未出现在 registry 时，脚本会拒绝更新并列出已发布版本；先检查发布工作流及 npm 状态，再重试。索引提交保留已经发布的版本号，只触发 CI，不会再次发布 npm。

索引参考 [CodeArts Dock 的公开索引](https://github.com/Jensen0925/dsh-codearts-dock/blob/main/market-index.json)，采用 `format: 1`，以 `plugins` 数组描述插件。本项目条目使用自己的名称、说明、仓库和图标；关键版本字段为：

| 字段 | 含义 |
| --- | --- |
| `plugins[].name` | npm 包名 `dsh-doubao-dock` |
| `plugins[].versions[].version` | 已发布的 npm 版本，不带 `v` 前缀 |
| `plugins[].versions[].publishTimestamp` | npm 发布时间对应的 Unix 秒数 |
| `plugins[].versions[].source.type` | `npm` |
| `plugins[].versions[].source.registry` | `https://registry.npmjs.org/` |
| `plugins[].icon` | 固定到已发布版本源码的完整 commit 的本仓库图标 URL，不使用浮动的 `main` |

旧版本没有发布标签时，图标仍可固定到已核实的发布源码 commit，不能构造不存在的标签 URL。详情和截图沿用 npm 包内的 `locale/*.json`、`docs/` 和 `screenshots.json`，不向格式 1 索引添加未经支持的详情或截图字段。

### 社区目录投稿

参考 [awesome-deepseek-harness-plugins 贡献说明](https://github.com/imsai-sh/awesome-deepseek-harness-plugins/blob/main/CONTRIBUTING.md)，给仓库添加 `dsh-plugin` topic，再准备单个 `catalog/plugins/jensen0925--dsh-doubao-dock.json` 条目。`id` 为 `Jensen0925/dsh-doubao-dock`，`repository` 为本仓库 URL，填写准确、中立的中英文功能说明，`added` 使用实际投稿日期。分类和字段以目录的当前规范为准，不直接套用本项目索引的 `models` 分类。

新增条目的 PR 只提交对应的 `catalog/plugins/*.json` 文件，不修改生成的 README、工作流或脚本。目录从实际 npm 发布包读取安装目标；未发布 npm 包的条目只能浏览仓库，目录审核也不会执行第三方插件或代替运行时兼容性测试。提交后分别跟踪 PR 合并和 DSH 1024 Store 的同步状态，不将提交成功当作已收录。
