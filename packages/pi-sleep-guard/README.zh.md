# pi-sleep-guard

[English](README.md) | [中文](README.zh.md)

**LLM 干活时机器不睡：默认所有 turn 结束即恢复；开启复用器会话常亮后，整个交互 TUI 会话期间保持不休眠；也可以在任意交互 TUI 里用 `/sleep-guard on` 随时手动钉住。**

```
你： 跑一遍全量测试，再让子 agent 深度调研这个问题
  → 主 agent 运行中，系统休眠被阻断
  → 子 agent（独立 pi 进程）各自运行时，各自持锁
  → 默认所有 turn 结束的瞬间，休眠策略恢复原样
  → 可选：tmux/screen/Zellij 里的 TUI 会话从 session_start 一直持锁到 session_shutdown
  → 或随时：/sleep-guard on 手动钉住，/sleep-guard off 释放
```

## 为什么需要它？

长任务动辄几十分钟：全量测试、大规模重构、多代理并行调研。人走开了，
系统按空闲策略睡掉，SSH 断连、任务中断、进度作废。pi-sleep-guard 默认让
"agent 还在干活"和"机器保持清醒"严格同步——不多锁一秒，不少锁一秒；如果
你在复用器里开着交互式 pi 会话、希望空闲时也等 SSH 回来 attach，可以显式
开启下面的"复用器会话常亮"。

## 工作原理

全局安装后，**每个 pi 进程都自带一份守卫**——你的主会话、每个
`pi --mode rpc` 子代理进程都是。默认情况下，各进程只在本进程 agent 运行
期间持有平台原生的休眠抑制器（可选复用器会话常亮见下）：

| 平台 | 抑制器 |
| --- | --- |
| macOS | `caffeinate -i -w <pid>` |
| Linux | `systemd-inhibit --what=sleep:idle` |
| Windows | PowerShell + `SetThreadExecutionState` |

OS 对休眠抑制器是"任一持有即阻止"语义：主 agent 和子代理之间**不需要任何
协调机制**。每个抑制器进程都监视父 pid 并在父进程死亡时自动退出——pi 崩溃
也绝不会留下孤儿进程把机器永久钉在清醒状态。

## 承诺分级

- **保证 — 主 agent（默认）**：从 `agent_start` 到 `agent_settled` 全程持锁
  （含工具执行间隙、自动重试、排队续跑）。
