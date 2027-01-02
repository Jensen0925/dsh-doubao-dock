<div align="center">

<img src="icons/dsh-doubao-dock-256.png" width="96" alt="Doubao Dock icon" />

# Doubao Dock · 豆包驿站

**Bring Doubao Work models to DeepSeek Harness.**

Browser sign-in · Multiple account management · Model settings and tests · Credits and automatic check-in

[![npm version](https://img.shields.io/npm/v/dsh-doubao-dock?logo=npm)](https://www.npmjs.com/package/dsh-doubao-dock)
[![npm downloads](https://img.shields.io/npm/dt/dsh-doubao-dock?logo=npm)](https://www.npmjs.com/package/dsh-doubao-dock)
[![GitHub stars](https://img.shields.io/github/stars/Jensen0925/dsh-doubao-dock?style=flat&logo=github)](https://github.com/Jensen0925/dsh-doubao-dock/stargazers)
[![CI](https://github.com/Jensen0925/dsh-doubao-dock/actions/workflows/ci.yml/badge.svg)](https://github.com/Jensen0925/dsh-doubao-dock/actions/workflows/ci.yml)
[![MIT License](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

[简体中文](README.md) · English

[Install and update](#install-and-update) · [Quick start](#quick-start) · [Features](#features) · [FAQ](#faq) · [Changelog](CHANGELOG.md) · [Issues](https://github.com/Jensen0925/dsh-doubao-dock/issues)

</div>

Sign in through your browser and use your own Doubao Work account directly in Harness, without deploying a separate proxy. Keep accounts, models, and credits in one place. Pick a model to start chatting with streaming replies, visible reasoning, and tool calls handled by Harness.

> An unofficial third-party plugin with no affiliation with Doubao, ByteDance, or the operators of DeepSeek / DeepSeek Harness. A valid account with Work access is required. Model calls and tests may consume Work allowance. See [Security](SECURITY.md).

## Screenshots

| Browser sign-in, quick setup | Multiple accounts, one panel |
| :---: | :---: |
| [![Bring Doubao Work to Harness and start in three steps](docs/assets/market-overview.png)](docs/assets/market-overview.png) | [![Account pool, credits, and check-in status in the demo](docs/assets/market-accounts.png)](docs/assets/market-accounts.png) |
| **Choose models and test them in one place** | **Check credits while you chat** |
| [![Model catalog, reasoning settings, and availability tests](docs/assets/market-models.png)](docs/assets/market-models.png) | [![Check balances, refresh credits, and switch accounts beside the input](docs/assets/market-credits.png)](docs/assets/market-credits.png) |
| **Demo: account pool and member selection** | **New: check-in results at a glance** |
| [![Accounts checked when settings open, with demo pool members selected](docs/assets/account-pool-demo.png)](docs/assets/account-pool-demo.png) | [![Two demo accounts checked in, showing the result summary, completion badges, and updated credits](docs/assets/checkin-demo.png)](docs/assets/checkin-demo.png) |

These screenshots show the 0.4.x development preview with demo data and a mock message input. The automatic switching shown here is a demo feature. Installed deployments use one official desktop signer and support manual switching with Doubao. Click a screenshot for the full view. Doubao determines model availability, multipliers, and balances. Credits are query snapshots.

The check-in screenshot shows **20 demo credits** claimed per account without contacting the real check-in service. It does not represent the reward amount of an actual activity.

<details>
<summary>Show dark theme and narrow layout</summary>

![Doubao Dock dark theme](docs/assets/dark-demo.png)

<img src="docs/assets/mobile-demo.png" width="390" alt="Doubao Dock account management on a narrow screen" />

</details>

## Install and update

Before installing, you need:

- **DeepSeek Harness** with third-party bundle support. The current source has been checked against the host interfaces in `0.2.2-rc.5`, `0.3.0-rc.1`, `0.3.0-rc.2`, `0.3.0-rc.3`, and `0.4.0-rc.1`. See the [compatibility notes (Chinese)](docs/DEVELOPMENT.md#环境准备).
- A Doubao account with access to **Work mode**.
- **Chrome or Edge on the computer running the plugin**, for sign-in in a separate window and check-in in headless mode.

### Install in Harness

Open the installation entry in the plugin manager, enter the npm package name, and follow the prompts to install and enable it:

```text
dsh-doubao-dock
```

The npm release includes compiled files. Check for updates in the plugin manager and restart if prompted by the host.

<details>
<summary>Other options: CLI, Git, offline package, and custom index</summary>

**CLI:** If the Harness CLI is configured, run the commands below. Replace `web` with your actual profile:

```sh
# Install
dsh plugin --profile web add dsh-doubao-dock

# Update to the latest release
dsh plugin --profile web update dsh-doubao-dock@latest
```

**Git:** Enter the repository URL in the plugin manager:

```text
https://github.com/Jensen0925/dsh-doubao-dock.git
```

Git installations compile locally. If the host asks you to allow build scripts, allow them in the relevant profile and retry.

**Offline package:** Download `dsh-doubao-dock-0.12.2.tgz` from [GitHub Releases](https://github.com/Jensen0925/dsh-doubao-dock/releases), verify it against `SHA256SUMS` from the same release, and install it through the host's local package installation entry.

**Custom index:** Harness versions supporting format 1 custom plugin indexes can add this project's index under **插件 → 发现 (Plugins → Discover)**:

```text
https://raw.githubusercontent.com/Jensen0925/dsh-doubao-dock/main/market-index.json
```

The index points to published npm packages. See the [publishing guide (Chinese)](RELEASE.md#给使用者) for more installation and index details.

</details>

Install through the Harness plugin manager or CLI. Running `npm install` alone does not enable the plugin in the host.

## Quick start

The settings interface uses Chinese labels.

1. **Sign in:** Open **设置 → 豆包 → 账号 (Settings → Doubao → Accounts)**, choose **添加豆包账号 (Add Doubao account)**, and complete sign-in in the separate browser window.
2. **Choose models:** Open **模型 (Models)** and review the catalog synced after sign-in. If it has not loaded, choose **同步在线目录 (Sync live catalog)**. Enable the models you want, adjust their settings, and select **保存模型配置 (Save model settings)**.
3. **Start chatting:** Return to your conversation and select a model under **豆包工作 · Doubao Work** in the model picker.

The first-use guide walks you through adding an account, checking the desktop account, and syncing models. **验证首个文本模型 (Verify the first text model)** sends a real request and may consume Work allowance. You can also go straight to a conversation in Harness.

Before switching, check that the account appears in the avatar menu in the Doubao desktop client. On the plugin’s **账号 (Accounts)** tab, choose **一起切换 (Switch both)** next to the account you want. If the plugin already has the right account selected, choose **同步到豆包 (Sync to Doubao)** on its row.

> **Still waiting after sign-in?** If the plugin reports a missing Work request identity, switch to Doubao **Work mode** in the browser window it opened, **send one message yourself**, and return to the plugin to wait for verification. The sign-in flow does not send that message for you.

## Features

### Multiple accounts and connection limits

Use **账号 (Accounts)** to add, rename, switch, or remove accounts, and check sign-in status, available allowance, and today's check-in status. Browser sign-in uses a separate Chrome / Edge profile without reading or modifying your existing browser profiles. For account API requests, the device-identity reader reads only the official desktop client’s device ID from disk, while account requests require its signing bridge with a matching account; an unavailable bridge or account mismatch stops locally; see the signing-bridge FAQ below. Signing in to the same user again updates the existing session. Adding, signing in again, or successfully importing an account automatically runs one check and updates its account row.

When you open plugin settings with saved accounts and no sign-in in progress, the plugin runs a read-only check for the selected account if it has never been checked or its last check was at least 24 hours ago, updating sign-in status and attempting to refresh its balance. It separately queries missing check-in status for today, using Beijing time. Account rows distinguish **今日已签 (Checked in today)**, **今日未签 (Not checked in today)**, **暂无活动 (No activity)**, and **签到查询失败 (Query failed)**; unqueried status appears as **待检查 (Awaiting check)**. Results are saved locally per account, so reopening settings or restarting the plugin does not reset the interval. Switching tabs or refreshing state in the background does not repeat the check. You can choose **检查当前账号 (Check current account)** at any time to check manually. Authentication failures from actual model requests also update the corresponding account's status directly. Check-in queries read the official activity page in a disposable headless Chrome / Edge session, without claiming rewards or sending model conversations.

**一起切换 (Switch both)** first checks which account is signed in to Doubao. Only a confirmed mismatch prompts the plugin to select an account from the desktop avatar menu. The plugin updates its selection only after verifying the target user ID. Wait for any reply in progress to finish before switching.

If the account is missing, choose **添加账号 (Add account)** in the desktop avatar menu and sign in. The plugin stops if it cannot distinguish accounts with the same name. If verification fails after switching, the plugin keeps its previous selection, but Doubao may already have switched. Check the avatar menu, select the intended account there, and retry the corresponding action in the plugin. Resend the original message manually if needed.

**Continuing a conversation after switching accounts** requires confirmation if your manual selection differs from the last account the plugin recorded for that Harness conversation. The plugin blocks the request before sending history. Check both accounts and match the confirmation ID in Doubao Dock settings with the one shown in Harness. To keep the history private, choose **拒绝本次传递 (Decline)** and switch back or start a new conversation.

After choosing **仅允许一次 (Allow once)**, **return to the original conversation and retry manually**. Only then does the plugin create a new cloud conversation under the target account and send the **full history supplied by Harness, including messages and tool results**. Approval works once for this conversation and the target account’s current login. It expires **five minutes after the confirmation request was created**. Expiry, a changed target login, or a plugin restart requires a new confirmation.

Account checks and credit refreshes query only the account selected in the plugin. Keep the official desktop client signed in to that user. Other accounts retain their cached results. Switch accounts before querying them. Check-in and its status queries use isolated browser sessions.

Installed deployments share one official desktop client. The Accounts tab hides the automatic switching control and uses your manual selection even if an older configuration enabled automatic switching. The standalone demo uses isolated simulated transports. Its automatic pool keeps its existing routing rules, with no added prompt for automatic selection. Only connections that explicitly support independent signing for each account can check and refresh all accounts.

### Account backups and migration

Account rows show credits and check-in results; click a balance to expand its allowance details. Use **导出全部 (Export all)** in the bottom toolbar to back up accounts, or import a JSON backup created by this plugin. If the complete backup exceeds the size limit, the page offers an account selector and **导出所选账号 (Export selected account)** so accounts can be saved separately. Imports restore each session in a separate temporary official browser page, verify its identity through read-only requests, merge matching users, and report each result. Each file supports up to **2 MiB / 50 accounts**. Backups transfer accounts only, without model settings or quota data. If accounts already exist, imports preserve the current selection.

**Backups contain unencrypted login credentials, including cookies. Do not share or upload them.** Expired sessions require signing in again.

### Model settings and tests

Search by model name, alias, ID or key. Filter by credit multiplier, image input, reasoning support, tools or pinned status. Enable or disable the matching models and save the draft. The main batch test covers all enabled text models. The filtered test covers only enabled text models in the current results.

Expand **高级 (Advanced)** to edit a display alias, default output budget (1–8192), tool access and pinned status. Drag the sorting handle or use the move buttons to reorder models within a group. Aliases preserve model IDs and subscription requirements. Disabling tools on an ordinary model also disables its built-in image generation tool.

| Setting | What it does |
| --- | --- |
| Enabled models | Choose which models appear in the Harness model picker. |
| 图片 (Image) | Enable only for models that support images. Save to send Harness image attachments. |
| Thinking | Request thinking on or off, subject to the model's support. |
| Default reasoning level | Choose from the levels provided by the live catalog. |
| Context length | Adjust the context budget used by the plugin. |

Choose **保存模型配置 (Save model settings)** to save preferences locally for the manually selected account. Switching accounts updates the Harness model list. Accounts with no saved preferences inherit the default catalog. Catalog sync preserves compatible preferences for each account. Removing an account removes its preferences. The demo’s automatic pool shares the default settings.

A version check protects newer settings from stale drafts. If a save conflicts, check the account and differences before merging local changes or choosing **放弃修改 (Discard changes)** to load the latest configuration. Context budgets and default output lengths are plugin settings. Doubao determines the actual limits.

Under **模型 → 生成超时 (Models → Generation timeouts)**, the default wait for the first content is **180 seconds**. New reasoning, text, or image output resets the **180-second** idle timer. Heartbeats and empty ACKs do not reset it. Each model request has a **30-minute** total limit. A task can make several requests, each with its own timer. Choose **保存超时设置 (Save timeout settings)** to apply changes to future requests across all accounts and models. Active requests keep their existing limits.

**Doubao 2.1 Pro requires a subscription.** It stays disabled on the first catalog sync; enable it after confirming the active Doubao account has a valid subscription. Existing selections are preserved. Catalog visibility and a credit balance do not establish subscription eligibility; Doubao validates access.

**Each test sends a real request and may consume Work allowance.** Save your settings before choosing a test. Account checks and credit refreshes are read-only and send no model conversations.

Turn on **预设与专项测试 (Presets and focused tests)** above the model list. On supported model cards you can then choose **日常 (Daily)**, **低消耗 (Low usage)**, or **深度推理 (Deep reasoning)**, or test image input and reasoning separately.

| Test | What it checks |
| --- | --- |
| 测试模型 (Test model) | Sends one short text request to check availability. |
| 测试图片输入 (Test image input) | After enabling and saving image input, sends a built-in red sample and checks whether the model identifies the color. |
| 测试思考 (Test reasoning) | Requests the highest available reasoning level and reports whether visible reasoning was returned. |
| 试生成图片 (Generate a test image) | Runs Seedream separately. A valid image link is required to pass. Up to four previews are shown. Activity logs omit image links. |

A batch checks only enabled text models in sequence. **停止后续测试 (Stop remaining tests)** lets the current request finish. A changed account, login, or settings revision also stops subsequent requests. Tests do not execute local tools. Verify tool handoff in a real task.

To use **Computer Use**, enable the built-in plugin in Harness and choose a model that supports tool calls. The adapter forwards `cua_run_code` or `cua` only when Harness declares it for the current turn. Harness manages application permissions. To analyze screenshots, enable image input on a compatible model. Screenshots are sent to Doubao as part of the conversation.

**Tool isolation:** Doubao receives verified Harness general tools and this adapter's native image capability by default. Other plugin tool names, including WorkBuddy video, CodeBuddy agents, and unknown new tools, stay unavailable. To opt in to an additional tool, list its full name in the Harness plugin configuration `allowedPluginTools`; Harness must also declare that tool in the current request. Prefixes and wildcards do not grant access. The `run_code` tool bus stays disabled by default; enabling it can expose additional Host tools through the bus. `workbuddy_draw_image` and the adapter's private image tool name remain reserved for the native image route.

Harness tool declarations do not include plugin provenance. This policy limits visibility and calls by name; it cannot authenticate the plugin registering a matching name and is not a sandbox for shell commands, subagents, or workflows. It applies only to this adapter's Doubao requests and leaves other plugins' global registrations intact.

### Images, projects, and stream recovery

Version `0.5.0` adds these capabilities:

- **Image input:** Select **图片 (Image)** for ordinary models only when the model itself supports it. The Doubao catalog does not provide complete modality metadata, so this stays off by default. Each request accepts up to 10 images, each at most 20 MiB. When history exceeds that limit, Harness offloads the oldest images and retries; offloaded images retain text placeholders only. Upload an image again to have the model inspect it again.
- **Projects:** Optional Harness plugin settings `projectId` (1–32 digits) and `projectName` (optional display name) bind newly created Doubao cloud conversations to a project. Leave `projectId` empty to disable this. Continuations do not move existing conversations.
- **Settings theme:** The optional Harness plugin setting `theme` accepts `auto` (default; follows the host or system), `light`, or `dark`. An explicit theme gives the settings page, credit portal, and native form controls a fixed light or dark palette instead of inheriting dark host aliases, so forcing light on a dark host no longer leaves dark text on a dark background.
- **Images from ordinary models:** With model tools and the Seedream entry enabled, ordinary Doubao models can use an internal tool to generate images through Seedream on the same account, then continue file tasks. `workbuddy_draw_image` is excluded from their tool list. Failures, a disabled image entry, and unsupported reference-image edits never fall back to WorkBuddy. Each Harness step can issue at most one internal image request. The dedicated entry prefers a non-subscription carrier from the catalog.
- **Seedream images:** After syncing the catalog, select **豆包 生图（Seedream）**, alias `image-gen`, to receive Markdown images. Hover over an image and click the download icon in its bottom-left corner to save the original to your Downloads folder; hovering over the icon shows “下载原图” (Download original). Availability and allowance depend on the upstream account. Harness context compaction returns a text summary and does not generate images.
- **Stopping accepted turns:** After an upstream ACK, cancellation, timeout, premature EOF, or the caller closing the stream early triggers a best-effort server stop. It has an independent three-second deadline and cannot replace the original result. Completed turns and successfully handed-off tools are not stopped.
- **Sub-agents and async task streams:** When Doubao hands a task to an organizer agent or sub-agents, the main reply ends first and further progress lives on separate async task streams. The adapter follows those streams and forwards each sub-agent's task card, search and tool status, its report (shown as visible reasoning), and the organizer's later summary as the answer. A single request follows at most 100 task streams, heartbeats refresh the idle timeout, and a broken task stream reports an explicit error instead of silently returning a partial result.
- **Rejected continuations:** An existing continuation rejected with `710020202` can be retried once in a fresh conversation using the full history, only before any text, reasoning, image, or tool event arrives. The reconstructed prompt must also fit the byte bound. Failed retries and requests that have produced output are not replayed again.
- **Repetitive reasoning:** A sustained-repetition guard stops forwarding reasoning while allowing upstream generation, text, and tool handoff to continue. Set `DOUBAO_DOCK_THINKING_GUARD=0` to disable it. Prefix-based cumulative-snapshot inference is not included; ordinary deltas are preserved.

### Optional review and creation APIs

On hosts with subagents and tools, set `enableReviewer` to `true` to register `doubao_dock_review`. It is off by default. Other models can then delegate a text task to the current Doubao account, consuming Work credits. The reviewer receives only the delegated text and has no parent history or tools.

Local management APIs provide creation tasks, shared conversation imports, web drafts and a gallery. These have no separate settings tab. Send web drafts manually in the Doubao window and check results in the original conversation.

The gallery is off by default. When enabled, it stores generated images and prompts under `gallery/` in the configuration directory, up to 100 images and 256 MiB per account. Disabling it keeps existing items. **Account backups exclude artwork.** Removing an account with saved images requires separate confirmation of permanent deletion. Cancel and copy `gallery/` first to keep your work.

### Credits in a conversation

Use **账号 → 积分预警** to set a low balance threshold. The account row and popover use the latest known balance. A warning also appears by the composer for the selected account. Zero warns when credits run out. Clear and save the field to disable warnings. A countdown appears when Doubao supplies a reset time. Alerts never switch accounts or block requests.

[dsh-context](https://github.com/bowenliang123/dsh-context) can show context analysis and usage estimates across sessions. Doubao Dock does not report billed token counts to Harness. Estimated tokens and model multipliers cannot establish actual credits charged.

The entry to the right of the message input shows the current account's credits only when a model provided by Doubao Dock is selected. It stays hidden for other providers or when the model selection is unknown. Open it to view cached balances across accounts, refresh the current account, switch manually, or open settings. Promotional credits explicitly reported as expiring within the next **seven days** are shown separately. Unavailable balances appear as `—`.

The popover shows the last balance update and request status for each account. Names are informational. Choose **同步并切换 (Sync and switch)** beside the target account, or **同步到豆包 (Sync to Doubao)** for the current selection. Wait until a cooldown ends before retrying manually. For a paused account, choose **打开设置处理 (Open settings)**.

### Manual and automatic check-in

On the Accounts tab, **一键签到 (Check in all)** processes eligible accounts in order. Each account uses a disposable headless browser. Install Chrome, Edge, or Chromium locally. The official Doubao activity page generates the request. The plugin checks account identity before and after each claim, verifies its outcome, and removes the temporary browser profile. A failure on one account does not interrupt the rest.

The daily summary uses Beijing time (`Asia/Shanghai`, UTC+8). It shows new claims and credits, previous check-ins, unavailable activities, and accounts that need attention. Completed accounts stay in the results without another claim.

- **可安全重试 (Safe to retry)** lets you choose **重试签到 (Retry check-in)** for one account.
- **待核对 (Awaiting review)** means the previous outcome is unclear. Automatic check-in and Check in all skip the account. Choose **检查状态 (Check status)** for a read-only check of the official activity page. Only a fresh result confirming no check-in today allows a manual retry. A failed check or unknown error never authorizes a retry by itself.
- **需先处理 (Action required)** accounts are also skipped. Follow the sign-in or verification guidance in the account row.

**Automatic check-in is off by default** and can be enabled on the Accounts tab. It starts at **09:00 Beijing time each day** and never runs before that time. Enabling it or starting the plugin after 09:00 immediately checks for unclaimed daily rewards. The plugin checks once per minute while running; after sign-in, any missed daily claim is picked up by the next check at the latest. It covers all saved accounts, regardless of account pool membership, and skips accounts already checked in that day using Beijing time. Automatic claims use the same sequential, isolated headless browser sessions. Manual **Check in all** is available at any time.

Only recognized temporary failures are retried automatically, at least one hour apart, with at most three automatic attempts per account per day. Expired sessions, risk-control challenges, missing request identity, unconfirmed results, and reward delivery failures require manual review. Turning the switch off cancels scheduled and ongoing automatic check-ins. Manual check-ins continue.

Harness and the plugin must remain running. Check-in cannot run while the host is stopped or the computer is shut down or asleep. When it resumes, the plugin checks for missing claims from 09:00 Beijing time that day.

As of December 2, 2026, two accounts have completed new 200-credit claims through the plugin's production check-in flow and passed the balance readback. The headless browser preserves matching User-Agent and Client Hints and uses native browser pointer events for the official page button. See the [verification record (Chinese)](docs/CHECKIN-VERIFICATION.md).

### Activity and diagnostics

**活动记录 (Activity)** groups local operation results by Beijing time and keeps up to 200 records across restarts, within a 1 MiB log budget that removes the oldest entries first. Successful operations use compact rows; failures show safe reasons, advice, and expandable details. The **仅看异常 (Exceptions only)** switch includes failed and partially completed batches. Refresh, clear, and copy failure details are available.

Records preserve account-name snapshots after an account is renamed or removed. Check-in and bulk quota refreshes retain per-account outcomes; already-claimed and unavailable rewards are not counted as new claims. Logs exclude cookies, User-Agent, device parameters, conversation content, and raw upstream exceptions.

**诊断 (Diagnostics)** summarizes plugin, account, and model status and lets you copy redacted diagnostics. When reporting an issue, include the Harness version, plugin version, reproduction steps, and diagnostic information.

## Supported scope and notes

- **Supported:** Text workflows, image input for ordinary models, Seedream image generation, streaming replies, visible reasoning, and Harness tool handoff. Enable image input on the Models page only when the model itself supports it; the current Doubao catalog does not provide complete image capability metadata, so the plugin does not enable it for every model. Harness handles tool execution and approval; the plugin passes requests and results for tools declared in the current turn.
- **Unavailable:** Doubao client CUA and cloud computers.
- **Clarifying questions:** When Doubao asks for more information, the questions and their option labels come back as this turn's reply and the turn ends instead of waiting out a timeout. Reply in Harness to send the information to the same Doubao conversation; if that conversation keeps waiting on an interaction in the Doubao client, answer there.
- **Approval cards.** In compatible Harness composers, handle the pending operation in the official Doubao client, then select **已在豆包处理，继续** to resume reading the original response. The plugin never submits an upstream approval or automatically replays the message. You can stop the turn at any time. If Doubao does not confirm a stop during an interactive wait, new requests on that account pause. Check the official client and reverify the account before retrying. Each card expires after five minutes or at the overall request deadline, whichever comes first. If the composer is unavailable, a card lacks a usable ID, or the stream closes, check the client before retrying manually. Cross-account history transfer is a separate, one-use choice in the composer or settings. It still requires a manual retry.
- **Multiple accounts** support manual switching in both the plugin and Doubao. Check the destination account before sharing conversation history. The plugin never switches desktop accounts in the background.
- **Check-in** supports manual claims and opt-in automatic check-in, which requires the host to be running. Choose **检查状态 (Check status)** for unconfirmed results. Follow any verification prompts on the official page.
- **Locally stored login credentials:** Version `0.5.0` seals saved sessions; exported account backups remain plaintext, and old state or recovery backups may also contain plaintext credentials. Conversation requests are sent to Doubao and create cloud conversations. See [Security](SECURITY.md) for permissions and data handling boundaries.

The Doubao Work protocol is not a stable public API. Upstream changes may affect sign-in or model calls. A listed model does not guarantee account access, and balances and multipliers are not a live bill. Use accounts you own or are authorized to access.

## FAQ

<details>
<summary>Why are the settings page or models missing after installation?</summary>

Check that the plugin is enabled, inspect Harness loading errors, and restart if prompted. Git installations also need permission to run build scripts. After signing in, sync the catalog, enable the models you need, and save. Avoid enabling another plugin that registers the same `doubao` provider.

</details>

<details>
<summary>Do I need a Doubao API key? Can I sign in on a remote server?</summary>

This plugin uses a Doubao Work login session, rather than a Volcengine Ark API key. Browser sign-in opens Chrome / Edge / Chromium on the machine running the plugin, and you need to interact with that window. Accessing a remote Harness page does not open the sign-in window on the visitor's computer.

Management endpoints currently accept only loopback Host headers. For remote use, forward the host port through SSH or an equivalent tunnel and access it through `localhost` or `127.0.0.1`. Direct access through a LAN address or remote domain is rejected.

</details>

<details>
<summary>Why do conversations appear in the Doubao client? Can I disable syncing?</summary>

Normal model requests create cloud conversations under the Doubao account, which may appear in official clients signed into that account. There is currently no verified option to disable history storage for Work mode.

Automatic title requests explicitly marked by Harness produce a short title locally from the first user message; updates keep the existing title. They no longer create an extra cloud conversation for the title. Normal conversation requests still create cloud conversations.

</details>

<details>
<summary>What if a session expires, allowance runs out, or a model request fails?</summary>

First check sign-in status, Work permissions, and allowance on the Accounts tab. Add the account again if the session expires. Complete human verification manually if the official page requests it. Code `710022004` alone does not distinguish request frequency, device identity problems, and security verification. Check Diagnostics and the official page before repeatedly signing in again. If allowance runs out, choose **一起切换 (Switch both)** next to another account. The plugin never replays a response in progress or retries through another account after a sign-in failure, risk restriction, or network error. If the problem persists, check Diagnostics and include redacted information in your report.

Model generations for one account, including model tests in Settings, run serially. Its HTTP APIs share a capacity-one token bucket that refills once per second. Text uses SSE; only native-task local commands retain empty ACK polls with a fresh random 1–3 second delay. New 429 or security-check refusals advance a 10-second, 30-second, then 120-second cooldown and reject existing queued requests; expiry never automatically replays them. Verification pauses are shared across clients for the account. Saving a verified login lifts the pause while retaining any cooldown. Removing an account or replacing its login invalidates old requests and queued work; late errors from the old session cannot pause the new login. Lower request volume does not prove that an existing upstream restriction has been removed.

</details>

<details>
<summary>Why can the official client work while the plugin receives 710022004?</summary>

The official client and older plugin versions that sent direct requests use different signing environments, device identities, and login sessions. The current plugin requires the official page to sign account API requests. Code `710022004` alone does not establish why the upstream service refused a request or whether human verification is required.

Strict signing is the default for chat, model tests, account checks, allowance, model discovery, projects, task handshakes, and stopping a generation. A missing client, unavailable bridge, unconfirmed identity, or account mismatch returns a local error. Background queries attach to an existing client without starting it, restarting it, or switching accounts. An explicit request to switch both accounts can prepare the signing bridge. Before dispatch, the bridge verifies the expected account again in the actual page connection that sends the request. A changed page or mismatched account stops the operation.

At the CDP request pause point, the bridge captures the actual identity-request cookies, including HttpOnly values, in memory. Changed login cookies or Authorization block business dispatch; a continued business request explicitly uses the verified credential snapshot. Its temporary marker is removed before transmission. Credentials are never written to disk, logs, or diagnostics, and the official client's cookie database is not read. Real offline Chrome/CDP tests cover the account-switch race; compatibility with the official client's signing SDK still requires separate live acceptance.

The bridge preserves the actual HTTP status, content type, and error body for consistent classification. HTTP 429 headers immediately start account cooldown, even if the body stalls. A generation with an uncertain result is not replayed automatically, and a risk refusal does not trigger another generation through a different transport. The transport API is strict by default too: `bridge: false` returns local `BRIDGE_DISABLED`, while the deprecated `bridgePolicy: 'fallback'` input still enforces strict signing. The stream parser handles missing SSE content types, comments, multiline data, and split frames. Diagnostics retain only the normalized content type and up to 16 allowed event names.

Accounts show request pauses and cooldowns separately from cached sign-in health. For a paused account, select **打开官方验证页面** to restore its session in an isolated official browser page. First confirm in the official client that the previous generation has ended, then complete any verification actually shown. Return to Settings and select **已完成核对，重新验证**. Only a fresh verification of the same user followed by a successful session save lifts the local pause. Opening or cancelling keeps the pause; rate cooldown remains, and the original request requires a manual retry. Diagnostics report only paused and cooling account counts. The desktop signing bridge still requires the same account.

Browser sign-in verifies the account in its own official page. Cookie and backup imports restore the imported session in a separate temporary browser and verify that session, rather than trusting the desktop account's identity. Image-upload authorization is prepared through the signing bridge; object-storage uploads retain their temporary credentials and native HMAC protocol.

Disable desktop device-ID reading with `DOUBAO_DOCK_DESKTOP_IDENTITY=0`. Setting `DOUBAO_DOCK_SIGNED_BRIDGE=0` blocks account APIs locally with `BRIDGE_DISABLED`; it never enables direct requests. The bridge's default debugging port is `9222`, configurable through `DOUBAO_DOCK_BRIDGE_PORT`.

On Windows, the plugin looks for Doubao Work and Doubao using running processes and uninstall records. It then checks common installation folders, including `Program Files` and `Program Files (x86)` on local fixed drives. When both the installation folder and its `app` subfolder contain the executable, the plugin prefers the one in `app`. To set the path explicitly, point `DOUBAO_DOCK_CLIENT_PATH` to the client executable, such as `D:\Program Files\DoubaoWork\app\DoubaoWork.exe`.

Doubao Work's `chrome://doubaowork-chat` page is also accepted as a signing page; identity and business requests include the browser's existing cookies, which are verified and pinned before dispatch. A running desktop client without the debugging port requires a restart; the default flow asks first, and background account or allowance checks do not prompt or quit the client. The confirmation dialog waits up to 120 seconds by default (tunable with `bridgeConfirmTimeoutSeconds`); if it is not confirmed, the turn ends before any chat request is sent. Doubao Work compatibility is covered by offline fixtures; live validation of its signing SDK remains separate.

On Windows, closing the window may leave Doubao in the system tray or running in the background. After an approved restart, the plugin requests a normal exit and waits, then cleans up remaining `Doubao.exe` and `DoubaoWork.exe` processes only if the whole group has no main window. It checks again immediately before cleanup. Any main window or unconfirmed state stops the restart. If `BRIDGE_QUIT_FAILED` persists, save your work, fully quit Doubao from its system tray menu, and check those processes and process-query permissions in Task Manager before retrying.

These changes close unsigned business-request paths and automatic replay after risk refusals. They cannot guarantee long-term freedom from upstream account restrictions or verification requirements. The new paths have only been tested offline; success, refusal, completion, and stream-interruption rates still require observations from actual use. Complete verification manually only when the official page presents it, then save a verified login to lift a local verification pause.

</details>

<details>
<summary>Why does switching an existing conversation to Doubao return 710020202 / common invalid param?</summary>

From version `0.5.0`, an existing continuation rejected with `710020202` is retried once in a fresh cloud conversation, only before any text, reasoning, image, or tool event and when the full prompt fits the byte bound. Otherwise, run the Harness `/compact` command or start a new conversation before retrying. Initial requests and context resets combine the system prompt, message history, and tool descriptions into one Work message. Ordinary conversations reuse their cloud thread and send only new content when the confirmed history prefix matches. Model context budgets and billion-context settings do not raise Doubao's message size limit.

After an upstream rejection, the current source uses the error and the complete prompt's UTF-8 byte count to distinguish oversized requests from other invalid parameters. The error shows the byte count, tool count, and recovery advice. Code `710020202` can also indicate other parameter problems, so the code alone does not establish context overflow. See the [implementation notes (Chinese)](docs/IMPLEMENTATION.md#旧会话请求拒绝诊断2026-12-03).

</details>

<details>
<summary>What if switching to a Doubao model fails during context compaction?</summary>

Run the Harness `/compact` command or start a new conversation before switching. The configured context length is a budget advertised to Harness; you can raise it when appropriate, but this does not change Doubao's actual context capability. Harness controls compaction policy and thresholds, which this plugin cannot adjust.

</details>

<details>
<summary>Where is local data stored? How do I migrate accounts?</summary>

The default location is `~/.config/dsh-doubao-dock/state.json`. If `APPDATA` or `XDG_CONFIG_HOME` is set, the corresponding configuration directory is used; `DOUBAO_DOCK_HOME` can specify a separate directory. The neighboring `conversation-bindings.json` stores account ownership, cloud cursors, and context hashes for continuation, without cookies or message bodies. Removing the most recent account deletes its cloud cursor and retains only the Harness conversation ID and local account ID as a source marker, so a later cross-account continuation still requires confirmation.

Version `0.5.0` migrates old plaintext sessions to Windows current-user DPAPI or, on macOS / Linux, AES-256-GCM with a same-directory `credentials.key`. The latter is not an OS keychain and is not bound to a machine or system user: anyone with the full config directory, including the key, can decrypt its sessions. If a key is missing or sealed credentials cannot be read, the original state is backed up to owner-only `state.credential-recovery-*.json` files before replacement, and the plugin can still start for sign-in again. A failed backup preserves the original file. Recovery backups may contain old plaintext credentials and must remain private.

Use account export and import to migrate accounts; account backups exclude conversation bindings. Exports still contain unencrypted login credentials, the destination machine still needs access to Doubao, and expired sessions require signing in again.

</details>

## Development and contribution

You need Node.js `^22.19.0 || >=24.9.0` and pnpm `10.18.3`. Run from the repository root:

```sh
pnpm install --frozen-lockfile
pnpm check
pnpm dev --demo
```

The demo preview uses simulated accounts and a mock upstream service without consuming real allowance. See the [development guide (Chinese)](docs/DEVELOPMENT.md) for setup, browser checks, screenshot updates, and local packaging.

| Document | Contents |
| --- | --- |
| [Development guide (Chinese)](docs/DEVELOPMENT.md) | Setup, preview, automated checks, and directory conventions. |
| [Implementation notes](docs/IMPLEMENTATION.md) | Protocol adaptation, tool handoff, and verification boundaries. |
| [Check-in verification record (Chinese)](docs/CHECKIN-VERIFICATION.md) | Live claim results, browser corrections, and remaining verification. |
| [Upstream support requirements (Chinese)](docs/UPSTREAM-SUPPORT.zh.md) | Future integrations and their acceptance criteria. |
| [Publishing and plugin indexes](RELEASE.md) | npm publishing, release checks, and index maintenance. |
| [Changelog](CHANGELOG.md) | Changes in each version. |

Give the project a Star on [GitHub](https://github.com/Jensen0925/dsh-doubao-dock), and share feedback and improvements through [Issues](https://github.com/Jensen0925/dsh-doubao-dock/issues) or a pull request.

## License and acknowledgments

Licensed under [MIT](LICENSE). See [Third-party notices and acknowledgments](THIRD_PARTY_NOTICES.md) for reference projects, dependencies, and their licenses.

Doubao, 字节跳动 / ByteDance, DeepSeek, and DeepSeek Harness names and trademarks belong to their respective owners and are used only to identify compatible services.

Disconnecting a settings page cancels queued and running model tests. Explicit verification pauses and unconfirmed generation stops survive restarts and ordinary account selection changes. Check the official client before signing in again to resume.
