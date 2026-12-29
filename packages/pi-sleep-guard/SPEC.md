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
| `wake-lock.ts` | 平台锁：holder 子进程监督 + 按原因幂等 | `buildHolder()` 纯决策表、`WakeLock`（`HoldReason` = `agent` \| `session` \| `manual`，`reasons()` 返回快照副本） |
| `index.ts` | 扩展入口：环境判定 + 生命周期绑定 + 手动命令 | `inMultiplexer()` / `shouldHoldSession()` 纯函数、`formatLockState()`、`bindSleepGuard()`（注册 `/sleep-guard` 命令）、默认导出 extension 工厂 |

- `buildHolder(platform, {display, watcherPid})` 是纯函数决策表（表测试覆盖）；
  holder 一律带父 pid 自杀机制（caffeinate `-w` / `kill -0` 轮询 /
  PowerShell Get-Process 轮询），pi 崩溃 ⇒ holder 自动退出 ⇒ 永无孤儿锁。
- `WakeLock` 按 `HoldReason`（`agent` / `session` / `manual`）分别记录持有原因：
  同一原因的重叠 `acquire` 复用同一 holder；只有释放最后一个原因才结束 holder。
  `reasons()` 返回当前原因集合的快照副本，调用方修改返回值不影响锁。
  `release` 在没有 child 时是安全的 no-op（只移除原因）。
  spawn 失败/无后端 → 一次性警告 + 如实 no-op（能力缺失不静默），
  原因保留且后续 `acquire` 仍会重试（包括同一原因），绝不阻塞 agent 本身。
- `index.ts` 在扩展加载（工厂调用）时读取一次环境（display 与 session hold），
  `/reload` 重建实例时刷新；`session_start` / `agent_start` 在 `hasUI` 时先捕获
  UI，再进入锁获取，使一次性失败警告走用户通道。`bindSleepGuard` 同时通过
  `registerCommand` 注册 `/sleep-guard` 手动命令。
- Linux holder 的 systemd-inhibit `--why` 为 `pi-sleep-guard`（手动空闲持锁时
  "agent running" 的措辞不再准确）。

## 承诺分级

| 级别 | 覆盖 | 机制 |
| --- | --- | --- |
| 保证（默认） | 主 agent 全程（含工具执行间隙、排队续跑） | 本进程 `agent_start…agent_settled` |
| 保证（默认） | 以 `pi --mode rpc` 运行的子代理（含 pi-subagent 全形态） | 各子进程自持 |
| 可选（默认关） | 复用器内交互 TUI 会话全程（含空闲等待） | `PI_SLEEP_GUARD_MUX_HOLD=1` + `session_start…session_shutdown` |
| 可选（手动 opt-in） | 任意交互 TUI 会话按需钉住（含空闲等待） | `/sleep-guard on`（手动 > env，见手动命令节） |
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
- `session_shutdown`：显式依次 `lock.release("session")`、`lock.release("agent")`、
  `lock.release("manual")`；不提供 `releaseAll` API。重新 `session_start`
  （reload/new/resume）会再次获取 env 基线（若适用）。
- holder 子进程仍监视 pi 的 pid，pi 死亡即退出。

**边界**：忘记/遗弃的复用器会话会持续阻止休眠直到 pi 退出或被杀；用户主动
睡眠仍优先；不维持 SSH/网络；Linux holder 用 `sleep:idle`，与既有行为一样
可能同时挡住屏幕熄灭。

## 手动命令：`/sleep-guard [on|off|status]`（仅 TUI）

`bindSleepGuard` 内通过 `pi.registerCommand("sleep-guard", …)` 注册，描述为
`Manually keep this TUI session awake (on/off/status)`。处理顺序与语义：

1. **先捕获 UI**：handler 起始若 `ctx.hasUI` 先 `setUi?.(ctx.ui)`（先于门控与
   acquire），使首次手动 spawn 失败的一次性警告走用户通道。
2. **TUI 门控先于参数解析**：`ctx.mode !== "tui"` 时直接
   `ctx.ui.notify("pi-sleep-guard: /sleep-guard is available in interactive TUI sessions only", "warning")`
   并返回，不修改锁、无 stderr 兜底（print/JSON 里 notify 是空操作存根）。