- **保证 — pi RPC 形态的子代理**（含
  [@everyx/pi-subagent](https://github.com/everyx/pi-extensions) 的前台 /
  后台 / persistent 全形态）：默认每个子进程自己精确持锁。
- **可选 — 复用器会话常亮**：识别到复用器的交互式 TUI 会话可从
  `session_start` 持锁到 `session_shutdown`，包括空闲时段（见下节）。
- **可选 — 手动常亮（`/sleep-guard on`）**：任意交互式 TUI 会话可按需
  手动钉住，直到 `/sleep-guard off`、`/reload` 或退出（见下节）。
- **不承诺 — 其他后台实现**：以 `pi --mode rpc` 运行的免费获得覆盖；
  其余形态只有主 agent 级保护。

## 诚实的边界

- **用户主动睡眠**（合盖、电源键、菜单点睡眠）在任何平台都会无视一切
  抑制器直接生效——这是 OS 的设计意图，不是本包能违背的。
- 无平台后端的系统（如无 systemd 的 Linux）会收到一次性警告；agent
  照常工作，只是不休眠阻断。

## 配置

- `PI_SLEEP_GUARD_DISPLAY=1` — 连屏幕熄灭一起挡（默认只挡系统睡眠，
  屏幕照常熄灭，你可以正常锁屏走人）。
- `PI_SLEEP_GUARD_MUX_HOLD=1` — 可选复用器会话常亮，对交互式 TUI 会话生效
  （默认关闭）。

## 手动常亮（`/sleep-guard`，仅 TUI）

不需要任何环境设置，任意交互式 TUI 会话中可用：

```
/sleep-guard on       # 把当前会话钉住保持清醒
/sleep-guard           # 等同于 /sleep-guard status
/sleep-guard status
/sleep-guard off      # 释放手动持锁
```

每条命令执行后都会如实回执当前状态，例如
`pi-sleep-guard: manual ON — held: manual (blocker active)`、
`pi-sleep-guard: manual OFF — idle`；`status` 只回执状态本身。原因按
`manual · session · agent` 的固定顺序列出，blocker 如实报告
`active`/`inactive`（spawn 失败时原因可能保留但 blocker 并不存在，此时
`on` 如实回执 `manual requested — held: manual (blocker inactive)`，不谎称 ON）。

优先级语义：手动命令高于 env 的会话常亮，且从不触碰 agent：

| 命令 | 效果 |
| --- | --- |
| `on` | 先获取 `manual` 再释放 `session`（手动替换 env 会话持锁；先获取避免 holder 被杀再重启的抖动） |
| `off` | 先释放 `manual` 再释放 `session`（同样覆盖 env 会话持锁；运行中的 agent 仍持锁到 `agent_settled`） |
| `status` / 无参数 | 只报告，不修改任何持锁 |

其余输入（如 `toggle`、未知单词、多个单词）会收到 usage 警告。该命令
仅限 TUI：RPC/print/JSON 会话里它是空操作并给出警告，且门控在参数
解析之前。

手动持锁只属于当前会话，不写入任何设置或环境。`/reload`（以及
new/resume/fork 构建的新实例）会把它重置回 env 基线：若设置了
`PI_SLEEP_GUARD_MUX_HOLD=1` 且在识别到的复用器内，新
`session_start` 会重新获取 `session` 持锁。忘记执行
`/sleep-guard off` 的手动持锁会一直把机器钉在清醒状态，直到执行
`off` 或 pi 退出；holder 子进程仍监视 pi 的 pid，随 pi 一同退出，
崩溃也不会留下孤儿 blocker。

## 复用器会话常亮（可选）

适用场景：桌面机在 tmux/screen/Zellij 里跑着 pi 的交互 TUI，中途空闲，
你稍后从 SSH 回来 attach 同一个会话。默认守卫会在当前 turn 结束时释放锁，
机器可能在空档睡掉；设置 `PI_SLEEP_GUARD_MUX_HOLD=1` 后，整个交互会话期间
都持有抑制器。

必须同时满足：

- `PI_SLEEP_GUARD_MUX_HOLD` 精确等于 `1`。扩展加载时读取一次；`/reload` 会
  重新创建实例并重新读取。
- 识别到以下任一复用器标记变量在 trim 后非空：`TMUX`、`STY`、
  `ZELLIJ_SESSION_NAME`、`ZELLIJ`（在 Zellij 会话内 `ZELLIJ=0` 也算）。
  不在复用器里时该变量被静默忽略。
- 当前 pi 会话是交互式 TUI（`mode === "tui"`）。RPC / print / JSON 模式
  （包括 `pi --mode rpc` 子代理进程）仍保持默认的仅 agent 持锁。

生命周期：`session_start` 获取 `session` 原因，`session_shutdown` 释放；
`agent_settled` 只释放 `agent` 原因，所以空闲期间 `session` 原因继续让
holder 存活；`session_shutdown` 依次显式释放 `session`、`agent`、`manual`。
不设置该变量时行为与以前完全一致。

诚实的边界：

- 忘记或遗弃的复用器会话会把机器钉在清醒状态，直到 pi 退出或被 kill。
  holder 子进程仍监视 pi 的 pid，pi 死亡会自行退出。
- 忘记关掉的 `/sleep-guard on` 同理：持续钉住，直到 `/sleep-guard off`、
  `/reload` 或退出。
- 用户主动睡眠（合盖、电源键、睡眠菜单）在任何平台仍优先。
- 它不维持 SSH 连接、网络或远程服务存活，只阻止本地系统睡眠。
- Linux 上 holder 使用 `systemd-inhibit --what=sleep:idle`；与既有 holder
  一样，`sleep:idle` 也可能挡住屏幕熄灭。
