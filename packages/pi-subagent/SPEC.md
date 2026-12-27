# pi-subagent 规格说明

> 通用设计原则（Pi Native / LLM+Token Friendly / 提供能力 / 极简克制）与统一视觉语法见项目级 [`SPEC.md`](../../SPEC.md)；本文件只记录 sub-agent 专属设计。

## 问题陈述

Pi 不支持内置子 agent。当任务会产生大量中间输出（搜索结果、日志、测试输出）污染主会话上下文，或需要并行运行独立任务而不阻塞主对话时，需要一种委托机制：

- **上下文隔离**：子任务的中间过程不应进入主上下文。
- **并行**：多个独立任务可同时进行，主 agent 不被阻塞。
- **可干预**：运行中的子任务可被消息重定向（agent_send）或终止（agent_stop）。
- **可观测**：运行状态在 TUI 中可见，完成后可复盘完整会话。

> **并行**由 pi 原生支持：LLM 一次响应中发出多个 tool call 时，pi 并发执行所有调用。subagent 不内置自己的并行机制。

## 解决方案

一个 pi 扩展，注册三个动词后缀原语工具（对齐 pi 生态动词风格：`read`/`write`/`edit`/`web_search`；无 action 枚举、家族扩展自然）：

- **`agent_spawn`** — 创建隔离的子 agent（一律立即返回 agent id，结果以通知送达；可选 `persistent` 常驻）。
- **`agent_stop`** — 销毁运行中的子 agent（常驻与否都适用）。
- **`agent_send`** — 实体间点对点消息投递（直接子 / `@parent`；路由由 LLM 自行完成）。

每个子 agent 是一个常驻 `pi --mode rpc` 子进程，拥有独立上下文与持久化会话。

## 用户故事

1. 委托子 agent 研究问题，不污染主会话上下文窗口，输出纯文本直接可用。
2. 并行探索多个独立问题——多个子 agent 同时运行，widget 显示状态，完成通知逐个到达。
3. agent 跑偏时发消息重定向，或直接 agent_stop 终止。
4. 为每个子 agent 独立覆盖模型和工具白名单（如廉价模型做侦察，强模型做实现）。
5. 子 agent 完成后从主会话（工具卡/通知卡）找到 session 路径，`pi --session <path>` 复盘完整过程。
6. 嵌套：子 agent 是完整 pi 实例，天然可再 spawn 孙 agent，无深度控制。
7. 父级退出时子进程经 stdin EOF 自动优雅退出（无孤儿进程）；显示行由显示面按 parent 链级联摘除（无孤儿行）——会话文件永不删除。
8. 协作：子 agent 中途遇到阻塞（缺信息/需决策），发消息给父会话请求帮助；父回复后子 agent 继续，上下文不丢。
9. 常驻：`persistent` 子 agent 完成后进程驻留 idle（零 token），之后随时被 `agent_send` 唤醒继续追问，无需重新 spawn。

## UI 设计

### agent_spawn 工具卡片

```
✓ agent_spawn "检查 CI 配置" (sonnet · high · Took 27.5s · done 2/3 · 1 running)
⠙ agent_spawn "检查 CI 配置" (claude-sonnet · high · Elapsed 12.3s)
Thinking...
bash: pnpm check
<空行>
... (12 earlier lines, ctrl+o to expand)
<子 agent 输出尾部 5 行>
<空行>
session: /path/...jsonl
```

- header：`⠋/✓/✗` + `agent_spawn` + `"label"` + muted meta——时间从 state 共享；卡片只表达「spawn 是否建成」，agent 的运行状态由 widget 行承担
- body：混合活动流——prompt 在流头，随后按事件顺序渲染子 agent 会话（Thinking... / 工具调用 / 流式文本）；随输出增长 prompt 与早期活动滚出折叠区
- footer：仅 `session: <path>`
- 推理强度：`thinking` 参数（"off"…"max"），省略时用 `PI_SUBAGENT_THINKING`，未设则继承主会话当前值

**spawn 结果卡**（原地切换）：

```
⠋ agent_spawn "检查 CI 配置" starting…
✓ agent_spawn "检查 CI 配置" started
✗ agent_spawn "检查 CI 配置" start failed
  Model not found
⠋ agent_spawn "检查 CI 配置" resuming…
✓ agent_spawn "检查 CI 配置" resumed
```

- 状态词由 `views.ts` 的 `spawnVerb` 单点产出，`resume` 参数在场即用 `resuming…`/`resumed`——续接的是已有会话，不是新开一个。词来源是**入参**（`ctx.args.resume`），不从 details 里透传，少一处会被人忘掉的接线

- 状态一眼可辨（icon 前置）；失败原因按统一折叠规则处理（默认尾部预览 + 展开全显，对齐 bash 工具卡）
- agent id 只进 LLM 的 tool content，卡片上不出现

### agent_stop / agent_send 结果卡

```
✓ agent_stop "@zoe — research db schema" stopped

✓ agent_send "@zoe — research db schema" delivered
  重点看 orders 表的索引和慢查询

✓ agent_send "@parent" delivered
  我已经检查完，需要你确认部署窗口

✗ agent_stop "@max" stop failed
  agent not found
```

- agent_send 的 `to` = 子 agent 的短人名 id（spawn/通知给到的）或 `@parent`（父会话）
- 注入的消息以普通文本显示在卡片内，完整多行，超 10 行按 head 预览折叠（write 同款）
- 动画帧在同一行内切换，绝不追加新行
- 错误保持同一形态：状态行 error 色 + dim 原因行

### 完成通知卡片（persistent 时带 idle 标记）

```
✓ Agent "@max — 检查 CI 配置" completed (sonnet · high · Took 27.5s · 1,250 tokens · 3 tool uses · idle)
<空行>
... (3 earlier lines, ctrl+o to expand)
Found 5 files handling authentication: src/auth/*.ts …
<空行>
session: /path/...jsonl
```

- header：卡名是 `Agent`，不是工具名 `agent_spawn`——这张卡是「该 agent 完事了」的消息，写成工具名会与真实 spawn 卡逐字同形（#31）；状态由 icon（✓/✗/■）＋状态词（`completed` muted / `failed` error / `stopped` warning）承担，persistent 完成另在 meta 追加 `idle`
- 底色 `customMessageBg`（pi 给 injected message 的专用色）——工具底色留给真正的工具卡；注册了自定义渲染器 pi 就不再替你套这层（custom-message.js：渲染器 "handles its own styling"），得自己选
- 渲染数据在 `details`，不进 LLM 上下文

### 待送达报告行（aboveEditor，卡片落地即消失）

```
 Agent @abe — counter (queued): bg done
 Agent @zoe — index (failed · queued): <错误首行>
```

- 通知是 pi 的 steer：pi 在**父进程下一个循环边界**（当前这一步工具调用跑完）才把它交给模型，不是子代理结束的那一刻。中间这段时间报告已存在（widget 行随 agent 结束已经移除）但谁都没读到——UI 必须说出来，否则「行消失」与「卡片出现」看起来像同一件事发生了两次
- 形态取 pi 自己的排队消息块（`Steering:` / `Follow-up:`：aboveEditor、dim、单行截断）：一个未送达报告一行，按完成顺序堆叠。**不带** pi 那行 `↳ … to edit all queued messages`——那行暗示可以捞回编辑器改，而子代理报告不可编辑
- `(queued)` 是这份报告的状态，冒号后是它的头一行（多行只取首行非空行）；异常结局带上结局词，与卡片尾部同一套词汇，`queued` 取 pi 的队列词汇。**与配额的 `queued` 是两个东西**：这里说的是「报告还没被 pi 交给模型」，配额那边说的是「子代理还没拿到名额」——同一个词，两个状态机，别拿一个去解释另一个
- 生命周期：交给 pi 的那一刻出现；收到对应的消息事件后立即销行，让 queued 行随报告卡片出现而消失，不等父代理整轮结束。如果漏掉事件，下次 `agent_settled` 对账用转录补确认并销行，期间可能一直显示 queued。**事件和转录任一确认都能结束跟踪**，不是先隐藏 UI、再等转录最终裁决。这里的送达只指 pi 接收报告进对话，不代表模型请求成功或模型已理解报告；会话被中途杀掉不专门兜底，widget 随会话一起走
- 独立 widget key（`pi-subagent-pending`），不参与 Agents 的 `done n/total` 计数：同一件事不报两遍

### Agents 状态 widget（aboveEditor）

```
  ● Agents (done 1/3 · 2 running · 1 idle)
  ⠋ @max — 检查 CI 配置 (anthropic/claude-sonnet-4 · high · 42.0s)
  ‖ @zoe — 驻留探索代理 (anthropic/claude-sonnet-4 · high)
```

