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
| [![Bring Doubao Work to Harness and start in three steps](docs/assets/market-overview.png)](docs/assets/market-overview.png) | [![Account status, credits, check-in, and opt-in account pooling](docs/assets/market-accounts.png)](docs/assets/market-accounts.png) |
| **Choose models and test them in one place** | **Check credits while you chat** |
| [![Model catalog, reasoning settings, and availability tests](docs/assets/market-models.png)](docs/assets/market-models.png) | [![Check balances, refresh credits, and switch accounts beside the input](docs/assets/market-credits.png)](docs/assets/market-credits.png) |
| **Demo: account pool and member selection** | **New: check-in results at a glance** |
| [![Accounts checked when settings open, with automatic switching enabled and pool members selected](docs/assets/account-pool-demo.png)](docs/assets/account-pool-demo.png) | [![Two demo accounts checked in, showing the result summary, completion badges, and updated credits](docs/assets/checkin-demo.png)](docs/assets/checkin-demo.png) |

Screenshots use demo data from the current source preview. The account-pool image uses isolated simulated account transports. Installed deployments use one official desktop signer and do not support automatic switching across users. The message input is a development mockup. Click to view full size. Actual models, multipliers, balances, and availability depend on Doubao's response; credits are query snapshots.

The check-in screenshot shows **20 demo credits** claimed per account without contacting the real check-in service. It does not represent the reward amount of an actual activity.

<details>
<summary>Show dark theme and narrow layout</summary>

![Doubao Dock dark theme](docs/assets/dark-demo.png)

<img src="docs/assets/mobile-demo.png" width="390" alt="Doubao Dock account management on a narrow screen" />

</details>

## Install and update

Before installing, you need:

