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

Chrome or Edge must be installed **on the machine running the plugin**. Sign-in uses a separate browser profile without reading or modifying existing browser or Doubao client profiles. If Work request identity information is missing, switch that window to **Work**, send one message yourself, then return to the plugin.

## Accounts, credits, and check-in

Add, rename, switch, or remove accounts; expand credit balances for allowance details, or import a backup and export all accounts from the bottom toolbar. The credits panel beside the message input shows cached balances and can refresh the current account, switch manually, or open settings. **Balances are query snapshots, not real-time bills.** Unavailable balances appear as `—`.

**Cross-account failover is unavailable in production**, and its switch is disabled. Account checks and credit refreshes query only the account currently selected in the plugin; other saved accounts keep their cached results. After changing the local account selection, sign in to that same account in the official client before conversations or allowance queries; a mismatch stops locally. Check-in uses isolated browsers. Only isolated transports that explicitly support per-account signing retain checks and credit refreshes for all accounts; pool screenshots use mock transports and do not establish multi-account signing support. Model-test batches bind their initial account and session version and stop remaining requests if either changes.

If a complete backup exceeds 2 MiB, the page offers an account selector and **Export selected account** so each file can be saved and imported separately.

**Check in all is triggered by your click.** It processes accounts sequentially in isolated headless Chrome / Edge processes without opening windows. Completed accounts are skipped, and one failure does not block the rest. Eligibility and rewards depend on Doubao. See the [verification record (Chinese)](CHECKIN-VERIFICATION.md).

**Automatic check-in is off by default.** It runs from **09:00 Beijing time** each day and does not claim rewards automatically before 09:00. After 09:00, enabling it on the Accounts tab or starting the plugin triggers an immediate check, followed by checks once per minute while running. After sign-in, any missed daily claim is picked up by the next check at the latest. All saved accounts are included, with completed accounts skipped using Beijing time. Manual and automatic claims share one sequential browser queue; turning automatic check-in off leaves manual work running. Temporary failures are retried at least one hour apart, with at most three automatic attempts per account per day. Expired sessions, risk-control challenges, missing request identity, unconfirmed results, and reward delivery failures require manual review. The host must be running; checks resume after the host restarts or the computer wakes. Check the official page before retrying an unconfirmed result.

## Model settings and scope

Search models, filter enabled ones, review credit multipliers, and configure thinking, reasoning level, and context budget. **Save to apply changes.** Models and reasoning levels come from Doubao Work; availability depends on account permissions. Context budgets and default output lengths are plugin settings rather than actual model limits. Model tests start real requests immediately and **may consume Work allowance**.

Supports text, image input for ordinary models, Seedream image generation, streaming, visible reasoning, and Harness tool handoff. Harness handles tool execution and approval. Enable image input on the Models tab only when the model itself supports images; the current catalog does not provide complete modality metadata. Each request accepts up to 10 images, each at most 20 MiB. When history exceeds that limit, Harness offloads the oldest images and retries; offloaded images retain text placeholders only. Doubao client CUA and cloud computers are not currently supported.

**Version `0.5.0` adds image input, projects, image generation, and stream recovery:** Optional plugin settings `projectId` (1–32 digits) and `projectName` bind newly created cloud conversations only; existing threads are not moved. `projectId` wins; a name-only setting is looked up before the first new conversation, created when missing, and cached for ten minutes. After catalog sync, the `image-gen` alias (**豆包 生图（Seedream）**) returns Markdown images. Compaction returns a text summary without generating images. After an ACK, abort, timeout, premature EOF, or a caller closing the stream early triggers a best-effort server stop with its own three-second deadline without replacing the original result. Completed turns and successful tool handoffs are not stopped. A rejected existing continuation (`710020202`) may retry once with full history only before any text, reasoning, image, or tool event and within the full-prompt byte bound. Repetition protection suppresses reasoning only; text and tool handoff continue, and prefix-based cumulative-snapshot inference is not included.

**Version `0.5.0` seals saved sessions using Windows current-user DPAPI or, on macOS / Linux, AES-256-GCM with a same-directory `credentials.key`.** The latter is portable with the full config directory, not an OS keychain or a machine/user-bound secret. Exported backups remain plaintext and include credentials such as cookies. Missing keys or unreadable sealed credentials preserve the original state in owner-only `state.credential-recovery-*.json` files before replacement and allow the plugin to start for sign-in again; recovery backups may contain old plaintext credentials and must remain private. The Diagnostics tab provides redacted information without login credentials. Doubao controls permissions, verification, and quota; upstream changes may affect functionality. This is an unofficial third-party project with no affiliation with Doubao, ByteDance, or DeepSeek.

See the [README](../README.en.md) for installation and development, [Security](../SECURITY.md) for data handling, and [Third-party notices](../THIRD_PARTY_NOTICES.md) for reference projects and licenses.