- **标题行后缀**：身份 meta 在前、live state 在后，合并为标题行上单个 muted `(...)` 组（` · ` 分隔）；身份 meta 取自每行解析后的 `agent.model`（canonical `provider/id`）与 `agent.thinking`，缺失或空白的那一段省略（不带多余分隔符），状态词按 `running` 计时 / `idle` 无状态词 / `queued` / `failed` / `stopped` / `done` 排列；整行不增加行数。
- **嵌套行的身份 meta 走树遥测**：`add` 事件增加可选的 `model`/`thinking` 字段（旧上报方不带字段仍合法；解析时只接受 trim 后非空的字符串，其余忽略），逐跳转发原样保留；遥测 `add`、`startSpawn`、完成态 `add` 与 `widgetSurface.setStatus`（按 agent 查找后携带）都要传入；`AgentWidget.addNested` 传给 widget 的 upsert（非空替换、省略保留，支持后补）。
- **窄终端/长值**：状态包装放不下时状态整段丢弃（宽度安全优先，这是无 meta 时不再与旧格式逐字节一致的唯一例外）；状态优先于身份 meta，meta 按头截断且给标题留最少 8 列，长模型可能盖住 thinking（刻意优先级）。
- **运行期 reload 升级注意**：此特性不做旧停车对象的迁移。从没有本代码的版本升级后，它只在新启动的 pi 进程里生效；已有会话跨版本 `/reload` 时，`globalThis` 上接手的仍是旧模块创建的 widget/tree 对象（旧方法不读写 `meta` 与遥测字段），直到重启 pi 才生效。一旦运行的是本代码，`/reload` 正常交接（meta 随对象保留，新上报照常携带）。
- 跟踪所有 spawn 的 agent；完成后非 persistent 移除、persistent 转 idle 驻留保持可寻址
- 非 persistent 完成/停止立即移除——完成结果由通知卡承担；**persistent 完成后保留 idle 行**（可寻址性可见，‖ 标记，不参与进度计数，可被 agent_stop 移除）
- 嵌套行（tree telemetry）用 **upsert** 而非 add：同一个 persistent 后代会上报多次（spawn 落定 = running，驻留 = idle，**每次被唤醒 = running**，醒来一轮跑完 = idle），后续几次都是状态变更不是重复——`add` 对已知 id 是 no-op，用它会让该行永远转圈；而**上报过 idle 之后仍要保留 `tracked`**，否则它的 activity 事件会被整批丢掉，行就空在那里
- 标题行 meta（外层括号 + `·` 分隔，对齐 card header）：`done n/total` 进度 + 实时分段（`n running` / `n idle`）+ 异常计数（`n failed` error 色 / `n stopped`）——行空 widget 消失，计数随下次任务批重置
- **蜂群降级**：行数超出预算时自动切换——running（活跃）与 failed（异常）行优先，其余折叠为计数行（对齐 Kimi swarm 两档思路）
- 每行下方追加最新活动摘录（与标题文本起点对齐，实时更新）：工具调用、Thinking...、重试退避（`retry 2/3 in 4s: <错误首行>`，见「重试退避的显示」）、或最新正文尾部；截断宽度感知终端宽（render 传入），尾部截断

## 实现决策

### 架构

```
index.ts           — 工具注册（agent_spawn / agent_stop / agent_send）+ 路由粘合
protocol.ts        — 纯函数 JSONL 协议层
rpc-client.ts      — 状态化薄 JSONL 客户端（spawn + 事件流 + 退出）
event-interpret.ts — 原始 RpcEvent → AgentEvent 适配层（纯函数）
agent-process.ts   — AgentProcess：一个常驻 rpc 子进程的语义封装
completion.ts      — 报告投递：送达、唤醒报告、失败清理（每条 await 之后重比 convGen）
notification.ts    — 完成通知 payload 构造（LLM JSON 截断/stash + details 卡形状单点）
pending.ts         — 待送达报告行：通知尚未落进转录时的排队显示
tree-display.ts    — 子树显示面（显示面统一规则锚点：fold/forward/widget 决策 + 计数）
registry.ts        — AgentRegistry：运行中 Agent 生命周期 + 点对点投递 + 完成策略
model.ts           — 模型/思考深度选择（spawn 默认 + model spec 匹配，纯函数）
types.ts           — 共享协议类型（RenderEvent / SubagentDetails / NotificationDetails）
render.ts          — 通知卡渲染器（消息面）；格式化直接取自 pi-ui（spinner.js/width.js 正典出口）
widget.ts          — Agents 状态 widget
name-gen.ts        — 短人名代理 id（测试）
session-identity.ts— 身份跟着会话文件（`<sessionPath>.agent.json` sidecar + 原子占位）
spawn-session.ts   — spawn 生命周期（单一非阻塞路径）+ 子树 drain 规则（表测试）
quota.ts           — 子代理数量配额：环境旋钮 + 一个 FIFO（spawn / wake 两类队列项）+ 启动预留
views.ts           — 三张工具卡 view（单一来源）
card.ts            — 通知卡包装（通过 pi-ui）
preview.ts         — dev-only storybook（随包发布但无运行时影响）
```

### RPC 协议

- 线格式：JSONL（LF 分隔，与 pi 的 jsonl.js 一致），命令带 id 关联
- 子进程 detached（独立进程组）：stop 的 SIGTERM 级联到整棵进程树，不遗留孤儿孙进程
- **Windows 启动方式**（`spawnTarget`，纯函数、带测试）：`pi` 是 npm bin shim，原生 Windows 上 Node 既执行不了 PATH 里那个无扩展名的 sh 脚本（ENOENT，该平台的 ENOENT 也覆盖「存在但不是可执行类型」），也直接 spawn 不了 `pi.cmd`（EINVAL，需 cmd.exe 包装）。因此 Windows 下用**拉起自己的那个 node** + 自己启动时用的 CLI 脚本（`process.argv[1]`，绝对化后使用——子进程 cwd 是 agent 的，不是我们的）跑子进程——就是 shim 自己干的事，既绕开 PATHEXT 解析，也不把参数交给 cmd.exe 二次解析（`shell: true` 会，且路径含空格/`&` 时危险）。非脚本启动器（打包二进制）退回 `pi`，由 libuv 自行匹配 `.exe`
- 自写薄客户端：不绑定 pi 框架私有 RpcClient
- **父→子消息投递（机制层自动选，LLM 无感知）**：统一发 `prompt` 并传 `streamingBehavior: "steer"`——一个命令覆盖全部状态，无 fallback、无状态判断、无竞态：
  - 子 idle → 正常起新 turn（唤醒）✓ 实证
  - 子 running → 自动入 steer 队列（当前 turn 结束后消费），不报错 ✓（源码确定）
  - 绝不用裸 steer 发 idle 消息：命令假装成功、消息静默挂起永不消费（实证）——违反能力缺失不静默原则

### 生命周期

```
queued → running ──→ completed（通知）
                  ├── failed（API 错误/崩溃，通知）
                  └── stopped（超限，通知；agent_stop，无通知）
       persistent：completed → idle（进程驻留，零 token）──→ stopped（agent_stop）
```

- **就绪判定**：prompt 命令 preflight 回执
- **persistent**：显式开启（`agent_spawn(persistent: true)`），默认不常驻（行为不变）——"不设隐藏限制，限制由调用者显式要求"；全场景可用（驻留范围 = 宿主会话生命周期）
- **idle 语义**：进程驻留、零 token（rpc 模式命令驱动，无 turn 不调模型）；完成通知带 `idle` 标记；widget 保留 idle 行（可寻址性可见）；可被 agent_stop 杀掉
- **stop**：stdin EOF 优雅退出，`stoppedByControl` 抑制通知
- **失败与超限都返回 isError 工具结果**，与 bash 的 `exit N` / `(cancelled)` 对齐
- **扩展 reload 不杀子代理，而是交接**：`/reload` 不重启 pi —— 它在旧 runner 上派发 `session_shutdown(reason="reload")`，作废该 runner，再以空模块缓存重新 import 模块，同进程起第二个实例。子代理是独立的 `pi` 进程，唯一的拴绳是 stdio 管道，所以它们能否活过来只取决于「还有没有人持有那个对象」。因此把 registry / liveTree / widget / pending 停在 `globalThis`（`state.ts`），旧实例只**解绑**（不再画、不再持 pi 句柄），新实例在 `session_start(reason="reload")` 接手并把它们重新指向自己——`pi` 句柄与 UI 宿主（`widget`/`pending` 的 `rebind`）是唯一会陈旧的两样东西；registry 的出向缝（notify / getWidget）本来就是只读 `shared()` 的模块闭包，不需要重接。交接窗口内到达的完成报告进 `deferred`，接手时重放——子代理恰好在 reload 期间结束是常态，不是丢报告的理由
  - **只在 reload 存活**：`quit` 以及会话切换（`new` / `resume` / `fork`）都会结束这些子代理所属的对话，照旧停掉（此前 `new`/`resume`/`fork` 是直接忽略 → 孤儿）
  - **兜底**：旧实例留下 `ORPHAN_GRACE_MS`（120s）定时器，届时仍无人接手（新版本不再包含本扩展，或模块加载失败）就停掉——那之后它们活着也没人读得到
  - **代价**：接手过来的是**旧代码**。已在跑的子代理继续按 reload 前的逻辑跑完，只有重新 import 的模块入口用新代码；跨版本升级时停在 `globalThis` 上的旧 widget/tree 对象仍是旧方法（新 spawn 也不会上报身份 meta），见「运行期 reload 升级注意」
  - **上行遥测可丢，完成报告不可丢**：交接窗口（`s.ui` 已清空、新实例未接手）里 `report()` 是 no-op。丢的只是显示帧——下一帧覆盖它，祖先行消失时 `liveTree` 的级联会一并摘掉，**自己能好**；所以**故意不缓冲**（重放一帧 `add` 时那个孙代理可能已经死了，反而造出过期行）。完成报告不同：模型没有第二个来源，所以进 `deferred` 重放
  - 遥测那条的**触发条件很窄**：只有**正在被 reload 的那个进程**本身有父进程时才走上行通道——root（`hasParent=false`）的 `add`/`activity`/`remove` 在 `report()` 之前就 return。而子代理跑 `pi --mode rpc`、没有 TUI，运行中不会被 reload；唯一的理论路径是子进程里另装了注册 `ctx.reload()` 命令的第三方扩展、父代理又恰好给它发那个命令——即使命中，丢的也只是交接窗口里的几帧显示（正常几十毫秒；`/reload` 顺带装包时窗口是秒级，上面的兜底定时器就是为这种长窗口留的）
  - 宿主崩溃时子代理仍经 stdin EOF 自动退出；所有清理都绑定在**各自进程**的事件上，多 pi 实例互不干扰

