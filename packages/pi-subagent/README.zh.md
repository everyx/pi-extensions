# pi-subagent

[English](README.md) | [中文](README.zh.md)

**Pi 的协作式子代理——三原语、有名有姓、互通消息，调度权在你。**

```
你： 调研一下这个项目的数据库 schema
  → pi 调用 agent_spawn，spawn 一个常驻的 `pi --mode rpc` 子进程
  → 子 agent 在独立上下文窗口里独立工作
  → 结果返回；你继续聊天
```

## 为什么需要它？

Pi 没有内置 sub-agent。于是重活、并行的活、吃上下文的活，全都挤进你那一个窗口。pi-subagent 把活交给子 pi：噪音留在那边，只有答案回来。

## 特性

- **安静上下文** — 日志、搜索结果、测试输出留在子窗口里。你拿到最终结果，不是一片杂乱。
- **真正并行** — 一次起多个 agent，各自完成时投递自己的通知。无取结果工具；不设上限就没有配额队列。需要等父进程下一步才送达的报告，先以一行 `Agent … (queued)` 挂在编辑器上方，直到卡片落地——那个 `(queued)` 说的是 pi 的消息队列，与下面的配额队列是两回事。
- **全程可控** — `agent_send` 给运行中的 agent 发消息重定向（也能唤醒空闲的），`agent_stop` 终止。子 agent 发往父会话的消息是尽力投递（无确认）。
- **排队可见** — 设了上限时，排队中的代理在 widget 里显示为 `⧗ @max — label (anthropic/claude-sonnet-4 · high · queued)`，下面一行 `queued (N ahead)`：队列满了是看得见的，不会看起来像卡住；标题里也计入（`1 running · 3 queued`）。
- **模型一眼可见** — 每行 Agents widget 都在标题行显示该 agent 解析后的模型与思考深度，例如 `⠋ @max — 检查 CI 配置 (anthropic/claude-sonnet-4 · high · 42.0s)`；驻留 idle 显示 `(anthropic/claude-sonnet-4 · high)`，缺失的值不留多余分隔符。
- **按需常驻** — `agent_spawn(persistent: true)` 后，子 agent 完成后进程驻留 idle（零 token）；之后随时 `agent_send` 唤醒、在同一上下文继续追问，或 `agent_stop` 结束。
- **Pi 原生** — 渲染、会话、attach 全复用 pi 自己的机制；卡片看起来像内置工具——因为它们就是。
- **默认或覆盖** — 用 `PI_SUBAGENT_MODEL` / `PI_SUBAGENT_THINKING` 设子 agent 默认值；没设则继承你的模型与推理强度，显式 `model` / `thinking` 参数可逐个覆盖。便宜模型做侦察，强模型做实现。
- **无隐藏限制** — 默认无 token 上限、无超时、无子代理数量上限（可用 `PI_SUBAGENT_MAX_AGENTS` 限制同时活着的子代理数，超出的排队等待）。需要时用可选 `timeoutMs` 加一道护栏。
- **可复盘** — 每个会话持久化、永不删除；任何结果都能 `pi --session <path>` 回看。
- **可嵌套、有上限** — 子 agent 是完整 pi 实例，但默认不再往下派；要开更深用 `PI_SUBAGENT_MAX_DEPTH`。默认就一层：根派活，子执行；更深的树是刻意的选择。
- **Token 经济** — 系统侧保持克制：
  - **系统提示** — 三个工具 + 简短指南，注入约 2–3KB 系统提示（token 数随 tokenizer 略有出入）。
  - **通知** — LLM 只看到最小结构化数据；装饰（label、用量）留在渲染层，永不进入 LLM 上下文。
  - **结果** — 自动截尾（2000 行 / 50KB）；展开任何卡片仍见全量。

## 与同类插件的对比

