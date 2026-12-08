# 内部页签名桥：凭据绑定与验证记录

本修改沿用 [PR #22](https://github.com/Jensen0925/dsh-doubao-dock/pull/22) 的内部页 Cookie jar 观察与桥不可用诊断方案。原作者 Chsw-CC 的提交 `335941ac5cc0bc9fd151dcd37ddfd225fa088c7f` 以保留作者信息的 cherry-pick 纳入分支，后续修复在独立提交中完成。

## 绑定规则

- 普通请求从 `Fetch.requestPaused` 的实际 Cookie 建立绑定；HTTPS 页面缺少 Cookie 时拒绝。
- `chrome://doubao-chat` / `doubao://doubao-chat` 内部页缺少 Cookie 时，通过同一 CDP 目标的 `Network.getCookies({ urls: [实际请求 URL] })` 读取快照，包括 HttpOnly Cookie。身份请求与业务请求都在网络暂停点显式固定为通过核验的完整 Cookie / Authorization 快照。
- 业务请求重新观察登录 Cookie 指纹，并检查 Authorization 与凭据来源。凭据变化返回 `BRIDGE_ACCOUNT_MISMATCH`；凭据消失、来源变化或无法绑定返回 `BRIDGE_IDENTITY_UNCONFIRMED`。store 指纹保留原贡献排除 `sid_guard` 正常刷新的做法，但实际请求仍固定身份核验时的完整快照。
- 空 jar、缺少有效登录 Cookie、异常结构、不合法头字符、过大快照、同名登录 Cookie 的 scope 歧义或 CDP 查询失败均拒绝派发。诊断的 `unbound` 表示绑定失败，绝不以此前身份接口返回的 userId 代替凭据绑定。
- 不读取客户端 Cookie 数据库，不跨 profile 或浏览器 context 寻找其他账号。无参数 `Storage.getCookies` 在部分已发布 Chromium 中可能返回默认 context 的 jar，不能作为当前内部页的可靠兜底。未来增加其他凭据来源前，必须先证明其属于实际签名页面，并保持身份与业务请求的快照固定。

两次指纹相同仍不足以保证隔离：jar 可能在第二次读取完成后切号。因此必须固定实际发出的请求 Cookie，不能只在发送前比较指纹。

## 取消和清理

异步观察返回后，以及执行派发回调前，重新检查调用者取消、守卫失败和清理状态。清理开始即同步封闭守卫，再等待页面取消、拒绝暂停请求及关闭拦截；迟到的 jar 查询不能在清理期间登记生成意图。

桥不可用诊断保留在调用者的准备期限与账号生命周期内，前台及后台均传递取消信号。取消、账号更新与超时优先于诊断错误；已取消的诊断不覆盖最近一次有效诊断缓存。探针仍只读，不会启动、退出或重启客户端。

## 验证范围

| 验证 | 覆盖 |
| --- | --- |
| `tests/bridge-credential-binding.test.ts` | JSON / stream 内部页快照固定；空、格式异常、查询失败；身份之后失去凭据；读取身份或业务快照之后切号；store 观察期间取消；请求凭据来源变化 |
| `tests/bridge-dispatch-abort.test.ts` | 普通 request Cookie 暂停后的取消窗口；连接断开后不登记意图；真实 Service 生命周期不登记意图、不暂停账号、不持久化未知结果屏障；同一客户端后续生成成功 |
| `tests/bridge-cleanup-dispatch.test.ts` | JSON / stream 页面自身超时，调用者未取消时，迟到的观察不能在异步清理期间派发或登记意图 |
| `tests/bridge-dispatch-identity.test.ts` | 保留原有账号隔离、缺失凭据、页面变化和派发核验要求 |
| `tests/bridge-diagnosis.test.ts` | 诊断原因、前后台取消、账号更新、准备超时、诊断失败与取消后的缓存保护 |
| `pnpm test:bridge` | 真实离线 Chrome/CDP，JSON / stream 各验证普通请求成功与切号阻断，全部流量本地处理，不使用真实账号 |
| `pnpm check` | TypeScript、完整单测、构建、发布元数据及包内容检查 |

VM/CDP 夹具运行真实页面程序与桥代码，覆盖内部页协议分支和精确时序；它们不包含官方客户端的定制签名 SDK。`pnpm test:bridge` 使用普通 Chrome 的 HTTPS 页面，只证明通用 CDP 凭据固定机制，不能据此宣称已验收官方内部页。

目前没有完成真实官方客户端内部页验收。仍需在官方客户端上确认：当前目标的 jar 是否能取得有效凭据、固定 Cookie 后官方签名是否仍被服务接受，以及身份核验后和实际派发前切号时不会向其他账号发送业务。若当前目标确实没有可绑定凭据，本实现会返回本地错误；不会为恢复可用性而退回仅核验 userId 或未签名直连。

## 本轮执行结果（2026-12-08）

- `VITEST_MAX_WORKERS=4 pnpm check`：基于最新 `main`（`df8c30f`，含 #21）完成验证：84 个测试文件通过，1838 项通过、3 项跳过；类型检查、构建、发布元数据与包检查全部通过。
- `pnpm test:bridge`：4 个真实离线 Chrome/CDP 场景全部通过，分别为 JSON / stream 的同账号发送与切号阻断。
- `git diff --check`：通过。原有账号隔离测试保留；派发取消回归测试在 PR #22 原源码上准确失败，修复后通过。

默认并发的完整检查曾两次触及原有 `store.test.ts` 50 账号压力测试的 5 秒期限；该文件单独运行 41 项通过，限制并发的最终完整检查通过。本轮未修改该存储测试或放宽其超时。