### 消息模型（点对点投递，路由归 LLM）

- **id**：短人名（`max` / `zoe` / `kai`…，随机池 + 进程内查重）；`resume` 时沿用该会话记录的 id（见「身份跟着会话走」，调用方没有指定命名的参数）——**无树结构**——对 LLM 只是"系统给的引用"（信息披露是唯一限制：父持有 spawn 的子 id、子知道 `@parent`）
- **@ 引用语法**：受控文本（卡 title、widget 行、LLM content、通知 JSON）统一 `@max`——用户匹配对话里的 `@max`；参数 `to` 接受前导 `@`（机制剥除，引导的配套承诺）；`[from max]` 结构化标注保持裸名
- **机制 = 纯投递器**：`agent_send(to)` 只投"直接子精确 id"或 `@parent`——**不认识的目标显式报错**——无自动转发、无机制层寻路
- **路由 = LLM**：跨层/兄弟协调由每层 LLM 逐跳发起（它只寻址自己知道的 id；孙→祖 = 每跳 `@parent` 转发）——机制不做任何中间决策
- **发现机制很薄**：子知道谁 = 父 spawn prompt 告知 + 消息 from 字段（文本 `[from max]` 前缀，rpc 投递只传字符串，文本级标注最省）

### 通道（零新端点，全复用现有基础设施）

```
父→子：现有 rpc（prompt / steer，见 RPC 协议投递策略）
子→父：extension_ui_request（rpc 模式 setStatus 携带 JSON，专属 key "pi-subagent-msg"；
        fire-and-forget 尽力投递，无确认——本地 rpc 通行可靠）
注入/唤醒：pi.sendMessage（deliverAs: "steer" + triggerTurn: true）
```

- **零 socket、零文件写入、零轮询**——纯内存事件流
- 注入语义（已实证）：父 streaming（工具 execute 挂起/LLM 跑）→ 消息排队不抢占；父空闲 → 立即起新 turn 唤醒
- 事件天然带身份：每个 AgentProcess 持有自己的 RpcClient 连自己的子进程——收到 extension_ui_request 的 client 即消息来源，无需 id 字段
- 身份注入：spawn 时环境变量 `PI_SUBAGENT_AGENT_ID`（本 agent 人名 id，子进程据此自认是子）；agent_send 全实例注册，仅上行 UI 上报限子进程（hasParent）

### 基石验证（2026-08-10 实证）

| 假设 | 结果 |
|---|---|
| 子进程扩展调 pi.sendMessage(deliverAs: "steer", triggerTurn: true) 注入自己会话 | ✅ 唤醒第二轮 |
| idle agent 被 triggerTurn 唤醒 | ✅ |
| 子进程扩展 extension_ui_request（setStatus）被父 rpc-client 完整收到 | ✅ 无节流/去重/长度限制（rpc-mode.js fire-and-forget） |
| rpc-client 对未知事件类型宽容处理 | ✅ 不认识即忽略 |
| **裸 steer 发 idle 会话** | ✅ 命令成功但消息静默挂起——**禁用此路径**（投递策略见 RPC 协议） |
| **prompt + streamingBehavior:"steer" 发 idle 会话** | ✅ 可靠起新 turn（定稿投递策略） |
| **prompt + streamingBehavior:"steer" 发 running 会话** | ✅ 自动入队不报错（源码确定：SB 存在则不 throw，走 steer 队列） |

### 完成通知

- `pi.sendMessage` → `deliverAs: "steer"` + `triggerTurn: true`
- **必须是 steer，不是 followUp**（2026-10-20）：followUp 只在模型不再调用工具时排空（`agent-loop.js:192`），而等结果的模型恰恰一直在调工具（sleep 轮询）——永远排不空 = 死锁。steer 在每个工具边界排空（`agent-loop.js:180`），等待方式怎么变都不会卡住。三处投递（完成通知、`@parent` 插话、父→子 `agent_send`）现在同一模式
- content：`{status, agent_id, result, session_path}`（LLM 可见）；persistent 时追加 `idle: true`
- details：渲染数据，不进 LLM 上下文；persistent 通知卡追加 idle 状态词
- spawn 失败不投递通知：isError 工具结果已经同时告知 LLM 和用户，重复的通知只会说两遍
- **唤醒轮次同样投递**（2026-08-22）：persistent 代理被 agent_send 唤醒并成功完成后，输出经 onIdle → notifyCompletion 回到派发者上下文——与首轮对称（否则 `agent_send` 只回 "delivered"，答案落在父看不见的地方）。主动 stop（stoppedByControl）保持静默；失败唤醒照旧报 failed
- **投递延迟是 pi 的语义，不是 bug**（2026-10-12 实测）：子代理完成 → widget 行当刻消失，通知卡要到父进程下一个循环边界才出现（实测父进程 `sleep 30` 在跑时差 18.2s；父进程空闲时两者同刻）。pi 0.85.1（1.0 前）行为一致，非版本回归。这段等待由「待送达报告行」显式承担
- **丢了的报告要重投，但判据是转录里的证据，不是我们的沉默**（2026-10-24，2026-12-09 改成证据式）：pi 只在「这一轮跑完且队列已空」时 settle（`_handlePostAgentRun` → `hasQueuedMessages()`），所以 settle 之后仍未确认的报告要么丢了、要么还在途。两条已证实的丢失路径：① Esc / `ctx.abort()` 走 `restoreQueuedMessagesToEditor` → `agent.clearAllQueues()`，而我们的 custom message 不在它恢复给编辑器的 session 级名单里（那名单只装用户手打，`agent-session.js:1796`）—— 直接蒸发；② run 启动失败（`_prepareRun` 抛；`pi.sendMessage` 把拒绝只报给 UI，扩展不可见）。两者我们从事件上都看不见。
  - **曾经的判据**「pending 行还活着 ⇒ 丢了」是**从沉默推结论**，而沉默既可能是丢、也可能是我们自己没听见。前者会重投（本意），后者会重投一份模型已经读过的报告——而重投是 `triggerTurn` 的 steer，会开一轮，这一轮跑完又是一个 settle ⇒ **自喂无限循环**（2026-12-09 实际发生：一份 17.7KB 报告被重投 20 次、一次一轮，直到手动关会话）。同一个 bug 的接线（`message_end` → `settle()`）在 `b0d4af9` 里被删掉过——判据依赖一个可以被重构删掉的订阅，就等于把正确性押在「别删我」上
  - **现在的重投判据**：消息事件已确认的报告立即结束跟踪；仍待确认的报告带着 `details.report_id` 在转录中查证。pi 会把 custom message 连同 details 写为 `custom_message` 条目，且 details 不进 LLM 上下文。`agent_settled` 后的对账找到 ID 就销行、不重投；查不到且满足投递时间与冷却条件才重投。事件漏掉不会再把已经落地的报告误判为丢失。ID 使用随机 tag，避免 `/reload` 重新 import 后序号归零与旧报告混淆
  - 没有转录可查时，对账不销行也不重投；正常消息事件仍可销行。我们不能仅凭事件缺席断言丢失，也不能提前保证 queued 报告最终一定送达
  - **支持边界**：依赖 pi 正常保存 custom message 及其 details，不兜底其他扩展改写或删除本报告的标识、正文、卡片数据。标识丢失不等于正文未送达，我们无法可靠区分；强行重投可能重复，强行确认可能漏报。因此不新增重试上限或临时 UI 状态来猜测修复。此类改写可能造成卡片缺失数据、跟踪提前结束，或待确认报告被重复投递，取决于改写发生在确认前还是确认后
  - 冷却仍在，但语义降级为限速：同一条目 5s 内不重复重投（一批 settle 各带一个定时器）；`queuedAt > settledAt` 的条目跳过（它的投递还在途）。普通 settle 不会与「还在队列里的原件」撞车（settle 的前提就是队列空），但 aborted 且非 TUI 的 abort 不清队列 —— 那种情况下宁可重复一次，也不赌丢失
  - 成本：读转录是 O(会话条目数)（`getEntries()` 内部还要 filter 出一份新数组），而每轮结束都 settle、待确认报告却是例外——所以**没有待确认条目时根本不读**（`PendingReports.hasPending()`）。要更省只能等 pi 提供「自某条目以来」的读接口

### Graceful turn limits

- **默认不限**——对齐 Codex/CC 的克制姿态。唯一限制是可选 `timeoutMs`（毫秒），未传 = 无限制
- token 无任何限制；`get_session_stats` 只用于通知卡统计（记账另走 `get_entries`，见下节）
- **非自然结束必须说明原因**（issue #51）：`completed` 自带答案，其余结束都是子进程被从外面切断了——它自己什么都没说。所以 `endingNote()` 给 stopped（到点）和 failed（报错/非零退出）追加一段：说清是什么让它结束，并指明 `resume` 可续；`withEnding()` 把它接在子代理已产出的部分后面（只追加，不替换）。没有这句，父代理只能猜（现场原话「被中断了」），然后从头重跑——实测重烧 30 分钟，而能续的 session 就在手边

### 用量记账（2026-12，issue #80：`pi.appendUsage`）

**为什么要记**：子代理跑在自己的 pi 会话里，它烧的 token 从不进入父会话的总计——footer 的 cost、`session stats`、`/session` 的按模型拆分读的都是父会话自己的条目。pi 1.8 的 `pi.appendUsage` 就是为这个开的：往**当前**会话追加一条 `{type:"usage"}`（id/parentId/timestamp 由 pi 补，`usage` 与 `cost` 原样保存、不重算），所有总计读取方都算它，而它不进 LLM 上下文。于是这件事就变成「读子会话的条目 → 聚合 → 按模型写进父会话」。

