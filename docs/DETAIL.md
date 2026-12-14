# Doubao Dock

**Bring Doubao Work to Harness. Keep accounts, models, and credits in one place.**

Use your own Doubao Work account to choose models, receive streamed replies and reasoning, and hand tool requests to DeepSeek Harness for execution. No separate proxy service is needed.

- **Keep accounts organized:** review status and credits together, select accounts manually, and import or export backups. Requests require the same account in the official desktop client.
- **Choose models with confidence:** sync the online catalog, enable and configure what you need, and test models individually or in a batch.
- **Take fewer detours:** check credits and switch accounts beside the message input; check in all saved accounts from settings or opt into automatic check-in.

> Screenshots use demo data from version 0.4.0; availability depends on your installed version. A valid Doubao Work account with the required permissions is needed.

## Start in three steps

1. **Sign in:** install and enable the plugin, open Settings → Doubao → Accounts, and add an account through the separate browser window.
2. **Enable models:** sync the catalog on the Models tab, select the models you want, adjust their settings, and save.
3. **Start a conversation:** choose a model under **豆包工作 · Doubao Work** in the Harness model selector.

The first-use guide checks the desktop account, syncs the model catalog, and can verify one text model. That verification sends a real request and may consume Work allowance. You can skip it and start a conversation.

Chrome or Edge must be installed **on the machine running the plugin**. Sign-in uses a separate browser profile without reading or modifying existing browser or Doubao client profiles. If Work request identity information is missing, switch that window to **Work**, send one message yourself, then return to the plugin.

## Accounts, credits, and check-in

Add, rename, switch, or remove accounts. Click a balance for allowance details. Use the bottom toolbar to import a backup or export accounts. The credits panel beside the message input shows cached balances, update times, and request status. Refresh the current account there. Missing balances appear as `—`. Wait for a cooldown to end before retrying. For paused requests, choose **打开设置处理 (Open settings)**.

Add each account to the profile menu in the Doubao desktop client. Choose **一起切换 (Switch both)** on the Accounts tab or **同步并切换 (Sync and switch)** beside the target account in the credits panel. The plugin updates its selection only after verifying the same user on both sides. Use **同步到豆包 (Sync to Doubao)** to align the desktop client with the current selection. If the menu entry is missing or ambiguous, switch manually in Doubao and retry.

The production connection hides the unsupported automatic switching control. Account checks and credit refreshes query the current account only. Other accounts keep their cached results. Check-in uses isolated browsers. The demo pool uses simulated transports and keeps its existing automatic routing rules.

**Continuing a conversation after switching accounts** prompts for confirmation if the plugin detects a different manual selection from the last account used for that Harness conversation. Check both accounts in Settings. After allowing the transfer, **retry manually in the original conversation**. Only then does the plugin send the full history, including messages and tool results, to a new cloud conversation under the target account. Approval works once for that conversation and the target account’s current login. It expires **five minutes after the confirmation request was created**. To keep the history private, decline and switch back or start a new conversation.

If a complete backup exceeds 2 MiB, the page offers an account selector and **Export selected account** so each file can be saved and imported separately.

**Check in all** processes eligible accounts in order using isolated headless browsers. A single failure does not block other accounts. Completed accounts remain in the summary without another claim. Eligibility and rewards depend on Doubao. See the [verification record (Chinese)](CHECKIN-VERIFICATION.md).

Automatic check-in and Check in all skip accounts marked **待核对 (Awaiting review)** or **需先处理 (Action required)**. For an uncertain outcome, choose **检查状态 (Check status)** for a read-only check. Only a fresh result confirming no check-in today allows a manual retry. A failed query or unknown error alone never permits a retry. **重试签到 (Retry check-in)** appears only for individual accounts marked safe to retry.

**Automatic check-in is off by default.** From **09:00 Beijing time**, enabling it or starting the plugin checks all saved accounts immediately, then once per minute while running. Manual and automatic claims share one sequential browser queue. Only recognized temporary failures are retried automatically, at least one hour apart, with at most three automatic attempts per account per day. Expired sessions, verification challenges, missing request identity, unconfirmed results, and reward failures stop automatic retries. Turning automatic check-in off leaves manual work running. Checks resume when the host restarts or the computer wakes.

## Model settings and scope

Search models, filter enabled ones, review credit multipliers, and configure thinking, reasoning level, and context budget. **Save to apply changes** locally for the manually selected account. Accounts without saved preferences inherit the default catalog. The demo’s automatic pool shares the default settings. Catalog sync preserves compatible preferences for each account. Removing an account removes its preferences. Doubao Work supplies the catalog and reasoning levels. Your account determines access, and Doubao sets the actual context and output limits.

**Model tests send real requests and may consume Work allowance.** A batch checks only text connectivity, one model at a time. Stopping lets the current request finish. Changes to the account, login, or settings revision also stop subsequent tests. The separate image-input test sends a built-in red sample. The reasoning test reports whether visible reasoning was returned. Start a Seedream test separately with **试生成图片 (Generate a test image)**. It requires a valid image link to pass and displays at most four previews. Activity logs omit image links.

Supports text, image input for ordinary models, Seedream image generation, streaming, visible reasoning, and Harness tool handoff. Harness handles tool execution and approval. Enable image input on the Models tab only when the model itself supports images; the current catalog does not provide complete modality metadata. Each request accepts up to 10 images, each at most 20 MiB. When history exceeds that limit, Harness offloads the oldest images and retries; offloaded images retain text placeholders only. Doubao client CUA and cloud computers are not currently supported.

**Version `0.5.0` adds image input, projects, image generation, and stream recovery:** Optional plugin settings `projectId` (1–32 digits) and `projectName` bind newly created cloud conversations only; existing threads are not moved. `projectId` wins; a name-only setting is looked up before the first new conversation, created when missing, and cached for ten minutes. After catalog sync, the `image-gen` alias (**豆包 生图（Seedream）**) returns Markdown images. Compaction returns a text summary without generating images. After an ACK, abort, timeout, premature EOF, or a caller closing the stream early triggers a best-effort server stop with its own three-second deadline without replacing the original result. Completed turns and successful tool handoffs are not stopped. A rejected existing continuation (`710020202`) may retry once with full history only before any text, reasoning, image, or tool event and within the full-prompt byte bound. Repetition protection suppresses reasoning only; text and tool handoff continue, and prefix-based cumulative-snapshot inference is not included.

**Version `0.5.0` seals saved sessions using Windows current-user DPAPI or, on macOS / Linux, AES-256-GCM with a same-directory `credentials.key`.** The latter is portable with the full config directory, not an OS keychain or a machine/user-bound secret. Exported backups remain plaintext and include credentials such as cookies. Missing keys or unreadable sealed credentials preserve the original state in owner-only `state.credential-recovery-*.json` files before replacement and allow the plugin to start for sign-in again; recovery backups may contain old plaintext credentials and must remain private. The Diagnostics tab provides redacted information without login credentials. Doubao controls permissions, verification, and quota; upstream changes may affect functionality. This is an unofficial third-party project with no affiliation with Doubao, ByteDance, or DeepSeek.

See the [README](../README.en.md) for installation and development, [Security](../SECURITY.md) for data handling, and [Third-party notices](../THIRD_PARTY_NOTICES.md) for reference projects and licenses.
