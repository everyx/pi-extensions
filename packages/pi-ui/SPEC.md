# pi-ui SPEC

pi 扩展的共享原语库，两族：**视图**（数据驱动卡片——工具声明「数据 → 卡片」的映射，渲染/折叠/配色/状态推导归 pi-ui）与**非视图原语**（宽度安全 `width.ts`、LLM context 保护 `context.ts`——同样单点收敛）。工具永远不碰渲染与宽度计算。

## 职责边界（宪法）

**UI 层只承诺两件事：对齐 + 不崩；内容与形态归调用方。**

- **对齐**：结构化前缀（box / padding-left）由 UI 层定，内容在固定缩进下对齐。
- **不崩**：pi 对任何超宽行崩溃（`visibleWidth` 是它的判据），且换行符零宽塌缩会撒谎——因此拍平、截断、宽度预算全部单点收敛在 UI 层的出口（`width.ts`），调用方永不做宽度计算。
- **形态（单行 / 可折行）由调用方表达**：自绘行走 `structRow`（一物理行，必适配）；可折行内容放 `Text` 组件（自动 wrap，bash 式完整显示）。
- **数据层纯数据**：title/url/query 等原样传递，UI 层之外的任何 slice 截断都是错的——截断只发生在渲染出口一处。

## 模块清单（导入出口）

| 模块 | 职责 | 正典导出 |
|---|---|---|
| `width.ts` | 宽度安全唯一出口：capPlain / structRow / clipTail / **safeTitle** / **fitMetaRow** / **normalizeMeta**（度量用 pi-tui 的 visibleWidth） | 全部 |
| `context.ts` | LLM context 保护：stashOverflow（截断 + /tmp 落盘）+ truncationMarker | 全部 |
| `spinner.ts` | Spinner 动画 + formatDuration/durationMeta；**兼容转发** width 的 clipTail/safeTitle（新代码一律从 `width.js` 导入） | 全部 |
| `ticker.ts` | 共享动画时钟（多订阅最小间隔聚合） | ticker / TickerHandle |
| `widget.ts` | 前台状态指示器（Agents 条、进度 meta、idle / queued 行） | StatusWidget / **counterParts**（计数词汇单源）等 |
| `card.ts` / `view.ts` | 视图族：卡片积木 + createToolView 声明工厂 | 见各自文件 |
| `compact.ts` | 共享 compact 开关：`globalThis[Symbol.for("@everyx/pi-ui:compact")]` 背书的进程级布尔，`getCompactEnabled()` / `setCompactEnabled()`；pi-compact 唯一写方，消费者只读 | `getCompactEnabled` / `setCompactEnabled` |
| `preview-runtime.ts` | **dev-only** storybook 运行时：主题深加载 hack + 框架 shell 模拟（生产代码禁止导入） | createPreviewRuntime |

无 index 桶文件——按模块深路径导入，树摇友好且职责自明。

### 状态词汇（`WidgetStatus`）

`running`（spinner + 计时） / `idle`（‖ 驻留，**无状态词**；身份 meta 仍可显示） / `queued`（⧗ 等待名额，**无 spinner**、状态词 `queued`） / `finished` 终态三件套 `done` / `failed` / `stopped`（注册即摘除并计入 `done n/total`）。

- **行标题后缀**：`WidgetItem.meta?: string[]`（与卡片 `Header.meta` 同一套身份 meta 词汇）先，live state 后，合并为标题行上单个 muted `(...)` 组，以 ` · ` 分隔；缺省或空段不留分隔符（idle 无身份 meta 时没有括号，`‖` 承担状态）。无 meta 时输出与旧格式逐字节一致：` (42.0s)` / ` (queued)` / ` (failed)` / ` (stopped)` / ` (done)`。
- **宽度与清理**：`width.ts` 的 `fitMetaRow` 是唯一预算处——每段先剥 ANSI/控制序列、折叠空白、trim、丢空段，全程用列宽（`visibleWidth`，模型 id 可能非 ASCII）。后缀 = ` (meta · status)`，括号包装占 3 列、分隔符占 3 列。宽度优先级：安全 > status > meta > 标题余量（`MIN_TITLE=8`）：status 永不截断，放不下就整个丢掉（这是窄终端下无 meta 不再逐字节一致的唯一例外）；meta 按头截断，`metaMax <= 1` 时丢弃，长模型可能盖住 thinking（刻意优先级）；最终拼行仍走 `structRow`，保证标题展平与封顶单点收敛。
- **upsert 合并**：传入的 `meta` 先经 `normalizeMeta` 清理；规范化后非空才替换既有值（并存规范化结果），省略或空/仅 ANSI/控制字符时保留旧值（允许后补与状态翻转时保留）；`rebind` 保留 items 与 meta。

- **`queued` 不是终态**：`statusToResult` 不为它产生结果，所以行会留着、`done`/`failed` 计数不动；它只是「活着但还没开始工作」，排队位置由调用方写进活动行（如 pi-subagent 的 `queued (2 ahead)`）。
- **图标与 meta 组走 `muted`，标题色不变**：`theme.fg("muted", "⧗")` 与整组 `(...)` 是这条行唯一变暗的部分，标题仍用与其它行一致的 `bashMode`——整行变暗会把「在等」和「被折叠/失效」搞混，而标题要一直能读。
- **`start(id, startedAt)`** 专供「排队 → 开跑」：换状态的同时重置计时起点，因为队列里的等待不属于这次运行。

## 折叠语义

折叠永不丢内容：预览预算内显示尾部 + 展开提示（对齐 bash 工具的输出预算）；展开后全量渲染。只有进 LLM context 的文本才做截断（见根 SPEC），用户始终可展开看全部。