**记什么**（`usage-accounting.ts`，纯函数可单测）：

- assistant 消息的 `message.usage`，**以及**子会话里 `type:"usage"` 条目的 `usage`。后者是孙代理被中间层记进子会话的记录——只读前者会漏掉整棵孙树；两类都算不会重复，因为每层只上报**直接**子代理。
- 桶键 = `provider` + (`responseModel ?? model`)，与 pi 自己 `getUsageCostBreakdown` 的键逐字一致。这一条是刻意的：路由型 provider（如 `magpie`）的 `model` 与 `responseModel` 是两个字符串，键不一致会让同一个模型在 `/session` 里裂成两行。
- 每桶一次 `pi.appendUsage({kind:"subagent", provider, model, usage, note: label})`。

**水位是一条 entry id，不是条数**：`get_entries` 支持 `since: <id>`——按 id 找到后 `slice(idx+1)` 只返回之后的条目，id 找不到时返回 `success:false`（`rpc-mode.js`）。所以每个 `AgentProcess` 的账本记「最后一条已记账条目的 id」：没有 id = 首次读，读整份；之后一律带 `since` 读增量。没有它，持久代理唤醒 N 次就是 N 倍计费。

这条不只是省流量，是必需：pi 的 rpc 响应是**单行 JSON**，而 `get_entries` 的响应大小 ≈ 会话文件大小。实测 1.17 MB 的会话就超过客户端 1 MiB 单行上限、整行被丢弃 → 读超时 → **花得最多的那批永远记不上账**（本机 1769 个会话里 68 个 >1 MiB，最大 14.8 MB）。所以 `AgentProcess` 建 client 时把单行上限抬到 64 MiB——`get_entries` 是本协议里唯一合法的巨行响应，其余命令都很小；客户端默认仍是 1 MiB，不跟着放大。

游标只在**成功读回来的条目**上推进：先推游标再写，写失败或排进 `deferred` 也绝不在下一次重放（宁可丢一笔不可双计）。读失败（超时、子进程已死、id 找不到）什么都不动，下次从同一个 id 重试，既不会重记也不会回退。条目没有 `id` 字段时（异常情况）本轮不记账也不推游标——少记。响应里**出现**游标那条（`findIndex`，不限于开头）说明子进程没认 `since`、给的是整份，只记它之后的部分（真增量永远从 `idx+1` 开始、不含游标那条，所以这个判据不会误伤）。

pi 会话是 append-only（`getEntries` 不删条目，`branch()` 只移 leaf），所以游标只前进，**没有需要重同步的情形**；并且 pi 只在 `message_end` 才把 assistant 条目落盘（`agent-session.js:826-848`），所以任何一次读看到的 assistant 消息都是定稿——这是「周期性扫描也安全」的外部前提，一旦 pi 改成流式落盘，症状是静默少记（记了半成品并越过它），不会报错——早先那条「条目数变小就重新同步」既不可达，真发生还会中段双计（实测 5 条 → 短读 2 → 回 5，写出 8）。

**读的超时**：增量读 1500ms（健康的增量答案只有尾巴，几个来回就够）；**首次/基线整份读**不设额外上限，走 RPC 默认 10s——整份的大小由会话文件决定，不由我们的耐心决定。例外是 `agent_stop`/`hardStop`/`session_shutdown` 这三条「子进程可能已经不答」的路径：整份读也压到 1500ms；以及**周期扫描**（连首次的整份读也压到 2000ms，见下），因为在那里等满 10s 换来的通常还是同一个空答案。超时即放弃本次（少记）。**1500ms 对整份读是偏薄的**：mock 管道实测 4 MiB 约 107ms、20 MiB 约 1.2s、40 MiB 约 3.9s——增量读（尾巴很小）余量充足，整份读只在「游标还没建立就撞上 stop/退出」时才走到，那时会话通常还小；把 1500 用在正常整份读上会开始丢账。

**一个 pi 语义带来的已知偏差**：`fork` 会把 leaf 之前的条目复制进新会话，包括我们写进去的 `type:"usage"` 条目——新会话的 footer 会再显示一次那笔钱。这是 pi 的 fork 语义，不是本包的记账错误（本包的游标按会话文件走，新文件从头读）。

**记账点**（每条终态都要走到，靠幂等的水位重复调用无害）：

| 时机 | 为什么是这里 |
|---|---|
| 回合结束（`waitForCompletion`） | 一次性代理的主路径 |
| 持久代理每次唤醒结束（`notifyWake`） | 唤醒是一轮独立的花费；这次读与 `last_output`/`get_session_stats` 并发发出，不额外加一个串行来回 |
| `stop()` 的两个分支 / `hardStop()`（超时升级） | `agent_stop` 与超时也要记；读数必须在子进程还能回答的时候 |
| `session_shutdown`（非 reload） | 退出时仍在跑的代理，那一轮往往最贵 |
| 运行中每 5s（实时扫描，见下） | 长跑的子代理中途也要能看见花费 |

**实时记账（2026-12）**：只在终态记账，等于长跑的子代理在父会话里全程免费——footer 的 cost 一动不动，直到它结束才跳一次。用户对着一个已经跑了二十分钟的子代理，看到的是一个不动的数字。做法不是新增通道：`pi.appendUsage` 写的本来就是父会话自己的条目，footer 读的也是这些条目，所以**让记账本身变实时**就够了——每 5s 遍历「当前 running 的代理」调一次已有的 `accountUsage()`。没有跨包协议、没有推送：实时这一步**不需要** `pi-status-line` 改任何东西（它读的本来就是本会话的条目）。同一批改动里给它加的 `₊` 标记与四类条目对齐是**口径修正**，不是实时的前提。

- **重叠无害**：`accountUsage` 按代理串行化、按游标幂等且永不抛；一次扫描撞上终态记账，先到的把条目记走，后到的读到空尾巴。
- **周期 5s**：读者是人的眼睛，快于一秒没意义，慢过十秒才看得出「发呆」；20 分钟的子代理 = 240 次小读。小是结构性的：建立游标之后每次带 `since`，子进程只回尾巴，没有新花费的周期一条记录都不写。**首个周期例外**——新子代理的游标是空的，那一趟是整份读，同样受扫描自己的上限约束。
- **不 await 整个周期**：一个卡住的子进程只拖住它自己那一趟（每个 `accountUsage` 各自兜底），下一个周期照旧。定时器 `unref()`：记账不能成为进程退不掉的原因。
- **每趟读自带 2s 上限，且不传 sink**：漏掉一个周期不丢账（读失败游标不动，下一周期再问）。上限取的是 2s 而不是周期本身：`setInterval` 不管上一趟是否结束，卡死的子代理会让队列里常驻一趟扫描，排在它后面的终态记账因此被推到「一两趟扫描 + 自己的 1.5s」——2s 让这个上界小到不影响 `agent_stop` 与完成通知的体感，同时又不至于短到健康的大会话读不完。不传 sink 则 `ended`/`convGen` 两道闸门照旧生效，扫描不能像退出路径那样越闸。
- **何时不扫**：会话已结束（`ended`，代理正随会话销毁）或无 handle（reload 交接窗口）时整个周期直接返回——后继实例一个周期后自己会扫。
- **reload 不会有两个定时器**：句柄放在 `SubagentState.usageScan`，`session_shutdown` 清、`session_start` 装且「已有就沿用」。两个定时器不只是浪费——同一个游标被两条定时链并发读，等于每个代理每周期两次往返换一次写入。

**代价**（都是真的，不是可忽略项）：

- **会话文件会多出周期性条目**：每个「有新花费」的周期、每个模型写一条（一条 usage 记录数百字节；20 分钟单模型 ≈ 240 条，量级百 KB）。换来的是记录只增不改、事后可追溯。
- **`/session` 会看到「进行中」的部分金额**：写进去的都是子会话**已经落盘**的条目，不是估算，所以金额只单调增长、不会在回合结束时回退；代价是一个尚未结束的回合会先被计入总计。
- **每个周期每个 running 代理一次读**：一次 RPC 往返，而子进程侧的成本是 **O(会话长度)** 而不是 O(尾巴)——pi 先 `getEntries()`（整份 filter 拷贝）再 `findIndex` 找游标。尾巴小不等于子进程便宜；会话很大时这段 CPU 每周期都落在子进程上。总开销随并发数线性增长（N 个子代理 = N 次往返 / 5s）。

**总开关 `PI_SUBAGENT_USAGE=off`**（2026-12）：去空格、不分大小写，**只有 `off` 关**；未设置、空值、其他任何值都算开。关的是**整条链路**：定时扫描不启动、终态记账不写、连 `get_entries` 都不发（`accountUsage()` 入口早退，resume 的基线整份读也跳过）——等于回到记账之前：footer 与 `/session` 只有父会话自己的账。

- **为什么非 `off` 都算开**：写错的值不是「要求停写」，是笔误，而两种读法的失败方向相反。按「开」处理，笔误立刻看得见（子代理的花费继续出现在 footer 和 `/session` 里）；按「关」处理，它会静默地把整棵子树从总计里减掉，而「少算的钱」不会报任何错（`PI_READ_DOC_OCR_ENGINE` 反过来选，是因为那边猜错的代价是上传文档）。不给 `false`/`0`/`no` 别名：`off` 是唯一写进文档的拼法，多一个拼法就是多一个能写错的地方。
- **对整棵树生效**：子进程继承 `process.env`，所以每层都不记账。
- **读一次，然后就是常量**：域环境变量在进程启动时已经确定，没有任何东西能在运行时改变它（用户改不了，pi 也没有这个接口，会话切换与 `/reload` 都沿用同一份环境）。所以取值**首次使用时解析一次并缓存**，不每次读 `process.env`——每次读等于假装它能变，而这个值上没有「运行中翻转」这种语义可设计。子进程继承同一份环境，所以一棵树里所有层的判定都相同。
- **可观察**：关掉之后父会话里不会再出现任何 `kind:"subagent"` 的 usage 条目，`/session` 的按模型拆分只剩父会话自己的模型行——不是「以为关了其实还在记」。


