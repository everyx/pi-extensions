# pi-status-line 设计

## Why：Pi Native 状态栏扩展

pi 的 footer（`Footer` 组件，`render(width): string[]`）内置拼
`model / branch / cost / extensionStatuses`。官方扩展点：

- `ctx.ui.setStatus(key, text)` —— 往 `extensionStatuses: Map` 加一段文本，
  由默认 Footer 自动拼到右侧，多扩展共存空格分隔（Pi Native）。
- `ctx.ui.setFooter(factory)` —— 整行接管（重排版）。

本包采用 **`setFooter` 整行接管**：将 TPS/TTFT 插进 `statsLeft`（`↓` 右侧），与 token 统计同行，单空格 `join(" ")` 与官方一致。

后续 footer 优化（`context%` / `cost` / `branch` 增强等）同属此包，
`pi-status-line` 作为通用 footer 扩展集合，不为单一指标锁死包名。

## Module 清单

| module | 职责 | 接口 |
| --- | --- | --- |
| `tps.ts` | 纯计算：累计 token 估算、TPS/TTFT 格式化 | `estimateTokens` / `TurnMetrics` |
| `index.ts` | 扩展入口：`setFooter` 定制 footer + turn/message 驱动 metrics | 默认导出 extension 工厂 |

- `tps.ts` 无 pi 依赖，接口即测试面。`TurnMetrics` 封装单 turn 状态
  （`turnStartMs / firstTokenMs / totalChars / totalCjkChars`），
  暴露 `ttftMs / liveTps / averageTps` 派生值。
- 指标定义对齐业界（见下）：分子 `output+reasoning`
  （CJK/Kana/Hangul 字≈1 token、其他≈/4，**累计字符一次性取整**——逐 delta
  `ceil` 会系统性虚高，实测 token 对齐流 +40%、逐字流 +284%），
  分母**首 token → now/end 全程墙钟**（Vercel AI SDK `outputTokensPerSecond` /
  MLPerf ITL 同口径；生成内卡顿计入，TTFT 单列排除）；
  终值优先 provider 精确 `usage.output`，无则回退估算。
- **live = 运行平均**（终值的中间表述），不是瞬时速率——chunk 时序是传输工件，
  “瞬时”在客户端不可观测；运行平均单调收敛到终值，仅一次估算→精确跳变。
- **工具等待天然排除**：pi 的 `turn_start` 每次生成段都发一次（agent-core
  agent-loop 实证），工具执行落在 turn 之间，无需显式暂停计时。
- **但 `message_end` 不止一种**：pi 对**工具结果**同样发 `message_start`/`message_end`
  （`emitToolResultMessage`），而那一刻时钟已经在工具跑完之后。若不辨角色就用现在
  的时间重算，本轮 token 会被工具时长除一遍——40 T/s 的数字瞬间变成 0.4 T/s，
  而且一直挂在脚注上直到下一个 delta。所以只有 `role === "assistant"` 的
  `message_end` 才结算，结算后立刻 `clear()` 本轮状态。
- TTFT 单列（`turn_start → firstToken`，会话平均）。

## 行为

```
turn_start ──► 记录 t0（TTFT 起点）；显示值保持到新一轮第一个 token 到来才覆盖
message_update (text/thinking delta) ──► 只累计字符（不逐 delta 估算）；冻结直播 TPS = 运行平均（估算分子 / 首token→now 全程墙钟），requestRender
message_end (仅 role=assistant) ──► 终值冻结：provider 精确 usage.output（无则回退估算） / 首token→末token 墙钟；随后 clear() 本轮状态（工具结果的 message_end 一律忽略）
footer render 只读缓存文本，永不以渲染时刻 Date.now() 重算——输入触发的重渲染会让 total/elapsed 分母膨胀、数字边打字边掉
turn_end 之后持久化保留（等下一轮第一个 token 再覆盖），仅 session_shutdown 清空
```

`extractDelta` 取 `assistantMessageEvent.delta`（`text_delta` / `thinking_delta` 均计入分子，对齐业界 output+reasoning）。

## footer 汇总口径

