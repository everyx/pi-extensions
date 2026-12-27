# pi-sleep-guard 设计

## Why：每进程自持，零契约

需求是"LLM 执行期间阻断系统休眠，所有 turn（含 subagent）结束再恢复"；
另提供可选模式：复用器里的交互 TUI 会话在空闲等待 SSH 回来 attach 期间也保持不休眠。

两条架构路线：

1. **中心化**：主进程观测一切、持有一把锁。缺点：主进程看不见子代理
   （子代理是独立 `pi --mode rpc` 进程），必须引入跨包事件契约——
   契约即多义入口，其他实现还得主动接入。
2. **分布式（本包采用）**：sleep-guard 全局安装后存在于每个 pi 进程，
   各自在本进程 agent 运行时持有平台 inhibitor。OS 对休眠 blocker 是
   OR 语义——任一持有者即可阻止休眠，跨进程协调天然不需要。

已 e2e 坐实的前提：`pi --mode rpc` 子进程会加载全局扩展并收到本进程的
`agent_start` / `agent_settled`。

## Module 清单

| module | 职责 | 接口 |
| --- | --- | --- |
| `wake-lock.ts` | 平台锁：holder 子进程监督 + 按原因幂等 | `buildHolder()` 纯决策表、`WakeLock`（`HoldReason` = `agent` \| `session`） |
| `index.ts` | 扩展入口：环境判定 + 生命周期绑定 | `inMultiplexer()` / `shouldHoldSession()` 纯函数、`bindSleepGuard()`、默认导出 extension 工厂 |

- `buildHolder(platform, {display, watcherPid})` 是纯函数决策表（表测试覆盖）；
  holder 一律带父 pid 自杀机制（caffeinate `-w` / `kill -0` 轮询 /
  PowerShell Get-Process 轮询），pi 崩溃 ⇒ holder 自动退出 ⇒ 永无孤儿锁。
- `WakeLock` 按 `HoldReason`（`agent` / `session`）分别记录持有原因：
  同一原因的重叠 `acquire` 复用同一 holder；只有释放最后一个原因才结束 holder。
  `release` 在没有 child 时是安全的 no-op（只移除原因）。
  spawn 失败/无后端 → 一次性警告 + 如实 no-op（能力缺失不静默），
  原因保留且后续 `acquire` 仍会重试（包括同一原因），绝不阻塞 agent 本身。
- `index.ts` 在扩展加载（工厂调用）时读取一次环境（display 与 session hold），
  `/reload` 重建实例时刷新；`session_start` / `agent_start` 在 `hasUI` 时先捕获
  UI，再进入锁获取，使一次性失败警告走用户通道。

## 承诺分级

| 级别 | 覆盖 | 机制 |
| --- | --- | --- |
| 保证（默认） | 主 agent 全程（含工具执行间隙、排队续跑） | 本进程 `agent_start…agent_settled` |
| 保证（默认） | 以 `pi --mode rpc` 运行的子代理（含 pi-subagent 全形态） | 各子进程自持 |
| 可选（默认关） | 复用器内交互 TUI 会话全程（含空闲等待） | `PI_SLEEP_GUARD_MUX_HOLD=1` + `session_start…session_shutdown` |
| 不承诺 | 非 pi 进程形态的后台实现 | README 明示 |

诚实边界：用户主动睡眠（合盖/电源键/睡眠菜单）在三大平台都无视任何
inhibitor——OS 设计如此，文档如实声明。复用器会话常亮若被遗忘，会一直
钉到 pi 退出或被杀；它也不维持 SSH/网络存活。

## 配置

- `PI_SLEEP_GUARD_MUX_HOLD=1`：可选复用器会话常亮（见下节，默认关闭）。
- `PI_SLEEP_GUARD_DISPLAY=1`：连屏幕熄灭一起挡（默认只挡系统睡眠）。

## 可选：复用器会话常亮（`PI_SLEEP_GUARD_MUX_HOLD=1`）

**为什么**：默认只在 agent 活跃 turn 期间持锁。常见场景是桌面 tmux 里跑着
pi 交互 TUI，中途空闲、稍后 SSH 回来 attach；默认锁会在空闲时释放导致机器
睡掉、会话不可达。该开关把持有期扩展到整个交互 TUI 会话，默认行为不变。

**条件**（全部满足才生效）：

- `PI_SLEEP_GUARD_MUX_HOLD` 精确等于 `"1"`（与 `PI_SLEEP_GUARD_DISPLAY`
  同约定；加载时读取一次，`/reload` 刷新）。
- `inMultiplexer(env)` 为真：`TMUX`、`STY`、`ZELLIJ_SESSION_NAME`、`ZELLIJ`
  任一变量 trim 后非空。Zellij 会话内 `ZELLIJ=0` 也算；空白/纯空白/无关变量
  不算。不在复用器内时变量静默失效。
- 交互 TUI：`ctx.mode === "tui"`。RPC / print / JSON 模式（含
  `pi --mode rpc` 子代理）保持默认仅 agent 持锁。

**生命周期**（`bindSleepGuard`）：

- `session_start`：若 `ctx.hasUI` 先 `setUi(ctx.ui)`；若 `sessionHold && mode === "tui"`
  则 `lock.acquire("session")`。
- `agent_start`：若 `ctx.hasUI` 先 `setUi(ctx.ui)`；然后 `lock.acquire("agent")`。
- `agent_settled`：只 `lock.release("agent")`，不释放 `session`。
- `session_shutdown`：显式依次 `lock.release("session")`、`lock.release("agent")`；
  不提供 `releaseAll` API。重新 `session_start`（reload/new/resume）会再次获取。
- holder 子进程仍监视 pi 的 pid，pi 死亡即退出。

**边界**：忘记/遗弃的复用器会话会持续阻止休眠直到 pi 退出或被杀；用户主动
睡眠仍优先；不维持 SSH/网络；Linux holder 用 `sleep:idle`，与既有行为一样
可能同时挡住屏幕熄灭。

## 测试

- `buildHolder` 决策表全平台分支（win32 断言解码后的 EncodedCommand 内容）。
- `WakeLock`：默认原因幂等/空释放/no-backend 警告一次性；`agent`+`session`
  重叠与逆序、重复原因折叠、只释放一个原因不丢 holder、依次释放两个原因才杀
  holder；同步 spawn 抛错后同原因/他原因重试、异步 child `error` 后重试、
  旧 child 迟到 `error` 不影响新 holder、无 child 释放安全。
- `index.test.ts`：`inMultiplexer` / `shouldHoldSession` 环境变量表测试；
  `bindSleepGuard` 用假 pi + 记录锁验证禁用、非 TUI 模式门控、TUI 获取
  session、agent 生命周期不释放 session、`session_shutdown` 顺序、reload/new/
  resume 重新获取、UI 捕获先于 acquire 与 `hasUI` 守卫。
- 真实 holder 行为属 OS 集成面，靠人工冒烟（`pmset -g assertions` /
  `systemd-inhibit --list` / `powercfg /requests` 可观测）。