**这份设计的五条不变量**（改动这块之前先对着这张表看一遍；每轮 review 的问题都是其中某一条在某个拐角处不成立）：

| # | 不变量 | 会破坏它的拐角 | 由什么保证 |
|---|---|---|---|
| I1 | 父会话总计只增不减 | 所有写入 | 游标只前进；读到多少记多少，从不写负数 |
| I2 | 同一笔花费不会被记两次 | 周期扫描 × 终态记账、投递重放、`stop()`/`hardStop()`/`waitForCompletion` 三方同时到、fork/切分支、`deferred` 重放 | 每代理一条串行链；游标**先推后写**；只记「成功读回来的条目」；读失败不动游标 |
| I3 | 不会记进别的会话 | 会话切换、reload 交接、退出途中返回的读 | `ended` + `convGen`（**读之前和读回来之后各判一次**）；显式 sink 只给「正在结束的这个会话」 |
| I4 | 失败方向一律是少记 | 读超时/失败、游标 id 找不到、条目没 id、基线读不到、退出时 1.5s 内答不上、子进程崩溃 | 每一处都选「不动游标 / 放弃本轮」，没有一处会多记 |
| I5 | 开关 `off` = 整条链路停 | 定时器装配、每次记账入口、resume 基线 | 一次解析后缓存，三处拿到的必然是同一个值；off 时基线不读，因为没有「以后」会用到它 |

**已知的少记**（I4 的展开，不是缺陷）：摘要/压缩/toolResult 无模型身份；resume 历史不重复计；退出时超时的那一轮；崩溃前的那一轮；`fork` 之后旧会话的条目在新会话里重放一次（pi 的 fork 语义，方向是多显示不是多记账）。

**退出路径有个顺序约束**（2026-12 实测补上）：`session_shutdown` 先把 `ended` 置位（压掉通知，`stop()` 的 finish chain 依赖它），再置空 `s.pi` 并推 `convGen`（不让任何旧回调路由到将死的 runner、也不许落进下一会话），三者都在记账之前；**然后**才用调用方抓在手里的 handle 记账——所以 `writeBuckets` 收一个可选的显式 sink，跳过 `ended`/`pi === null` 两道判断（能力检查与逐条 try/catch 保留）。这条路上 pi 的退出被阻塞，所以超时是 1.5s 而不是 RPC 默认的 10s；`Promise.all` 让总上界是 1.5s 而非 1.5s×N。外面再套一个 `Promise.race` 的 2s 硬上限：1.5s 依赖每个实现都遵守传进去的 timeout，race 不依赖实现——「退出最多等约 2s」是结构保证。同一批记账读在 `stop()` 里还会再来一次（`session_shutdown` 之后 `registry.shutdown()` → `stop()` → `hardStop()`），那时已经 `ended` 且没有 sink，写入必被丢弃，所以 `accountUsage` 在「无 sink 且 `ended`」时直接早退、不再发这趟 RPC；无 sink + `pi === null` + 未 `ended` 的 reload 交接窗口必须照旧读（写入排进 `deferred`）。

**刻意不记的**（方向都是少记，不会多计——这是选定的失败方向）：

- `compaction` / `branch_summary` / toolResult 的 `usage`：有价钱但没有 provider/model，pi 自己把它们归到 `Tools/summaries`。我们不编造一个桶去凑——归错模型比少一行更糟。
- **resume 会话的历史**：在别处已经算过。`spawnAndSend` 发出 prompt 之后立刻读一次条目、把最后一条的 id 记为基线（不记账）；基线读得越晚，被当成历史而漏记的轮次越多。**基线读失败 = 放弃本次 run 的记账**（`UsageLedger.disable()`）：没有基线，第一次记账就会把整段历史当成本轮新增再记一遍（实测：历史 300 input + 本轮 7 → 写出 307），所以宁可一笔不记——与「少记」这个选定的失败方向一致，而不是相反。
- 退出时 1.5s 内没答上来的；以及会话已结束（`ended` 之后）才到达的——那笔直接丢，因为 `deferred` 属于 reload。**reload 交接窗口里的写入不丢**：它排进既有的 `deferred`，由继任实例重放。

**写错会话比漏记严重**：`session_shutdown` 会置 `ended`，但继任实例收养时把它复位——所以「旧会话发起、跨过切换才落地」的账单不能靠 `ended` 拦。账本所在的 `AgentProcess` 在建进程时记下当时的 `convGen`，`accountUsage` 在**没有显式 sink** 时必须在**读之前和读回来之后各比对一次**当刻的 `convGen`（读本身就是窗口：扫描的一次读可以有 2s，期间足够发生一次会话切换），不一致就整笔放弃（`sink` 是唯一例外：退出路径本来就发生在 `convGen++` 之后，且那笔钱属于正在结束的这个会话）。这条规则不是新发明的，`state.ts` 早就为通知、finish chain、pending 重投写下了同一条。

**失败语义**：写入全程吞异常（stale handle、只读会话、磁盘满）——它跑在回合末尾与 `stop()` 里，抛出去会拒绝 `agent_stop`，或从浮空 promise / 定时器里逃出来带崩宿主。调用点也各自兜住：`account()` 整个函数体在 try 里（`entries` 是 `{}` 这类真值非数组时 `slice`/迭代会抛 TypeError），`notifyWake` 里 `accountUsage().catch(() => {})`——记账抛异常曾让唤醒的报告一条都送不出去（实测 `delivered=0`）。handle 只在写入那一刻现读（`/reload` 后旧 handle 会**抛**而不是 no-op），reload 的交接窗口里写入排进既有的 `deferred`，由继任实例重放。

**真机验证（一次性，不能进 CI——要真模型调用）**：在隔离的 agent dir / session dir 里起一个 `--mode rpc` 的父会话，用一个临时扩展 new 一个 `AgentProcess` 跑 `Reply with exactly: child-ok`，等完成后调 `accountUsage()`。实测：子会话 1 条 assistant，2257 tokens；父会话新增 1 条 `kind:"subagent"`，tokens 2257、model=`group/auto-deepseek-v4-1-flash`、cost 与子会话自己报的**逐位相同**（换一轮子会话成本变了，记下的数也跟着变——说明我们是照抄而不是按价格表重算）；父会话 `get_session_stats` 的 `tokens.total` 从自身 2466 变成 4723（=2466+2257），`totalMessages` 不变。`note` 只存档：pi 只把 `kind === "cache_warm"` 的 usage 渲染成 transcript 提示。

### 工具白名单（2026-10-31）

- **纯名字白名单会替换整张工具表**，而那张表包含本扩展注册的工具：`agent_spawn { tools: "read,grep,find,ls" }` 会把 `agent_send` 一并拿掉。而 guideline 又说「卡住了就 `agent_send @parent` 提问」—— 工具没了，那条 guideline 也随工具从 Rules 里消失，子代理压根不知道自己原本能问。所以 `withPlumbing()` 把三个控制工具补回
- **能不能再派仍由 `PI_SUBAGENT_MAX_DEPTH` 决定**：到上限 `agent_spawn` 根本不注册，pi 会静默跳过 `--tools` 里匹配不到的名字（实证），所以补回它不会让到顶的会话意外获得委派能力
- **增量写法（`+name`/`-name`）原样透传**：pi 从默认集合出发应用这些增删，改写它等于覆盖调用者的明确选择。附带实测：`-agent_send` 实际**移除不掉**扩展注册的工具（`-bash` 可以），这是 pi 的行为，不由我们补偿
- **这是护栏，不是沙箱 —— 明确的范围声明**（2026-10-31 收敛）：
  - 白名单用来**收敛任务范围**（只读探索、便宜模型、限定工具面），不是权限边界
  - 因此**不做**：白名单沿树继承、跨层取交集、根会话权限上限、拒绝式校验。这些都试过（见 git 历史），代价是把「子代理能用什么」绑死在「父会话加载了哪些插件」上，且要为一个不成立的区别做无穷的边界处理
  - 已知且**有意**的行为：父会话用 `--tools` 做的限制不传导给子代理；省略 `tools` 等于给全部
  - 判断依据：调用者就是模型自己；真有敌意的话 `bash` 已经绕开一切，工具名单保护的从来不是这条线。真要做边界，应该做进程级沙箱，而不是在参数上做

### 会话存储

- 目录在 pi 标准会话树之外——`pi -r` 保持干净；永不删除
- `--name` 始终传递：label（80 字截断）——label 是纯 UI 标签，不影响子代理行为
- attach：`pi --session <path>`

### 嵌套

子实例是完整 pi（加载全局扩展），天然可再 spawn。子进程扩展经 `PI_SUBAGENT_AGENT_ID` 获得自身身份——孙 agent 由子进程自身 registry 分配人名 id。

**深度上限（2026-10-24，默认 1）**：分工靠结构，不靠模型自律。根会话 `PI_SUBAGENT_DEPTH` 未设 = 0；每次 spawn 用 `childEnv()` 给子进程传 `depth + 1`。`CAN_SPAWN = MY_DEPTH < MAX_DEPTH`，`MAX_DEPTH` 默认 1、可用 `PI_SUBAGENT_MAX_DEPTH` 提高。到顶的子进程**根本不注册 `agent_spawn`**——不是拒绝调用，而是能力不存在：拒绝式设计要模型先花一轮试错，缺工具则是它一开始就只能在手头的工具里做。这与「主 agent 派活、子代理执行」的分工一致（DeepSeek Harness 同默认值，但它保留工具并在运行时上下文里说「到顶了，自己做」；我们进程固定、深度启动即定，所以直接不注册更省）。