`↑↓R W $` 是**本会话全量条目**的加总，与 pi 内置 footer 同源——条目分类、
CH 规则、五个字段（input/output/cacheRead/cacheWrite/cost.total）逐条对齐
`pi-coding-agent@1.8.0` 的 `dist/modes/interactive/components/footer.js:getSessionStats`
与 `dist/core/usage-totals.js`。内置 footer 认四类条目：

| 条目 | 编码 | 说明 |
|---|---|---|
| `type:"usage"` | 计入五项；**不改 CH** | 记进本会话的花费（`pi.appendUsage`：子代理的运行、别的扩展）。pi 自己的 `kind:"cache_warm"` 也走这条，但它**不触发** `₊`——见下 |
| `message` 且 `role==="assistant"` | 计入五项；并**更新 CH** | 本会话自己的调用，唯一的 CH 来源 |
| `message` 且 `role==="toolResult"` 且有 `usage` | 计入五项 | 工具/摘要类调用的花费 |
| `compaction` / `branch_summary` 且有 `usage` | 计入五项 | 压缩与分支摘要的花费 |

**CH（缓存命中率）**：只从 assistant 消息取，取**最后一条**那条——
`pt = input + cacheRead + cacheWrite`，`pt > 0 ? cacheRead/pt*100 : undefined`。
`pt === 0` 时**清空这一格**，而不是保留上一条的值：一个没有 prompt token 的
prompt 没有复用率可报，留着旧值是在报一个不存在的数。显示还有一道门：
`cacheRead > 0 || cacheWrite > 0` 才印这一格（与 pi 同一道门），所以「没有任何
缓存读写」时它本来也不出现。`type:"usage"` 条目
不参与 CH——它描述另一个会话的复用率，混进来这个数就描述不了任何东西。

**标记 `₊`**（U+208A 下标加号）：本次汇总**含至少一条 `type:"usage"` 条目、
且其 `kind` 不是 `cache_warm`** 时，`↑ ↓ R W $` 各在数值后追加一个；否则不加。
含义是「这个数里有一部分不是本对话花的，是别人记进来的」。

`cache_warm` 是唯一的例外，而且必须例外：pi 的缓存预热默认开启（`cacheWarming`
默认 `idle`），它同样写 `type:"usage"`——不排除的话，任何开了 prompt 缓存的普通
会话都会常亮 `₊`，标记就不再报告任何东西。pi 自己也把两者分开处理（缓存预热在
转录里单独提示）。
**TPS / TTFT / CH / context% 不加**：它们是本会话自己的测量值，不是跨会话加总
（刻意弱化，不逐个污染）。
已知渲染风险：U+208A 是 Unicode East-Asian-Ambiguous 宽度，个别 CJK 字体会
把它画成 2 格，右对齐的 model 名随之错位——改 `index.ts` 的 `AGG_SUFFIX`
一个常量即可（换成普通字符或去掉）。

TPS/TTFT 由 turn 级状态（`tps.ts`）算出，不是条目汇总的产物——它们本来就不参与
这个口径，也就无从被 `₊` 标记。

不自己触发重渲染：pi 在 `entry_appended` 收到 `type:"usage"` 时会 `requestRender()`。

**footer 缓存与内置 footer 对齐**：内置 footer 本来就缓存整份扫描
（`1.8.0 footer.js:getSessionStats`，键为 session + sessionId + leafId +
entryCount + limitsModel，逐字段 `===`）——每击一次键重渲染只读缓存。我们的缓存是它的
镜像并多带它没有的两项状态（本包独有的汇总之外，还有 sessionName 与合并到 ctxUsage
的一次求值），键为 `{sessionManager, sessionId, leafId, entryCount, selected model,
routedRef}`，全部按引用比较、永不 stringify：model 是个对象，拼进字符串只会得到
`[object Object]` 式的假键。