- **DeepSeek Harness** with third-party bundle support. The current source has been checked against the host interfaces in `0.2.2-rc.5` and `0.3.0-rc.1`. See the [compatibility notes (Chinese)](docs/DEVELOPMENT.md#环境准备).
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

**Offline package:** Download `dsh-doubao-dock-0.7.5.tgz` from [GitHub Releases](https://github.com/Jensen0925/dsh-doubao-dock/releases), verify it against `SHA256SUMS` from the same release, and install it through the host's local package installation entry.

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

To change accounts, select the account manually and sign in to the same user in the official desktop client. The current connection supports only the desktop client’s signed-in user. **Automatic switching across accounts is unavailable**; the switch is disabled with an explanation.

> **Still waiting after sign-in?** If the plugin reports a missing Work request identity, switch to Doubao **Work mode** in the browser window it opened, **send one message yourself**, and return to the plugin to wait for verification. The sign-in flow does not send that message for you.

## Features

### Multiple accounts and connection limits

Use **账号 (Accounts)** to add, rename, switch, or remove accounts, and check sign-in status, available allowance, and today's check-in status. Browser sign-in uses a separate Chrome / Edge profile without reading or modifying your existing browser profiles. For account API requests, the device-identity reader reads only the official desktop client’s device ID from disk, while account requests require its signing bridge with a matching account; an unavailable bridge or account mismatch stops locally; see the signing-bridge FAQ below. Signing in to the same user again updates the existing session. Adding, signing in again, or successfully importing an account automatically runs one check and updates its account row.

When you open plugin settings with saved accounts and no sign-in in progress, the plugin runs a read-only check for the selected account if it has never been checked or its last check was at least 24 hours ago, updating sign-in status and attempting to refresh its balance. It separately queries missing check-in status for today, using Beijing time. Account rows distinguish **今日已签 (Checked in today)**, **今日未签 (Not checked in today)**, **暂无活动 (No activity)**, and **签到查询失败 (Query failed)**; unqueried status appears as **待检查 (Awaiting check)**. Results are saved locally per account, so reopening settings or restarting the plugin does not reset the interval. Switching tabs or refreshing state in the background does not repeat the check. You can choose **检查当前账号 (Check current account)** at any time to check manually. Authentication failures from actual model requests also update the corresponding account's status directly. Check-in queries read the official activity page in a disposable headless Chrome / Edge session, without claiming rewards or sending model conversations.

**Installed deployments do not support automatic fallback across accounts.** All account API requests use one official desktop signer and verify the same user. After changing the local selection, sign in to that user in the official desktop client before requesting work; otherwise, the request returns an account mismatch. Automatic switching is disabled, and previously enabled settings use the manually selected account. Identity verification remains required.

Account checks and credit refreshes query only the account currently selected in the plugin, without iterating over other saved accounts. Keep the official desktop client signed in to the same user. Other accounts keep their cached results; switch accounts before querying them. Check-in and its status queries use isolated browser sessions. Model tests bind the starting account and session version; a selection change or renewed session stops the test batch before remaining models are sent.

The standalone development demo may use isolated simulated transports to exercise pool controls and scheduling. Only transports that explicitly support per-account signing retain checks and credit refreshes for all accounts. Its screenshots do not represent the capabilities of one official desktop client.

### Account backups and migration

Account rows show credits and check-in results; click a balance to expand its allowance details. Use **导出全部 (Export all)** in the bottom toolbar to back up accounts, or import a JSON backup created by this plugin. If the complete backup exceeds the size limit, the page offers an account selector and **导出所选账号 (Export selected account)** so accounts can be saved separately. Imports restore each session in a separate temporary official browser page, verify its identity through read-only requests, merge matching users, and report each result. Each file supports up to **2 MiB / 50 accounts**. Backups transfer accounts only, without model settings or quota data. If accounts already exist, imports preserve the current selection.

**Backups contain unencrypted login credentials, including cookies. Do not share or upload them.** Expired sessions require signing in again.

### Model settings and tests

Use **模型 (Models)** to search by name or key, use the **仅显示已启用 (Enabled only)** switch to show all or only enabled models, and review the credit multipliers returned by the catalog.

| Setting | What it does |
| --- | --- |
| Enabled models | Choose which models appear in the Harness model picker. |
| Image input | Enable only when the model itself supports images; save to send Harness image attachments. |
| Thinking | Request thinking on or off, subject to the model's support. |
| Default reasoning level | Choose from the levels provided by the live catalog. |
| Context length | Adjust the context budget used by the plugin. |

Changes remain drafts until you choose **保存模型配置 (Save model settings)**. Context budgets and default output lengths are plugin settings, rather than guarantees of the upstream model's actual limits.

**Doubao 2.1 Pro requires a subscription.** It stays disabled on the first catalog sync; enable it after confirming the active Doubao account has a valid subscription. Existing selections are preserved. Catalog visibility and a credit balance do not establish subscription eligibility; Doubao validates access.

After saving, use **测试模型 (Test model)** to check one model, or **测试启用模型 (Test enabled models)** to test enabled models in sequence and view each result and duration. Both test actions start immediately without a confirmation dialog. **Model tests send real requests and may consume Work allowance.** Account checks and credit refreshes use read-only endpoints without sending model conversations.

**Tool isolation:** Doubao receives verified Harness general tools and this adapter's native image capability by default. Other plugin tool names, including WorkBuddy video, CodeBuddy agents, and unknown new tools, stay unavailable. To opt in to an additional tool, list its full name in the Harness plugin configuration `allowedPluginTools`; Harness must also declare that tool in the current request. Prefixes and wildcards do not grant access. The `run_code` tool bus stays disabled by default; enabling it can expose additional Host tools through the bus. `workbuddy_draw_image` and the adapter's private image tool name remain reserved for the native image route.

Harness tool declarations do not include plugin provenance. This policy limits visibility and calls by name; it cannot authenticate the plugin registering a matching name and is not a sandbox for shell commands, subagents, or workflows. It applies only to this adapter's Doubao requests and leaves other plugins' global registrations intact.

### Images, projects, and stream recovery

Version `0.5.0` adds these capabilities:

- **Image input:** Enable **图片输入 (Image input)** for ordinary models only when the model itself supports it. The Doubao catalog does not provide complete modality metadata, so this stays off by default. Each request accepts up to 10 images, each at most 20 MiB. When history exceeds that limit, Harness offloads the oldest images and retries; offloaded images retain text placeholders only. Upload an image again to have the model inspect it again.
- **Projects:** Optional Harness plugin settings `projectId` (1–32 digits) and `projectName` (optional display name) bind newly created Doubao cloud conversations to a project. Leave `projectId` empty to disable this. Continuations do not move existing conversations.
- **Settings theme:** The optional Harness plugin setting `theme` accepts `auto` (default; follows the host or system), `light`, or `dark`. An explicit theme gives the settings page, credit portal, and native form controls a fixed light or dark palette instead of inheriting dark host aliases, so forcing light on a dark host no longer leaves dark text on a dark background.
- **Images from ordinary models:** With model tools and the Seedream entry enabled, ordinary Doubao models can use an internal tool to generate images through Seedream on the same account, then continue file tasks. `workbuddy_draw_image` is excluded from their tool list. Failures, a disabled image entry, and unsupported reference-image edits never fall back to WorkBuddy. Each Harness step can issue at most one internal image request. The dedicated entry prefers a non-subscription carrier from the catalog.
- **Seedream images:** After syncing the catalog, select **豆包 生图（Seedream）**, alias `image-gen`, to receive Markdown images. Hover over an image and click the download icon in its bottom-left corner to save the original to your Downloads folder; hovering over the icon shows “下载原图” (Download original). Availability and allowance depend on the upstream account. Harness context compaction returns a text summary and does not generate images.
- **Stopping accepted turns:** After an upstream ACK, cancellation, timeout, premature EOF, or the caller closing the stream early triggers a best-effort server stop. It has an independent three-second deadline and cannot replace the original result. Completed turns and successfully handed-off tools are not stopped.
- **Rejected continuations:** An existing continuation rejected with `710020202` can be retried once in a fresh conversation using the full history, only before any text, reasoning, image, or tool event arrives. The reconstructed prompt must also fit the byte bound. Failed retries and requests that have produced output are not replayed again.
- **Repetitive reasoning:** A sustained-repetition guard stops forwarding reasoning while allowing upstream generation, text, and tool handoff to continue. Set `DOUBAO_DOCK_THINKING_GUARD=0` to disable it. Prefix-based cumulative-snapshot inference is not included; ordinary deltas are preserved.

### Credits in a conversation

The entry to the right of the message input shows the current account's credits only when a model provided by Doubao Dock is selected. It stays hidden for other providers or when the model selection is unknown. Open it to view cached balances across accounts, refresh the current account, switch manually, or open settings. Promotional credits explicitly reported as expiring within the next **seven days** are shown separately. Unavailable balances appear as `—`.

This balance belongs to your manually selected current account. Requests also require the official desktop client to be signed in to the same user; changing the local selection does not switch the desktop client.

### Manual and automatic check-in

The Accounts tab offers **一键签到 (Check in all)**. Clicking it processes all saved accounts in order, skips accounts already checked in today, and continues after an individual failure. Each account needing a check uses a disposable headless Chrome or Edge process without opening browser windows; Chrome or Edge must still be installed locally. The official Doubao activity page generates its signed request. The plugin checks account identity before and after the claim and confirms the activity state; its temporary browser profile is removed when the run ends. Expired sessions or verification requirements prompt you to sign in again without opening another window automatically.

“Today” follows Beijing time (`Asia/Shanghai`, UTC+8). When check-in finishes, the result summarizes how many accounts claimed a new reward, were already checked in, had no available activity, or failed. Failure reasons also appear in the result message and the corresponding account row.

**Automatic check-in is off by default** and can be enabled on the Accounts tab. It starts at **09:00 Beijing time each day** and never runs before that time. Enabling it or starting the plugin after 09:00 immediately checks for unclaimed daily rewards. The plugin checks once per minute while running; after sign-in, any missed daily claim is picked up by the next check at the latest. It covers all saved accounts, regardless of account pool membership, and skips accounts already checked in that day using Beijing time. Automatic claims use the same sequential, isolated headless browser sessions. Manual **Check in all** is available at any time.

Temporary failures are retried at least one hour apart, with at most three automatic attempts per account per day. Expired sessions, risk-control challenges, missing request identity, unconfirmed results, and reward delivery failures require manual review instead of automatic resubmission. Turning the switch off stops further automatic work and cancels ongoing automatic check-in; manual check-in is unaffected.

Harness and the plugin must remain running. Check-in cannot run while the host is stopped or the computer is shut down or asleep; when it resumes, the plugin checks for missing daily claims from 09:00 Beijing time that day. If a result is uncertain, check the official page before retrying manually.

As of December 2, 2026, two accounts have completed new 200-credit claims through the plugin's production check-in flow and passed the balance readback. The headless browser preserves matching User-Agent and Client Hints and uses native browser pointer events for the official page button. See the [verification record (Chinese)](docs/CHECKIN-VERIFICATION.md).

### Activity and diagnostics

**活动记录 (Activity)** groups local operation results by Beijing time and keeps up to 200 records across restarts, within a 1 MiB log budget that removes the oldest entries first. Successful operations use compact rows; failures show safe reasons, advice, and expandable details. The **仅看异常 (Exceptions only)** switch includes failed and partially completed batches. Refresh, clear, and copy failure details are available.

Records preserve account-name snapshots after an account is renamed or removed. Check-in and bulk quota refreshes retain per-account outcomes; already-claimed and unavailable rewards are not counted as new claims. Logs exclude cookies, User-Agent, device parameters, conversation content, and raw upstream exceptions.

**诊断 (Diagnostics)** summarizes plugin, account, and model status and lets you copy redacted diagnostics. When reporting an issue, include the Harness version, plugin version, reproduction steps, and diagnostic information.

## Supported scope and notes

- **Supported:** Text workflows, image input for ordinary models, Seedream image generation, streaming replies, visible reasoning, and Harness tool handoff. Enable image input on the Models page only when the model itself supports it; the current Doubao catalog does not provide complete image capability metadata, so the plugin does not enable it for every model. Harness handles tool execution and approval; the plugin passes requests and results for tools declared in the current turn.
- **Unavailable:** Doubao client CUA and cloud computers.
- **Multiple accounts:** The single official desktop signer does not support automatic switching across users. After selecting an account manually, sign in to the same user in the official desktop client.
- **Check-in:** Manual claims and opt-in automatic check-in cover all saved accounts. Automatic check-in requires the host to be running. Check the official page before retrying an unconfirmed result or responding to a verification requirement.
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

First check sign-in status, Work permissions, and allowance on the Accounts tab. Add the account again if the session expires; complete human verification manually if the official page actually presents it. Code `710022004` alone does not distinguish request frequency, device identity problems, and security verification. Check Diagnostics and the official page before repeatedly signing in again. If allowance runs out, select another account manually and sign in to the same user in the official desktop client. The current connection cannot automatically continue across users. Responses already in progress, expired sessions, risk restrictions, and network errors are not replayed through another account. If the problem persists, check Diagnostics and include redacted information in your report.

Model generations for one account, including model tests in Settings, run serially. Its HTTP APIs share a capacity-one token bucket that refills once per second. Text uses SSE; only native-task local commands retain empty ACK polls with a fresh random 1–3 second delay. New 429 or security-check refusals advance a 10-second, 30-second, then 120-second cooldown and reject existing queued requests; expiry never automatically replays them. Verification pauses are shared across clients for the account. Saving a verified login lifts the pause while retaining any cooldown. Removing an account or replacing its login invalidates old requests and queued work; late errors from the old session cannot pause the new login. Lower request volume does not prove that an existing upstream restriction has been removed.

</details>

<details>
<summary>Why can the official client work while the plugin receives 710022004?</summary>

The official client and older plugin versions that sent direct requests use different signing environments, device identities, and login sessions. The current plugin requires the official page to sign account API requests. Code `710022004` alone does not establish why the upstream service refused a request or whether human verification is required.

Strict signing is the default for chat, model tests, account checks, allowance, model discovery, projects, task handshakes, and stopping a generation. A missing client, unavailable bridge, unconfirmed identity, or account mismatch returns a local error. Background queries attach to an existing client without starting or restarting it. Before dispatch, the bridge verifies the expected account again in the actual page connection that sends the request; a changed page or mismatched account stops the operation. The plugin does not switch the desktop client's account automatically.

At the CDP request pause point, the bridge captures the actual identity-request cookies, including HttpOnly values, in memory. Changed login cookies or Authorization block business dispatch; a continued business request explicitly uses the verified credential snapshot. Its temporary marker is removed before transmission. Credentials are never written to disk, logs, or diagnostics, and the official client's cookie database is not read. Real offline Chrome/CDP tests cover the account-switch race; compatibility with the official client's signing SDK still requires separate live acceptance.

The bridge preserves the actual HTTP status, content type, and error body for consistent classification. HTTP 429 headers immediately start account cooldown, even if the body stalls. A generation with an uncertain result is not replayed automatically, and a risk refusal does not trigger another generation through a different transport. The transport API is strict by default too: `bridge: false` returns local `BRIDGE_DISABLED`, while the deprecated `bridgePolicy: 'fallback'` input still enforces strict signing. The stream parser handles missing SSE content types, comments, multiline data, and split frames. Diagnostics retain only the normalized content type and up to 16 allowed event names.

Accounts show request pauses and cooldowns separately from cached sign-in health. For a paused account, select **打开官方验证页面** to restore its session in an isolated official browser page. First confirm in the official client that the previous generation has ended, then complete any verification actually shown. Return to Settings and select **已完成核对，重新验证**. Only a fresh verification of the same user followed by a successful session save lifts the local pause. Opening or cancelling keeps the pause; rate cooldown remains, and the original request requires a manual retry. Diagnostics report only paused and cooling account counts. The desktop signing bridge still requires the same account.

Browser sign-in verifies the account in its own official page. Cookie and backup imports restore the imported session in a separate temporary browser and verify that session, rather than trusting the desktop account's identity. Image-upload authorization is prepared through the signing bridge; object-storage uploads retain their temporary credentials and native HMAC protocol.

Disable desktop device-ID reading with `DOUBAO_DOCK_DESKTOP_IDENTITY=0`. Setting `DOUBAO_DOCK_SIGNED_BRIDGE=0` blocks account APIs locally with `BRIDGE_DISABLED`; it never enables direct requests. The bridge's default debugging port is `9222`, configurable through `DOUBAO_DOCK_BRIDGE_PORT`.

On Windows, the plugin looks for Doubao Work and Doubao using running processes and uninstall records. It then checks common installation folders, including `Program Files` and `Program Files (x86)` on local fixed drives. When both the installation folder and its `app` subfolder contain the executable, the plugin prefers the one in `app`. To set the path explicitly, point `DOUBAO_DOCK_CLIENT_PATH` to the client executable, such as `D:\Program Files\DoubaoWork\app\DoubaoWork.exe`.

Doubao Work's `chrome://doubaowork-chat` page is also accepted as a signing page; identity and business requests include the browser's existing cookies, which are verified and pinned before dispatch. A running desktop client without the debugging port requires a restart; the default flow asks first, and background account or allowance checks do not prompt or quit the client. Doubao Work compatibility is covered by offline fixtures; live validation of its signing SDK remains separate.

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

The default location is `~/.config/dsh-doubao-dock/state.json`. If `APPDATA` or `XDG_CONFIG_HOME` is set, the corresponding configuration directory is used; `DOUBAO_DOCK_HOME` can specify a separate directory. The neighboring `conversation-bindings.json` stores account ownership, cloud cursors, and context hashes for continuation, without cookies or message bodies.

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

Model preference saves compare the draft version with the persisted model revision. A stale draft returns a conflict and stays editable; discard it to load the latest configuration before applying changes again. Disconnecting a settings page cancels queued and running model tests. Explicit verification pauses and unconfirmed generation stops survive restarts and ordinary account selection changes; verify the official state before signing in again to resume.