3. **参数解析**：`args` 做 trim + 小写 + 按空白切分；0 个 token 或单个
   `status` 为状态查询；单个 `on` / `off` 执行动作；其余任何输入
   （含 `toggle`、未知词、多个 token）回执
   `pi-sleep-guard: usage: /sleep-guard [on|off|status]`（warning）。
4. **优先级（已拍板：手动 > env；agent 独立）**：
   - `on`：先 `lock.acquire("manual")` 再 `lock.release("session")`——手动替换
     env 会话持锁，先获取避免 holder 被杀/重启抖动；不触碰 `agent`。
   - `off`：先 `lock.release("manual")` 再 `lock.release("session")`——手动命令
     同样覆盖 env 会话持锁；不触碰 `agent`（其后 `agent_settled` 自然释放）。
   - `status` / 无参数：不修改锁。
5. **诚实回执**：`formatLockState(lock)`（参数为 `Pick<SleepGuardLock, "active" | "reasons">`）
   在无原因时返回 `idle`，否则按固定顺序 `manual · session · agent` 列出原因并附
   `(blocker active|inactive)`（原因可因 spawn 失败保留而 blocker 不存在）。
   执行后以 `info` 回执：`on` 且 blocker 实际 active 时 →
   `pi-sleep-guard: manual ON — …`，blocker inactive（如无后端/spawn 失败）时 →
   `pi-sleep-guard: manual requested — …`（不谎称已生效）；
   `off` → `pi-sleep-guard: manual OFF — …`，`status` → `pi-sleep-guard: …`。

手动持锁是会话级的：不写设置、不写环境、无持久化。reload/new/resume/fork 以
新鲜实例重建，`manual` 随之重置；env 配置不变时 `session_start` 仍会按原门控
重新获取 `session` 基线，手动命令不改变 env 解析逻辑。忘记 `off` 的手动持锁会
持续钉住机器直至 `off` 或退出；holder 子进程仍监视 pi pid，随 pi 死亡退出。

## 测试

- `buildHolder` 决策表全平台分支（win32 断言解码后的 EncodedCommand 内容）。
- `WakeLock`：默认原因幂等/空释放/no-backend 警告一次性；`agent`+`session`+`manual`
  重叠与全部释放顺序、重复原因折叠、只释放一个原因不丢 holder、依次释放全部
  原因才杀 holder；`reasons()` 快照副本不可反向修改锁；从未 `on` 时释放 `manual`
  为 no-op；同步 spawn 抛错后同原因/他原因重试（`manual` 原因在失败后保留且
  `active === false`）、异步 child `error` 后重试、旧 child 迟到 `error` 不影响
  新 holder、无 child 释放安全；Linux `--why` 为 `pi-sleep-guard`。
- `index.test.ts`：`inMultiplexer` / `shouldHoldSession` 环境变量表测试；
  `bindSleepGuard` 用假 pi（捕获 `registerCommand`）+ 记录锁（实现 `active`/
  `reasons()` 追踪）验证禁用、非 TUI 模式门控、TUI 获取 session、agent 生命周期
  不释放 session、`session_shutdown` 顺序（`session → agent → manual`）、
  reload/new/resume 重新获取 env 基线且不恢复 `manual`、UI 捕获先于 acquire
  与 `hasUI` 守卫；手动命令验证注册与描述、TUI `on` 的捕获/获取/释放顺序与
  精确回执、env 会话被 `on` 替换与被直接 `off` 释放、agent 在 `on`/`off` 下
  不受影响、`status`/无参数不修改、blocker inactive 的如实回执、固定原因
  顺序、usage（含 `toggle`/多 token 与大小写/空白处理）、非 TUI 门控先于解析
  （rpc/print）、`setUi` 可选语义；`formatLockState` 的 `idle`/固定顺序/
  blocker 状态。另有真实 `WakeLock` 无后端平台（freebsd）集成测试：
  `/sleep-guard on` 先捕获 UI 使一次性无后端警告走 UI 通道、blocker inactive
  时回执 `manual requested`、随后 `off` 回 `idle`（不 spawn）。
- 真实 holder 行为属 OS 集成面，靠人工冒烟（`pmset -g assertions` /
  `systemd-inhibit --list` / `powercfg /requests` 可观测）。