`readDepth()` 对空串/负数/小数/非数字一律回退——`Number("")` 是 0，若不特判会让一个空的 `PI_SUBAGENT_MAX_DEPTH` 静默锁死整个会话的委派能力。

### 子代理默认模型与思考深度（2026-12）

`PI_SUBAGENT_MODEL` / `PI_SUBAGENT_THINKING` 设置子代理的默认值，取代「未传参就继承父会话」。两个变量各自对应一个已有 spawn 参数：

| 维度 | 显式参数 | 其次 | 兜底 |
| --- | --- | --- | --- |
| model | `params.model` | `PI_SUBAGENT_MODEL`（trim，空/全空白 = 未设） | 父会话 `ctx.model` |
| thinking | `params.thinking` | `PI_SUBAGENT_THINKING`（trim + 小写，空/全空白 = 未设） | `pi.getThinkingLevel()` |

- **显式参数只跳过对应维度的 env**：优先级逐维独立。显式 model + 非法 env model 成功；显式 thinking + 非法 env thinking 成功；但显式 model 且未传 thinking 时非法 env thinking 仍失败，显式 thinking 且未传 model 时非法 env model 仍失败。
- **fail-loud**：env model 仍走 `resolveModel` 的注册表匹配，找不到或注册表为空直接让 `agent_spawn` 报错；env thinking 不在 `THINKING_LEVELS` 也报错。不静默回退（回退会悄悄改变成本与质量）。
- **读一次**：模块加载时捕获原始字符串（不在 import 时校验/抛错），`/reload` 重新 import 时刷新；与其余域环境变量一致。
- **错误分层**：LLM 可见 `content` 是一句简洁错误，点出变量名与值；`details.error` 自包含（同一错误行 + 修法或合法值），因为卡片只读 `details.error`。显式参数引起的 model 错误保持原文，不带 env 变量名；registry 为空且由 env 请求时同样具名 env。
- **resume 不特殊处理**：未显式传参时仍按上表（env，否则父会话当前值），不回读会话文件里的模型/思考深度——与 env 出现前一致（那时也是当前值）。
- **嵌套**：子进程继承环境，所有深度都吃同一默认值；父 spawn 的显式参数只影响那个孩子，不会成为它再派孙子的默认。
- 纯函数 `resolveSpawnSelection()`（`model.ts`）统一做优先级、trim、大小写规范化、错误文案/`detail`；`resolveModel()` 保持纯匹配器不动；`THINKING_LEVELS` 同时供 schema 与 env 校验使用。

### 显示面统一规则（2026-10-19 重写：单一非阻塞 spawn）

**一条路径**：`agent_spawn` 永远立即返回 agent id，结果以 Completion 通知送达。没有前台/后台之分，所以也没有「卡片在开着时折叠子树」这回事——卡只表达「spawn 是否建成」，agent 的运行状态全部由 widget 行承担。

- **root**：把收到的树事件应用为 widget 行（自身一行，后代按 depth 缩进）
- **非 root**：逐跳 verbatim 转发（depth + 1），最终由 root 落到 widget

机制：所有节点对**所有** spawn 上报树事件，`parent`（直系父 id）逐跳原样保留、只有 depth 增长。`resolveTreeAnchor` 因此只剩两个分支（forward / widget）——fold 分支随前台 spawn 一起删除。

**一轮结束时报什么，是一个纯函数**（`tree-display.ts` 的 `completionReport`，表驱动测试覆盖五个分支），接线只有一行 apply：

| agent 结局 | 上报 |
|---|---|
| persistent + completed | `add(..., "idle")` —— 进程还驻留着，摘掉行等于说它没了 |
| 其余（失败 / 停止 / 非 persistent 完成） | `remove(..., done/failed/stopped)` |

状态变更（idle ⇄ running）由 `widgetSurface().setStatus` 上报 `add`：唤醒那一跳没有 spawn 闭包可用，而 `registry.deliver`/`markIdle` 都经由这个缝。同一个 id 的同一种状态只报一次（`tracked` 里存着上次报的状态），所以"完成时已报 idle、紧接着 `registry.complete` 又置 idle"是**一个事实**而不是两次上报。

**父行消失即子树消失**：节点被停/完成时，它自己就是「报告子孙行 remove」的那个进程——进程一死，遥测随之中断（stdin EOF 会级联杀死后代进程，但不产生任何事件）。所以 `AgentWidget.remove` 递归摘掉该行整棵子树，结果一律记 `stopped`——按构造，此时仍在世的后代都是被祖先的退出带走的。

**子树未清空则不 teardown（drain 规则）**：一个 agent 自己的回合结束，不代表它的活干完了——它 spawn 的后代还活着，而后代会随它一起死（stdin 管道关闭）。所以结算前要问 `hasLiveDescendants`：为空则正常上报 + 结束；不为空则把它标 idle（零 token，widget 显示 ‖）并等 `whenDrained`，清空后才上报。规则本身在 `spawn-session.ts:holdUntilDrained`。

**生命周期不依赖显示面**（2026-10-19 review 抓到的 blocker）：谁是活的、谁挂在谁下面，唯一权威是 `live-tree.ts`。widget 只是它的一个视图，**不能**用「行在不在」判断「进程活不活」——每个子 agent 都以 `pi --mode rpc` 运行，那里根本没有 widget（`ensureWidget` 在非 tui 模式返回 null）。早先把 drain 判断写成 `if (widget) holdUntilDrained(...)`，等于在子 agent 进程里整条规则空转：深度 2 时靠 root 的 hold 侥幸存活，深度 ≥3 时中间层的子 agent 回合一结束就把自己的子进程连带杀掉。实测对照：同一脚本下旧写法在 T+31s 就让 L1 上报 completed（L3 尚需 40s），新写法等到 T+61s 才上报。

注册表的 `widgetSurface()` 因此**永远返回**（不再在非 TUI 下返回 null）：`add`/`remove` 负责更新 `liveTree`，只有绘制部分才看 widget 是否存在。

**词汇单源**：计数词汇 `done n/total · …` = pi-ui `counterParts`；`@id — label` 标题 = views.ts `agentTitle`（widget 行与通知卡共用）；状态图标 = pi-ui card.ts。

### 重试退避的显示（issue #86）

pi 的自动重试在**退避之前**发 `auto_retry_start`：`_prepareRetry` 先 `_emit` 事件、再 `sleep(delayMs)`（`agent-session.js:3243-3257`，本仓解析的 1.8.0 里 emit 在 `:3245`、sleep 在 `:3257`）。而 rpc 模式把所有会话事件全量转发——`session.subscribe` 直接 `output(toJsonEvent(event))`（`rpc-mode.js:240-241`），`json-event.js` 对非 `message_update` 的事件原样透传——所以这两条事件一直在我们的流里，只是原先被当成未知类型丢掉。接它们只为一件事：区分「它在等」和「它卡住了」。沉默几秒和死掉的 agent 在界面上长得一模一样。

- `auto_retry_start` → 覆盖该行最新活动摘录：`retry 2/3 in 4s: <错误首行>`（pi 默认 `baseDelayMs=2000` → 2s/4s/8s，第 2 次是 4s），thinking 样式（复用现有词汇，不加新样式，也不让库包为此发版）。它是普通 activity，所以嵌套 agent 的重试照旧沿树遥测上报，落到持有该行的那个 widget。
  - 原因只取首行、封顶 **40 字符**（`event-interpret.ts` 的 `firstLine`）：活动行是**尾部截断**（pi-ui `widget.ts` 的 `keep: "tail"`），reason 太长被削掉的会是 `retry n/m in Xs:` 这半句——恰好是说明「它在等而不是卡住」的那半句。
  - 护栏：`attempt <= maxAttempts`（挡掉 `retry 5/3` 这种自相矛盾行；pi 不会产生，但这一层本来就在挡垃圾数字）；秒数为 0（`baseDelayMs: 0` 是合法配置）时省略 `in Xs`。
- `auto_retry_end` → 不改状态机、不清行，实际上**什么都不做**（`interpretEvent` 直接回 `[]`）。三条理由：① 成功的重试随后就有真实活动覆盖它，覆盖者是 **thinking / text / tool** 任一（`thinking_delta` 同样覆盖）；② 预算耗尽时 `agent_end` 已经在它**之前**发出并走既有的 `agent_failed` 路径（`agent_end` 由 `agent.prompt()` 内的会话事件发出，`_handlePostAgentRun` 之后才发 `auto_retry_end`；失败判定见 `agent-session.js:1633-1645`，`willRetry` 由 `_willRetryAfterAgentEnd`（`875-889`）算好）；③ 被 stop 的靠 settle 移除行。**下一条真实活动就是清理机制**——额外写一个 reset 只会多出一处可能与真实活动打架的状态。
  - 「随后」不是「紧接着」：重试要重发请求，首个 delta 可能几秒后才到，这段时间行上挂着已经过完的等待。这是「不额外写 reset」的代价，收口由 settle / idle / remove 兜底。
