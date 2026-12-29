# pi-compact 设计

## 为什么

长会话里已完成的成功工具卡占满屏幕：输出看过了，卡片还钉在记录里。紧凑模式把
它们收进编辑器上方的一条 dock——每工具一行，只留最近 5 条；运行中与失败的卡片
原样留守，因为它们是「正在发生」和「需要处理」的信息。

## 语义（收敛版）

| 对象 | 紧凑开 | 紧凑关 |
| --- | --- | --- |
| 运行中工具（`isPartial`） | 记录中可见，base 渲染器原样（live 输出、展开语义照旧） | 同左 |
| 失败工具（`isError`） | 记录中可见，pi 精确默认样式，base 展开语义照旧 | 同左 |
| 已完成成功（识别工具） | 记录中零高度隐藏（零行、零空白行），dock 收一行；`ctrl+o` 不恢复 | 记录中完整恢复 |
| 未知/第三方工具 | 完全不碰（resolver 直接 `next()`） | 同左 |
| `subagent-notification` | 全部状态（含失败）收成一行宽度安全行，图标+状态词承载成败 | 全卡 |
| `subagent-message` | 一行 | pi 精确默认渲染 |

- 识别工具：`read bash powershell edit write grep find ls web_search
  web_fetch read_doc agent_spawn agent_send agent_stop`。
- 开关：默认关；每个 `session_start` 权威重置（覆盖 startup / reload / new /
  resume / fork）；不落 settings、不落会话持久化；仅 `ctx.mode === "tui"`，
  非 TUI 无副作用。
- 入口：快捷键 `ctrl+alt+o` + 命令 `/compact-mode`。不用 `/compact`——那是 pi
  内置上下文压缩命令。快捷键注册在扩展层，`keybindings.json` 重映射不了它
  （pi 只开放固定键位表）。

## 展开语义的优先级（工具 vs 消息，别混）

- **工具**：已完成成功隐藏是无条件的——`expanded`（Ctrl+O）只影响底下 base
  渲染器怎么画可见卡（运行时/失败时）。这与 pi 里「展开看全文」的预期分工：
  工具的全文在紧凑开时不在记录里，dock 只给一行摘要；想看原文关紧凑。
- **消息**（subagent 两类）：`expanded` 是逃生舱——展开时 renderer 返回
  `undefined`（`subagent-message`）或走全卡路径（`subagent-notification`），
  紧凑只对未展开生效。原因：消息没有 dock 兜底，展开是它唯一的全文通道。

## Toggle 与失效机制（钉死项）

- `session_start`（TUI）注册一个零行 runtime widget 停在编辑器下方
  （`pi-compact-runtime`，`placement: "belowEditor"`，工厂里捕获 TUI ref，
  `render: () => []`）。belowEditor 不加前导间隔，`[]` 即零行高。
- toggle 时：`setCompactEnabled` 写共享 flag（见 pi-ui `compact.ts`）→ 更新/
  清空 dock → `tuiRef.invalidate()` + `tuiRef.requestRender()` →
  `notify("Tool output: compact" | "Tool output: normal")`（对齐 Ctrl+O 的
  状态提示）。
- 为什么整树 invalidate 有效：pi 的 `TUI.invalidate()` 遍历所有根组件；
  `ToolExecutionComponent.invalidate()` 会 `updateDisplay()` 重跑渲染器，
  `CustomMessageComponent.invalidate()` 会重建——旧行/旧消息当场翻转，无需
  逐个记引用。
- dock 更新只 `requestRender()`，不整树 invalidate（dock 是自有 widget，
  翻转它不需要惊动记录）。
- ref 生命周期：widget `dispose` 时若 ref 仍是自己则清空；`session_shutdown`
  清空 refs；`session_start` 先清再重新捕获。过期 ref 永远不会被调用。

## 工具渲染 wrapper

经 `pi.registerToolRenderer((toolName, next) => …)`：

- 未识别工具 → `next()` 原样返回。识别工具但 base 缺任一渲染器 → base 原样
  返回（宁可不接管，也不半接管）。