pi-subagent 与 [`@tintinweb/pi-subagents`](https://github.com/tintinweb/pi-subagents)、[`pi-subagents`](https://github.com/nicobailon/pi-subagents) 都能为 pi 提供隔离并行的子 agent。它们落在 *原语 → 框架* 的光谱上，pi-subagent 刻意站在最极简的**原语**这一端：三个原语、无预定义角色、无框架——组合由你。具体能力见[特性](#特性)；取舍落在哪里，见下表与两个最流行的同类插件对照。

| | **pi-subagent** | **@tintinweb/pi-subagents** | **pi-subagents (nicobailon)** |
|---|---|---|---|
| 设计姿态 | 最小原语 | 全功能框架 | 全功能框架 |
| 工具面 | `agent_spawn` / `agent_stop` / `agent_send`（3 个） | Claude Code 风格 `Agent` / `get_subagent_result` / `steer_subagent` | `subagent` + 管理/状态/控制工具族 |
| 预定义角色 | 无——由 prompt 定义 | 自定义类型 `.pi/agents/*.md`（frontmatter） | 8 个内置（scout / reviewer / worker / oracle…） |
| 并行 | 默认不限（一 agent 一进程；可选 `PI_SUBAGENT_MAX_AGENTS` 限制同时活着的子代理数） | 队列，默认并发 4 | 有 spawn / turn / usage budget |
| 默认限制 | 无（可选 `timeoutMs`） | graceful turn limits | turn / usage budget |
| 可观测性 | pi 原生卡片 + widget + `pi --session` | FleetView + conversation viewer | FleetView inspector + fleet |
| 嵌套 | opt‑in，有深度上限（默认 1） | opt‑in、有深度上限 | recursion guard |
| 附加能力 | token 经济、零运行时依赖、子代理跨 `/reload` 存活 | memory、worktree 隔离、定时任务、跨扩展 RPC、事件总线 | missions/定时、watchdog、worktree、intercom、chain 编排 |
| 适合 | 自己掌控组合 | 开箱即用的完整子 agent 系统 | 内置角色 + 工作流编排 |

## 安装

```bash
pi install npm:@everyx/pi-subagent
```

开发期软链接：

```bash
ln -sf /path/to/pi-extensions/packages/pi-subagent ~/.pi/agent/extensions/subagent
```

重启 pi 后直接说"让子 agent 去…"。

## 快速上手

### 发起一个任务

```
让一个子 agent 分析 src/ 下的认证逻辑
```

Pi 调用 `agent_spawn` 立刻拿回 agent id，子 agent 隔离运行；结果完成时以通知送达。

### 并行跑多个

```
同时起三个子 agent 分别看 auth 模块、数据库层和 API 路由
```

Pi 在同一块里发三次 `agent_spawn`——三次都立刻返回，每个 agent 的最终输出各自以通知送达（无需轮询、无需额外的取结果工具）。

### 发消息或停止

```
那个数据层子 agent——方案行不通，改用组合式重写
```

Pi 调用 `agent_send` 向运行中的 agent 注入重定向消息（当前 turn 结束后送达）。要停掉失控的 agent：“干掉那个子 agent” → `agent_stop`。两者对运行中的 agent 都适用；`persistent: true` 的话，完成后依然可寻址——`agent_send` 唤醒空闲的 agent 继续追问，`agent_stop` 结束。

## 配置

### 环境变量

| 变量 | 默认值 | 含义 |
|---|---|---|
| `PI_SUBAGENT_SESSION_DIR` | `<agentDir>/subagent-sessions/` | 子 agent 会话存放目录；设置可迁移位置。`<agentDir>` 为 pi 的 agent 目录（默认 `~/.pi/agent`，遵循 pi 的 `PI_CODING_AGENT_DIR`）。 |
| `PI_SUBAGENT_MODEL` | 未设（继承父会话） | 子 agent 默认模型，写法同 `model` 参数（`provider/id` 或模糊名称）；进程启动时读一次。未设 / 全空白则继承父会话的模型。值不可用会让 spawn 失败，不静默降级。 |
| `PI_SUBAGENT_THINKING` | 未设（继承父会话） | 子 agent 默认推理强度（`off`…`max`，去首尾空白、不分大小写）；进程启动时读一次。未设 / 全空白则继承父会话当前级别。非法值会让 spawn 失败。 |
| `PI_SUBAGENT_MAX_DEPTH` | `1` | 委派最多能到几层。`1` = 根派活、子执行；设 `2` 或更大才允许子 agent 再派。到了上限的会话根本没有 `agent_spawn` 工具。 |
| `PI_SUBAGENT_USAGE` | 开启 | 记账总开关，进程启动时读一次。设 `off`（不分大小写）则整条链路关闭：子代理的花费不再记进本会话，footer 只剩父会话自己的账。 |
| `PI_SUBAGENT_MAX_AGENTS` | 未设（不限） | 本会话里同时**活着**（running）的子代理数量上限，进程启动时读一次。正整数生效：超出的 `agent_spawn` 与 `agent_send` 唤醒都在队列里排队，不立即启动；未设 / `0` / 非法值 = 不限。排队中的代理在 widget 里显示为 `queued (N ahead)`，并且仍然可寻址：对**排队的 spawn** 调 `agent_stop` 就是取消它（从未启动，直接掸掉）；对**排队的唤醒**只丢那条等着的消息，代理保持 idle。排到队首时会自己开始。计数只在本会话进程内，不跨机器、不跨实例；排队的 spawn 不占任何子进程。 |

`PI_SUBAGENT_MODEL` 与 `PI_SUBAGENT_THINKING` 按维度独立判定，优先级：显式 `agent_spawn` 参数 > 环境默认值 > 父会话当前值。显式参数只跳过对应维度的环境变量——这一维配错不会影响你覆盖的那维，但仍会让没覆盖的那维失败。默认值对所有深度生效（子进程继承环境），对 `resume` 也生效；父进程某次 spawn 的显式参数只影响那一个孩子。

父进程还会给每个子进程注入 `PI_SUBAGENT_AGENT_ID` 和 `PI_SUBAGENT_DEPTH` —— 子进程靠它们知道自己的 id 和所处位置。这两个不是设置项；自己设只会让会话对自己的位置产生错误认知。

目录遵循 pi 的 agent-dir 约定，刻意放在 pi 标准会话树之外，让 `pi -r`（resume）保持干净。会话文件永不删除。

### 工具参考

#### `agent_spawn` — spawn 一个隔离的 sub-agent

| 参数 | 类型 | 默认值 | 含义 |
|---|---|---|---|
| `prompt` | string | **必填** | 子 agent 的自包含任务描述。 |
| `label` | string | 必填 | 短标识，显示在工具卡、通知卡、widget 行和会话名上。 |
| `model` | string | 环境默认值，否则继承 | 覆盖子 agent 的模型。省略则用 `PI_SUBAGENT_MODEL`（若设），否则用当前模型。指定但注册表中找不到 → **报错，不静默降级**。 |
| `thinking` | `"off"`…`"max"` | 环境默认值，否则继承 | 覆盖推理强度。省略则用 `PI_SUBAGENT_THINKING`（若设），否则用当前会话的级别。 |
| `tools` | string[] | 全部 | 子 agent 可见的工具白名单——白名单之外全部不可见。 |
| `resume` | string | 无 | 要继续的会话文件（通知卡里报过的路径），在该段历史上执行本次 `prompt`，不另起新会话；**沿用该会话原来的 id**，工具结果总是报出实际句柄 `Resumed as @x`（x 就是原 id；若那个名字已被占用，x 是新名字）。 |
| `timeoutMs` | number | 无 | 可选截止时间（毫秒）。触发时扩展停止子进程、等其 settled 后优雅退出。 |
| `persistent` | boolean | `false` | 完成后进程驻留 idle（零 token）而非退出；之后 `agent_send` 可唤醒继续同一上下文，`agent_stop` 结束。 |

#### `agent_stop` — 终止一个 agent

| 参数 | 含义 |
|---|---|
| `agent_id` | **必填** — `agent_spawn` 返回的 agent id。运行中或 idle（persistent）的 agent 都适用。优雅终止（stdin EOF → 优雅退出）；不投递完成通知。 |

#### `agent_send` — 树内发消息

| 参数 | 含义 |
|---|---|
| `to` | **必填** — agent_spawn 给到的 agent id（短人名，如 `max`），或 `"@parent"` 发给 spawn 你的会话。 |
| `message` | **必填** — 消息文本；目标当前 turn 结束后送达，idle 的 persistent agent 会被唤醒。 |

消息沿树的父子边路由：直接子 agent 下投，`@parent` 上抛，跨层/兄弟消息经途经的父 LLM 上下文中转（见[嵌套 sub-agent](#嵌套-sub-agent)）。

LLM 通过 `promptSnippet` + `promptGuidelines`（系统提示注入）获得使用指南：何时委派、prompt 必须自包含、绝不轮询。

## 进阶

### 指定模型

```
用 claude-sonnet 起一个子 agent 分析数据库设计
```

不指定模型 → 若设了 `PI_SUBAGENT_MODEL` 用它，否则继承当前会话模型。`thinking` 同理：省略时若设了 `PI_SUBAGENT_THINKING` 用它，否则继承当前推理强度；传 `"off"`…`"max"` 可覆盖。

模型**指定但注册表中找不到**（或 `PI_SUBAGENT_MODEL` 不可用）→ 报错，不静默降级。`PI_SUBAGENT_THINKING` 非法同样会让 spawn 失败。

### 限制工具

```
让子 agent 调研项目结构，但只允许用 read 和 grep
```

子 agent 看不到其他任何工具——本扩展自己的控制工具除外（`agent_send`、`agent_stop`、`agent_spawn`），纯名字白名单不会把它们拿掉：没有 `agent_send`，卡住的子 agent 就无法向父代理提问。至于它究竟能不能再派活，由 `PI_SUBAGENT_MAX_DEPTH` 决定 —— 到上限时 `agent_spawn` 根本不注册，pi 会跳过名单里匹配不到的名字。

**这是护栏，不是沙箱。** 它用来收敛任务范围，不构成权限边界。两个后果值得知道：父会话用 `--tools` 做的限制**不会**传给它派出的子 agent（不受限的子 agent 拿到自己的默认工具集）；而真想突破只读名单的子 agent，本来也能通过 `bash` 碰到同一台机器。只读探索 + 便宜模型仍然是调研任务的推荐模式。

## 工作原理

每个 sub-agent 都是带持久化 session 的常驻 `pi --mode rpc` 子进程：

- **唯一路径** — `agent_spawn` 立即返回 agent id；子进程 settled 时扩展投递 `subagent-notification`（JSON 内容给 LLM、渲染卡片给用户），随后优雅退出。
- **子树未清空则不退** — 子 agent 自己回合结束时若还有活着的子孙，它保持 idle 存活（零 token），等子孙结束；否则子孙会随它一起被管道 EOF 杀掉。
- **发消息/停止** — `agent_send` 向子进程 stdin 投递消息（运行中入队，当前 turn settled 后送达）；`agent_stop` 关闭 stdin 优雅退出。两者对运行中的 agent 都适用。
- **Persistent idle** — `persistent: true` 时子进程完成后驻留 idle（零 token）；之后 `agent_send` 可唤醒继续同一上下文，`agent_stop` 结束。完成通知与 widget 行带 `idle` 标记，widget 行仍显示 `model · thinking` 身份 meta（`‖ @zoe — label (model · high)`）。
- **Attach / 复盘** — sub-agent 会话存储在 `<agent 目录>/subagent-sessions/`（见[配置](#配置)）。在主会话里找到 session 路径（agent_spawn 调用结果或完成通知卡片），执行 `pi --session <path>`——通知里也带 path，直接问 LLM 也行。
- **Graceful turn limits（默认不限，opt-in）** — 不设隐藏 deadline：子 agent 一直跑到完成或被停，除非你传 `timeoutMs`。不做 token 限制——用量既显示在通知卡上，也**记进本会话自己的总计**：footer 的 cost、`/session` 的 cost 总计与按模型拆分。也就是说 footer 覆盖的是整棵树的模型调用，不只是顶层——而且子代理**跑的过程中**就在涨（每 5s 汇总一次），所以结束时那一次跳变最多只是最后几秒，而不是整段。两类刻意不重复记账：摘要/压缩的用量（没有模型身份）与 resume 会话的历史（在它跑过的地方已经算过）；退出时仍在跑的代理有约 1.5s 上报它最后一轮，整个退出最多等约 2s。设 `PI_SUBAGENT_USAGE=off` 关掉整套记账（见[环境变量](#环境变量)），footer 回到只算父会话自己。

## 嵌套 sub-agent

子 agent 是完整 pi 实例，所以它*能*再 spawn —— 但默认不：`PI_SUBAGENT_MAX_DEPTH` 为 `1`，只有根会话能派活。到上限的子进程根本不注册 `agent_spawn`，所以这是一项缺失的能力，而不是要它先试错才知道的拒绝。

每一层都是独立进程、独立上下文；深度倍增启动时间与 token 成本。确实需要一棵树时，刻意提高上限（在启动 pi 的环境里设 `PI_SUBAGENT_MAX_DEPTH=2`）。

机制是纯点对点投递器：`agent_send` 按 id（短人名，如 `max`）投给直接子，或投给 `"@parent"`——其他目标显式报错。路由由 LLM 自行完成：每个 agent 只寻址自己被给到的 id，逐跳转发（孙联系祖 = 每层父 LLM 决定用 `@parent` 上转）。信息披露是唯一限制——父持有它 spawn 的 agent 的 id；没被告知的 id 谁也发不到。

## 成本与注意

- **总计是要花条目的。** 每个「有新花费」的 5s 周期，都会往**本会话**追加一条 `type:"usage"`（每个模型一条；跑 20 分钟的子代理约 240 条、百 KB 量级）——这也是为什么子代理还没结束，`/session` 里就能看到部分金额。`PI_SUBAGENT_USAGE=off` 完全回到旧行为：不写条目、不读、不装定时器。
- **Headless 下子 agent 随宿主退出**（`pi -p`）。主进程在响应结束时退出，子 agent 经 stdin EOF 被清理——从不留孤儿。因为结果靠通知送达，`pi -p` 等不到它：结果能落到常驻的 TUI 会话里。
- **一子 agent 一进程。** 每次 spawn 都是同一种常驻 rpc 子进程。开多了 = 进程多了——请节制。
- **结果一次性投递。** 结果只投一次；若主会话先崩，结果还在 session 文件里（`pi --session <path>`）。会话结束时仍在运行的 agent 会被写进转录，恢复后会知道它们已经不在了。
- **发消息/停止需要可寻址的子 agent。** `agent_send` 与 `agent_stop` 指向运行中的子 agent——`persistent` spawn 的话，完成后驻留的 idle 子 agent 同样可寻址。非 persistent 的子 agent 在完成通知投递后就没了，对它发消息/停止会报错。

## 清理

pi 退出时，子 agent（运行中或 idle）都收到优雅的 stdin-EOF 关闭。session 留在磁盘供 attach/复盘——不杀进程、不删文件。