虚拟模型（`api === "pi-virtual"`）的 context window 不在它自己身上，而在它路由到的
物理模型身上，所以键里要多一个指纹 `routedRef`：miss 时从投影条目里捕获最近一次
成功响应的 provider/model（`context_edit` 把某条响应 `replacement: null` 掉之后它就
不再算数——与 pi 的 `findLatestResponse` + 投影语义一致），再用 `modelRegistry.find`
把它解析成物理模型引用存进键。命中判定每帧重新解析这一次引用比对：注册表换了新的
物理模型对象（models.json 组合出的模型每次 `find` 都是新引用）就 miss——这正是内置
footer 在同类宿主上的行为（`limitsModel ===` 永远不成立），我们退化到与它一致，而不是
更差。捕获只在五字段 miss 时发生：注册表换引用只 miss、不重新捕获（捕获身份没变，
变的只是它的物理解析），每次渲染至多一次 `find`。

身份语义与内置一致：就地修改某个 model/entry 对象不使缓存失效，换引用才失效。
分支切换移动的是 leaf 指针（`getEntries()` 返回整份日志），所以 leafId 进键才能让
分支切换触发重算，哪怕条目数没变。流式生成期间的半截 assistant 不进
`agent.state.messages`（pi 只把它放 `streamingMessage`，`message_end` 才 push），故
routed 身份只在条目 append 边界变化，缓存无需按空闲状态绕行。

宿主缺失接口时逐级降级：

| 缺失 | 降级 | 影响 |
|---|---|---|
| `getEntryCount`（不在 `ReadonlySessionManager` 的 Pick 类型里、运行时 1.8+ 有） | 每帧取条目数组，用其长度作 entryCount 并复用同一数组求汇总 | 只影响成本 |
| `getLeafId` | leafId 恒 `""` | leaf 移动在别的键字段变动前不可见（已知限制，测试钉住） |
| `getSessionName` / `getContextUsage` | 恒 `null` / `undefined`（context 格回落到 model 的窗口） | 只影响显示 |
| `modelRegistry.find`（虚拟模型） | ctxUsage 无指纹可守，每帧实时读取；汇总与 sessionName 仍走缓存 | 只影响成本 |
| `buildContextEntries`（不存在、抛错或返回非数组） | `getBranch()`（当前 leaf 路径）→ 已取条目（整份日志，最后手段） | 影响正确性：整份日志可能含离支/pre-compaction 条目，指纹到错误的物理模型，故只作兜底；返回非数组同样落到下一级，而返回空但合法的投影不降级（捕获不到就 captures none，不回退到 pre-compaction 模型） |

捕获在任何一级都走同一条规则：跳过 error/aborted 响应与被 `context_edit` null 掉的响应。

**仍与 pi 不同的两处**（都不是本次引入，且扩展侧目前没有对应接口）：

- `$` 一格：pi 是 `if (cost || usingSubscription)`，订阅制模型还会后缀 ` (sub)`；
  我们只有 `if (cost)`，也不加 `(sub)`。`ExtensionContext` 上没有
  `isUsingSubscription`，我们拿不到那个开关，于是订阅会话会显示一个看起来像实付的金额。
- `" (auto)"`：pi 只在 `autoCompactEnabled` 时追加；我们常显。上下文里同样没有这个开关。

两者都是「pi 有、我们只能猜」的信息，硬编码等于报一个未经验证的状态，所以选择不报。

## 测试

`estimateTokens` 边界（含 CJK 权重）/ `TurnMetrics` 的 TTFT、防抖、
运行平均、卡顿计入、一次性取整防虚高、精确分子优先与回退。
footer 口径用假 footer 渲染真文本断言（`test/fake-footer.ts`）：四类条目各自计入、
CH 取最后一条 / `pt=0` 清空 / 被 `type:"usage"` 拉不走、`₊` 只落在 `↑↓R W $`、
追加 `type:"usage"` 条目后下一帧即生效。
缓存键与降级矩阵由 `footer-cache.test.ts` 钉住（warm→snapshot→delta 协议：
命中零扫描、虚拟模型的 `find`/捕获次数、缺失接口的降级行为）。
扩展接线属 pi 事件面，靠单测 TurnMetrics 覆盖核心逻辑 + 人工 TUI 冒烟
（`pi` 运行中观察 footer）。