- **默认壳工具**（base 无 `renderShell: "self"`）：wrapper 返回
  `renderShell: "self"`，自己复刻默认壳的精确画法——维护**一个**
  `Box(context.outputPad, 1, bgFn)`，装 baseCall + 最新 baseResult；
  `renderResult` 把结果存下、同步进同一个 Box、自己返回零行组件。
  bg 规则与 `ToolExecutionComponent` 一致：`isPartial` →
  `toolPendingBg`，`isError` → `toolErrorBg`，否则 `toolSuccessBg`；
  `paddingX` 每次从 `context.outputPad` 重读。self 壳下执行组件自己补的前导
  空行与默认壳的 `Spacer(1)` 逐字节对齐——这就是「精确默认样式」的来源，
  测试里有逐像素 golden 对照（宽度 × 主题 × 展开 × outputPad{0,1,2}）。
- **自壳工具**（`edit`）：不建 Box，只加可见性门；返回 base 组件本身。
- 状态挂在 `context.state` 的 Symbol 键下（baseCall / baseResult / box 三件）；
  调 base 时传 `{...context, lastComponent: 已存的 base 组件}`，绝不传 wrapper
  组件——base 渲染器按 pi 约定靠 lastComponent 复用。
- 隐藏条件：`compactEnabled && !isExport(context) && !isPartial && !isError`，
  两槽都返回零行组件 → self 壳 render 为 `[]`，零高度。隐藏时 base 渲染器照跑
  照存，关紧凑时历史完整回填。
- 零行组件：`render: () => []`、`invalidate: () => {}`，就此两件套。

### HTML 导出启发式

`isExport(context) = context.durationMs === undefined && context.showImages === false`
——精确匹配 pi 的 `createToolHtmlRenderer` 给渲染上下文的字段
（`showImages: false`、`durationMs: undefined`、`outputPad: 1`）。
命中即绕过紧凑/隐藏/Box，返回 base 组件原样：导出页永不丢结果。
误判方向是安全的单向降级：TUI 里图片被关掉且工具还在跑时也会命中，结果只是
「这张卡可见」——never hide wrongly。

## Dock

- widget 键 `pi-compact-dock`，停编辑器上方（与 Agents widget 同侧；
  Agents 是 pi-ui 的 aboveEditor widget，dock 与它共用同一条「编辑器上方」
  区域，视觉上 dock 在其下/同区叠加由 pi 的 widget 顺序决定）。
- 预算 **5 行**：时间序最近 5 条 + 截断时一行 muted 溢出
  `… N earlier tool(s)`，物理行上限 6，行间零空行。每行走 pi-ui 宽度出口
  （`structRow` / `fitMetaRow` / `safeTitle`）：icon + bold 工具名 + 标题 +
  muted meta 组，窄终端下 meta 先让、标题再截，行恒不超宽。
- 与 Agents widget 的分工：Agents 显示**活着的**后台代理（运行/排队/空转），
  dock 显示**已结束的工具调用**。两者互不计数、互不折叠，真源各自独立。
- 条目来源两条腿：
  1. **重建**：`session_start` / toggle-on / `session_tree`（紧凑开时）从
     `ctx.sessionManager.getBranch()` 重建——assistant 的 toolCall 按 id 建
     args 图，成功的 toolResult（仅识别工具、`isError` 排除、跳过
     nestedCalls 记录、按 toolCallId 去重）按记录顺序成行。
  2. **直播**：`tool_execution_start/end` 实时捕获——跳过带
     `parentToolCallId` 的嵌套调用；args 图**无条件记录**（紧凑关时也记），
     所以「toggle 前已开跑、toggle 后完成」的工具照样进 dock；按 id 去重。
- 紧凑关或条目为空 → dock 卸载（`setWidget(key, undefined)`）；再开时从 branch
  重建全量，直播腿不需要回放。

## 摘要（`summarizeTool`，纯函数）

`(toolName, args, result, durationMs)` → `{ toolName, title, meta }`：