- `agent_stop` 与超时（上面 ③ 的依据）：`agent_stop` → `stop()` → `endInput()`（stdin EOF → pi rpc 的 `shutdown()` → 进程退出），退避的 `sleep` 随进程一起消失，不产生需要额外清理的事件；超时升级走 rpc `abort` → `session.abort()`，它内部已经调 `abortRetry()`（`agent-session.js:2113-2122`），所以**不必**另发 `abort_retry`。
- **不进卡片正文**：卡片正文是会话活动的持久流（可回放、决定卡高），重试是瞬时状态；塞进去得连带改 `RenderEvent` 和渲染器，而它对「这一轮干了什么」没有信息量。状态归 widget，事实归卡片。
- **已知行为（不属于本 PR 修复范围）**：流式失败前已吐出的部分正文不会被丢弃——重试成功后新正文按 `text_delta` 折叠规则（`agent-process.ts` 里「上一事件是 text 就追加」）与它**粘成一条**。以前重试看不见，现在因为重试可见而可见。

### 子代理数量配额（2026-12）

要求很直接：**同一个主 agent 派生出去的子代理，同时活着的最多 N 个，满了就排队**。插件的 registry 里本来就装着这个会话的每一个子代理，所以「现在有几个」是一次计数，不是一份需要跨进程对齐的状态——这一版**不再有任何跨进程文件、pid、租约、TOCTOU**（那是上一版请求名额的做法，已被否掉）。

- **旋钮**：`PI_SUBAGENT_MAX_AGENTS`，正整数 ≥1 生效；未设 / 空 / `0` / 非法值 → **不限**（与加开关前完全一致）。进程启动时读一次（环境变量运行中不会变）。范围是**这一个会话进程**：同一个 agent dir 下另开一个 pi 实例，各算各的。
- **计的是谁**：`AgentRegistry.admitted()` 数 `status === "running"` 的代理——首轮进行中的、持久代理被唤醒正在跑那一轮的。**不占名额**的三种：`queued` 的 spawn（还没准入，没有子进程）、`status === "completed"` 的持久代理（进程驻留但零 token、不发请求；widget 上显示为 `idle`——`idle` 只是 widget 的词汇，registry 里没有这个状态）、终态（`failed` / `stopped`）。
- **语义**：每个运行中的子代理同一时刻最多一个模型请求（pi 的 agent loop 串行），所以这个上限也把这一层派生的**在飞请求**限制在 N（+ 主会话自己那一轮）。

**满了怎么办**：`agent_spawn` **永远不阻塞**（SPEC 硬约定），于是排队发生在插件内部：

1. 仍在工具调用里构造 `AgentProcess`（复用同一段构造代码），但传 `deferClient: true` —— **没有子进程**（进程由 client 的构造函数拉起，而 client 要到准入才建）。所以排队不花进程、不花 token。
2. 登记进**一个 FIFO**（`quota.ts` 的 `SpawnQueue`，放在 `SubagentState.queue` 上），同时 `registry.register(agent, "queued", ahead)`：它可被 `agent_stop` / `agent_send` 寻址，widget 上也有一行，但**不入 liveTree**（「谁活着」的权威，排队中的代理不算活着，也不该拖住祖先的 drain）。
3. 工具**立即返回** L3 事实（`copy.ts`）：`Queued @max (2 ahead). It starts when a sub-agent finishes.`
4. 名额空出时启动队首：`spawnAndSend` + 完整接线（widget row、registry、identity sidecar、tree.add、完成链）。接线本身是 `startSpawn()`（index.ts，onStarted 调的就是它），启动入口抽成闭包 **`launch()`**，工具路径（有位子就直接调）与队列路径（`settleAndPump` 后调）共用，不复制。

**队列项有两种，共用一个 FIFO 和一个名额池**（因为它们花的是同一种资源：一个运行中的子代理）：

| kind | 内容 | 排队时 | 启动时 |
|---|---|---|---|
| `spawn` | 已构造未启动的 `AgentProcess` + `launch()` | 无进程，`status` 保持 `queued` | `launch()` → 准入接线 |
| `wake` | 一个 idle 持久代理 + 待投递的消息 | 代理**保持 idle**（不占名额），消息挂着 | `registry.deliver` → 该代理转 running |

- **唤醒也要过配额**：`agent_send` 的目标是 idle 的持久代理时，投递就等于让它跑一轮，所以先取名额；没名额就入队，代理**保持 idle**，工具结果改成 `Queued the message to @max (0 ahead). It is delivered when a sub-agent finishes.`。目标是 **running** 的代理时不做准入（它已经占着名额，pi 自己会把消息 steer 进当前轮）。
- **排队中被 `agent_stop`**：
  - `spawn` 项 → 从队列移除，`AgentProcess.stop()` 走「从未启动」分支（直接置 stopped/done，**不碰 client**，因为压根没有），registry 摘行，结果照旧 `Stopped agent @max.`（没有任何通知：主动停止本来就不通知）。
  - `wake` 项 → 只取消这次投递，消息丢弃，**代理保持 idle**（用户取消的是一条消息，不是这个代理），结果 `Cancelled the queued message to @max; the agent stays idle.`
- **排队中 `agent_send`**（目标是 queued 的 spawn）→ 明确报错 `@max is queued and has not started yet.`：它没有子进程，没有通道，静默丢弃才是更糟的答案。
- **`timeoutMs` 从准入开始计**：`AgentProcess.startedAt` 在 `spawnAndSend` 里重置，`waitForCompletion` 的截止时刻是 `startedAt + timeoutMs`。排队时间不吃超时预算，widget 行的计时也只从准入算（`StatusWidget.start(id, startedAt)` 重置计时起点）。

**这个队列的四条不变量**（改这块之前逐条对照；前三轮 review 漏掉的那个 bug 就是 I-c 的违反）：

| # | 不变量 | 破坏它会发生什么 |
|---|---|---|
| I-a | 名额不被超发 | 上界名存实亡；`claim` 的同步预留 + `settle` 的 epoch 绑定就是为了它 |
| I-b | 名额不泄漏 | 队列永远不动；每条 `claim` 必须恰好配一次 `settle`（含同步抛出） |
| I-c | **有进程必有 registry 条目，有条目必有进程** | 状态机说 `stopped` 而子进程在跑，或 registry 里留一个永不被移除的幽灵（`agent_stop` 落在启动窗口、`spawnAndSend` 无视已终止都在这一类） |
| I-d | **已取消的调用不产生副作用** | 用户按 Esc 之后任务还在跑；排队中的 `AbortSignal` 必须在**离队时就生效**，而不是等 `runSpawnSession` 才发现 |

I-c/I-d 靠三层守：队列项离队即取消（`onLeave` 摘监听、`signal.aborted` 不入队）、出队启动前复检状态、`spawnAndSend` 在创建 client 之前拒绝已终止的 agent。

**什么时候 pump**：名额只可能在这几刻变化，所以 pump 只挂在这些地方，不靠定时器轮询：

| 触发 | 位置 |
|---|---|
| 子代理结束（completed / failed / 被停止） | `AgentRegistry.complete` → `remove` |
| 持久代理转 idle（一轮跑完，释放名额） | `AgentRegistry.markIdle` / `complete` 的 persistent 分支 |
| `agent_stop` | 同一个 `remove` |
| `session_shutdown` | **清空队列**，不 pump（见下） |
| reload 收养后 | `session_start(reason="reload")` 重放 deferred 之后 |

这些释放路径**收敛到 registry 的一个缝**：`AgentRegistryDeps.onSlotFree`。registry 是唯一知道「某个 run 不再占着池子」的地方，所以由它上报，而不是每个调用方各记一次。`pumpQueue()` 是幂等的：没位子就什么都不做。

**队列的归属**：

- **reload**：队列在共享 state 上，而且**队列项背后没有子进程**，所以没有东西需要交接——旧实例解绑、继任实例收养后 `pumpQueue()` 照常启动。排队中的代理持有的回调本来就是读 `shared()` 的模块闭包。
- **quit / 会话切换（new / resume / fork）**：清空队列（未启动的代理随会话消失）。这些代理已在 registry 里（`queued`），随 `registry.shutdown()` 一起摘掉。**清空同时作废在飞的预留**：`clear()` 把队列的 epoch 加一，`claim()` 返回的令牌绑定那个 epoch，旧会话的 launch 事后 settle 时对不上号就不做任何事——否则它会减掉**下一个会话**的预留（cap=1 时同时起两个，已复现）。
- **无人收养的兜底**（旧实例留的 120s 定时器）：同样清空队列，不用旧代码去启动它。

**显示**（`queued` 是 `pi-ui` `WidgetStatus` 的一个状态，见 pi-ui SPEC）：

- 行：`⧗ @max — deep scan (anthropic/claude-sonnet-4 · high · queued)` + 活动行 `queued (2 ahead)`（身份 meta 缺失时为 `⧗ @max — deep scan (queued)`）。无 spinner（它没在工作）、图标与 meta 组走 `muted`（标题色与其它行一致，行不是整体变暗）、**不算终态**（`done n/total` 不把它记成完成/失败），标题 meta 另计一段 `n queued`。
- 位置在**每次 pump 之后整体刷新**（`refreshQueueNotes()`：一个队列项的前面有几个，就写几个），不是每处手写减一。
- **不写上行遥测**：一个还没启动的代理没有任何状态可上报，所以嵌套场景里根 widget 看不到孙代理的排队（只有它自己那一层的插件进程知道）。

**代价（刻意换来的，不是遗漏）**：