- 标题取 args 语义位：path（read/edit/write/ls/read_doc）、command（bash/
  powershell）、pattern（grep/find）、query（web_search）、url（web_fetch）、
  label→to→agent_id（agent_*，details.label 优先于 args）。
- meta 取 details（`details.data` 与扁平 details 均可，先解包合并）里的计数/
  通道/模型等精简段，再追加耗时：优先入参 `durationMs`，缺失时用
  `startedAt→endedAt`，经 pi-ui `formatDuration`。
- 摘要只做拍平（去 ANSI/控制字符、折叠空白）；宽度截断不在这里——宽度安全是
  dock 渲染出口的单点职责。

## 共享 flag（pi-ui `compact.ts`）

进程级布尔，挂 `globalThis[Symbol.for("@everyx/pi-ui:compact")]` 的单例
holder 上：工作区链接、npm 副本、reload 后的新模块实例读到同一值。
pi-compact 是唯一写方；pi-subagent 的两个消息面只读。测试用完必须复位。

## 消息面（pi-subagent 侧）

- `subagent-notification`：紧凑开且未展开时全状态收一行（✓/✗/■ + 状态词 +
  label + meta），result/sessionPath 不显示（全卡才有）；展开回全卡。
- `subagent-message`：**新注册**的 renderer——非紧凑或已展开时返回
  `undefined`，精确回落 pi 默认（`[subagent-message]` 标签 + Markdown 正文，
  走 pi 自己的 customMessageBg Box）；紧凑时返回一行：details 的
  `{from, message}` 优先，缺失时取 content 文本，`[from <id>] …` 拍平截到宽度。
- 已知残留：`CustomMessageComponent` 构造时先放 `Spacer(1)`，紧凑消息卡上方
  恒有一行空白——框架行为，本扩展边界之外，README 明示。

## 图片块限制（诚实边界）

`ToolExecutionComponent` 在壳之外独立挂载结果里的 image blocks：工具行隐藏了，
图片仍会在记录里渲染。这是框架的图片通道，不走 renderShell，wrapper
拦不住——文档明示，不假装解决。

## 模块清单

| module | 职责 | 接口 |
| --- | --- | --- |
| `summary.ts` | 识别集、纯摘要、branch 重建、dock 渲染（5 行预算 + 溢出线） | `RECOGNIZED_TOOLS`、`summarizeTool`、`entriesFromBranch`、`renderDockEntries`、`MAX_DOCK_ROWS` |
| `render.ts` | 工具渲染 wrapper：默认壳复刻 / 自壳门控 / 隐藏 / 导出绕过 | `compactToolRenderer`、`wrapRenderers`、`isExportContext`、`emptyComponent` |
| `index.ts` | 扩展入口：toggle、runtime widget 捕获、dock widget、直播捕获、session 重置 | 默认导出工厂 |
| `preview.ts` | dev-only storybook：dock 行/溢出 + 紧凑隐藏/可见壳状态 | `pnpm --filter @everyx/pi-compact preview` |

## 测试

- pi-ui：flag get/set/reset + `Symbol.for` 背书。
- pi-compact：14 工具摘要全覆盖 + 时长/拍平；dock 宽度/零空行/溢出/空；
  branch 重建（args 映射、错误排除、去重、未知/孤儿跳过）；index 的 toggle、
  快捷键/命令、默认关与会话重置、非 TUI 门控、直播捕获（toggle 前开跑）、
  runtime widget 捕获与 dispose、invalidate+requestRender、dock 挂载/卸载；
  wrapper golden 对照（紧凑关逐行等于 base+默认壳，宽度×主题×展开×
  outputPad{0,1,2}，默认壳与 edit 自壳），隐藏零行、运行中/失败可见、导出
  绕过、lastComponent 串接、invalidate 翻转预渲染行。
- pi-subagent：通知全状态一行/展开全卡/宽度封顶；`subagent-message` 非紧凑
  与展开返回 undefined、紧凑一行取 details/取 content、宽度封顶。
- 全部 hermetic：假 pi/ctx/theme，无真实文件系统与环境依赖；flag 用后复位。