1. **粒度是「活着的代理」，不是「在飞的请求」**：一个子代理在跑工具的那几秒仍然占着名额（它下一轮还要请求），而上一版的请求名额恰好是反过来的。换来的是判据极其简单：一次计数、一次比较，没有请求生命周期要跟踪。
2. **`agent_spawn` 可能返回 queued**：这是模型侧的新事实（工具结果明说它会自己开始），不是阻塞。副作用是「spawn 完成」不再等于「子代理已经在跑」，父代理的后续判断按结果文字走。
3. **嵌套时每层各算各的**：深度 ≥2 的中间层有自己的 registry 和自己的名额池（同一个 `PI_SUBAGENT_MAX_AGENTS` 值）。所以整棵树的上界不是 N × 层数而是**每层一个独立的 N**：深度 D 时最坏情况是每层都满，≈ ΣN^i（N=3、D=2 → 3 + 9 = 12，不是 6）。默认深度 1 时只有一个池，上界就是 N。
   - 已知边界：**排队中的子代理不参与祖先的 drain 判定**（它没有进程、也没有上行遥测，只有它自己那一层的插件知道它存在）。所以深度 ≥2 时，一个上层代理可能在它排队的孙代理启动前就结束，结局有两种：孙代理**从未启动**（还在 FIFO 里，随中间层进程消失），或者 pump 抢在中间层进程退出前把它启动了，随即被一起杀掉——两种对模型都是**静默消失**（没有任何通知，因为没东西可报）。默认深度 1 不涉及这条。
4. **计数是一个观测值，所以方向是保守的**：`status` 由 `AgentProcess` 自己翻（回合结束先变 `completed`，随后才 `remove`），所以一个已经结束的 run 可能在几毫秒内仍被计数——队列因此可能多等一拍，不会超额启动。同一个 assistant 消息里并发的多个 `agent_spawn` 由 `claim()` 预留挡住（「数到有空位」与「注册为 running」之间那段窗口），不留这个洞。

### 恢复既有会话（2026-10-19）

`agent_spawn(resume: "<session path>", prompt, label)`：子进程用 `--session <path>` 启动（不再是 `--session-dir`），pi 加载那段历史，本次 prompt 在其上继续。

**沿用原 id**（见下一节「身份跟着会话走」）。早先的做法是"恢复后换新 id，因为旧 id 已随进程消失"——那是把 id 当成进程的名字，于是「id ↔ 进程」只能一一对应、永久唯一。实际需要的是反过来：id 是可复用的句柄，**当下谁在用由 registry 的活体表（`agents` + 在飞占位）说了算**，进程消失只是让这个名字重新可用。这样模型记得的 `@kane` 在恢复之后仍然有效。

路径来源：完成通知的 LLM 可见 JSON 里有 `session_path`，卡片 footer 里也给人看。

边界校验只做三件 pi 做得不好或会静默出错的事（实测：目录 → 裸 `EISDIR`，不说是哪个参数；**空文件 → 不报错，直接当新会话跑**，调用方以为恢复了、实际上下文是空的）：

- 路径不存在 → `session not found: <path>`
- 不是普通文件 → `not a session file: <path>`
- 空文件 → `session file is empty (nothing to resume): <path>`

会话格式本身交给 pi：损坏文件它会明确回 `Session file is not a valid pi session`，权限错误也只有拥有者进程能判断——在扩展里重写解析器只会多一份真相。

`--session` 与 `--session-dir` 互斥地表达同一件事（会话落在哪里），所以恢复时不传后者。

### 身份跟着会话走（2026-12）

`resume` 延续的那段会话，恢复后**沿用同一个 id**：模型上一轮记着 `@kane`，这一轮 `agent_send @kane` 仍然有效。id 怎么传过去——我们把它记在会话**旁边**，不花调用方的注意力：

- **写**：spawn 落定、`agent.sessionPath` 已知之后，写 `<sessionPath>.agent.json`（`{agentId, label, model, createdAt}`），就在我们自己的 `subagent-sessions/` 目录里，不碰 pi 的任何约定。
- **读**：`resume` 时先读它。命中且该 id **可用**（没被活着的 agent 占着）→ 用它；文件不存在 / 损坏 / 缺字段 / id 正被占 → 退回 `nextAgentId()` 生成一个，并在工具结果里明说 `Resumed as @x`（模型据此更新认知，否则它会以为旧名还能用）。读失败**永不抛错**：最坏也就是回到"换了个新名字"的老行为。
- **清理**：sidecar 与会话文件同生共死——会话文件本来永不删除，所以不额外做回收。

**为什么不去解析会话文件名**：`pi --session-dir X --session-id "agent.kane.ab12"` 确实能让文件名带上 id，代价是每次 spawn 都往 stderr 打一行 `Warning: No project session found with id …`（pi 没有 `--quiet`），而我们的 rpc 子进程是**捕获 stderr 用来报错的**——这行噪音会被算到子进程头上。而且文件名格式 `<fileTimestamp>_<sessionId>.jsonl` 是 pi 的实现细节，解析它等于把它变成我们的契约。sidecar 只依赖我们要的那一件事：会话文件在哪。

**原子占位照旧**：两个并发的 `resume` 指向同一个 session 会读到同一个 id，所以 id 的取用是 `AgentRegistry.claimAgentId`（看 `agents` + 一个 `pendingClaims` 集合，同步完成）。`register()` 从 claims 摘除，spawn 失败/中止路径释放占位。复用语义不变：已结束的 agent 不在 claims 里，名字照旧可复用——这正是 `resume` 要的。

### 会话结束时的事实（2026-10-19）

pi 退出会带走所有子 agent（stdin EOF 级联），但模型不知道：它的上下文还写着这些 agent 在跑。所以在 `session_shutdown` 里把「哪些 agent 随会话结束而终止」写成一条 `custom_message`（`customType: "subagent-session-end"`、`display: false`）：

- 机制与 pi 自己的 compaction 摘要完全一致：**写一次会话条目，恢复时由 `sessionEntryToContextMessages` 自然投影进上下文**，不做「恢复时主动注入」，也就不需要判断是不是恢复、不会重复注入
- `display: false` 让用户看不到它，但它仍然进模型上下文（`convertToLlm` 把 custom 消息转成 user 消息，不看 display）
- 成本：一条约 20 token，且只在真有存活 agent 时才写
- 配套的错误文案（`routeMessage` / `agent_stop`）改成 `X is not running any more — spawn a new agent instead.`——只给出下一步动作，不重复会话事实（单源）

### spawn 不再阻塞（2026-10-19 取代「子代理禁止后台 spawn」）

原规则的理由是：子代理的生命周期被父的同步等待封顶，它起的后台子要么活不过父的返回，要么逼出收条 turn。**根因是「阻塞」本身**，不是子代理 —— 所以直接删掉阻塞：`run_in_background` 参数消失，所有 spawn 立即返回 agent id，结果以通知送达，任何层级都一样。

由此产生的两个必须配套的规则：

- **drain 规则**（见「显示面统一规则」）：子 agent 回合结束但子孙未清空时保持 idle 存活，等子树清空才上报 + 结束。这一条取代了原先「子代理不能起后台子」的禁令。
- **答案完整性**：非阻塞意味着子 agent 可能在子孙结果回来前就产出答案。机制保证「结果一定能回来（会唤醒它）」，但「要不要等」是 LLM 的判断，由 promptGuidelines 明说：「如果你的回答依赖它的结果，等完成通知再作答」。

**persistent** 语义不变：完成后不退场、可继续对话，活到宿主会话结束。

### 本地 E2E：子进程也必须加载工作树（2026-10-19 踩过）

`RpcClient` 起子进程时只传 `--mode rpc`（不加 `-e`），所以**子 agent 加载的是用户已安装的 npm 包，不是工作树代码**。只跑 `pi -ne -e <local index.ts>` 只能验证 root 这一层：嵌套路径（子代理自己 spawn）跑的仍是已发布的旧逻辑。

后果很隐蔽——不是报错，是**测试通过但测的不是新代码**：本轮验证「非阻塞 spawn」时，外层 agent 的会话记录里 `agent_spawn` 的 tool result 直接就是子代理答案（旧版阻塞行为），而当时工作树早就不返回答案了。查了会话 JSONL 才发现。

做法：E2E 期间临时给子进程 argv 加 `-ne -e <abs path to index.ts>`，跑完立刻还原（这是测试脚手架，不是产品行为）。判据：如果外层的 `agent_spawn` tool result 里出现子代理的最终答案，说明它跑的是旧包。

### 上游限制：isError 被丢弃（workaround）

- **现象**：扩展工具 `execute()` 返回 `{ isError: true }` 时，TUI 卡片仍显示成功背景。
- **根因**：pi-agent-core 的 `executePreparedToolCall` 在工具正常返回时硬编码 `isError: false`——只有 throw 异常才能拿到 `isError: true`。该行为自 2025-09-09 引入，上游 issue **#5209** 被维护者拒绝，预期不会修复。
- **workaround**：所有错误路径的 `details` 带 `error` 字段；注册 `pi.on("tool_result")` hook 检测 `details.error` → 返回 `{ isError: true }`。该 hook 走 `afterToolCall` 的官方覆盖通道，既修正 isError 又保留 details；官方推荐的 throw 方式会清空 details，故不采用。

## 不在此范围

- **预定义 agent 类型系统**：agent 由调用者参数完全定义。
- **schedule / 定时任务**。
- **worktree 隔离**。
- **fleet view / conversation viewer**：不渲染子对话流；attach 走 pi 原生 `--session <path>`。
- **配额 / 排队**：只提供「这个会话里活着的子代理数量」这一个维度（见「子代理数量配额」）；不做按 provider / model 的配额、优先级队列或公平调度，也不跨进程共享名额。
- **结果查询工具**：通知一次投递，不做轮询/查询原语。
- **Windows 支持**：依赖 POSIX 进程与管道语义。
- **会话删除**：子会话永不删除，供复盘。

## 其它说明

- 扩展经 `~/.pi/agent/extensions/` 或 `pi install` 加载；子 pi 实例（嵌套场景）同样加载扩展，天然获得 agent_spawn / agent_stop / agent_send 工具。
- headless（`pi -p`）：主 agent 响应结束即进程退出，后台子 agent 经 stdin EOF 被清理（无孤儿）；后台工作流面向常驻 TUI 会话。
