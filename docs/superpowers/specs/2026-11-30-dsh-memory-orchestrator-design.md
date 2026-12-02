# DSH 分层记忆编排插件设计

- 状态：已实施（阶段 0–3 完成，见第 16 节实现记录），待真实会话验收
- 修订：2026-12-01 校正第 7.1 节注入机制（system prompt section 假设已被推翻）、新增第 7.4 节压缩交互分析与第 17 节逐条核对记录
- 日期：2026-11-30
- 目标版本：当前个人安装环境 DSH `0.2.2-rc.5`
- 实施位置：本仓库新增独立子路径插件，不改 DSH 本体
- 本文读者：下一位实施者；阅读本文后无需重新做产品选型，但必须先完成“实现前 API 核验”

## 1. 背景与问题

当前 DSH 通过原生 Hindsight MCP 暴露了存储、召回、反思等工具，但 MCP 只提供能力，不负责：

- 新会话时把稳定偏好与项目上下文自动交给模型；
- 实质任务完成后稳定地提取值得保存的内容；
- 明确要求记住、纠正、忘记时选择正确的作用域与存储；
- 对历史请求保证先检索，对无关请求避免无谓检索；
- 在共享 bank 中约束项目、机器、类型和必要的写入元数据；
- 对重复、过期、失败、超限和并发写入进行确定性处理。

结果是“何时记、何时取”都依赖模型临时判断。Hindsight 的检索质量无法弥补生命周期缺口。

### 已核实的现状

- 公司机 `~/.hindsight/coding-agent.json` 使用自托管服务和固定 bank `coding`。
- 用户在 2026-09-07 已明确选择：多项目共享 bank；知识页手动刷新；日常只用 `retain` / `recall`；默认不调用 `reflect`。这是有意控制成本的决策，不得在实现中擅自推翻。
- 当前 DSH 全局 `AGENTS.md` 规定：明确要求回顾历史时调用 Hindsight `recall`，固定 `budget: "mid"`、`max_tokens: 1024`；关键成果、排障结论、明确决策按需 `retain`；机器事实标注机器名。本机为公司机。
- DSH 已挂载会话持久化和 `dsh-session-query-sqlite`，已有基于会话日志的 FTS5 查询能力，不应再造原始会话数据库。
- 当前仓库已有与凭据静态加密相关的未提交文件；实现记忆功能时必须保留，不得回滚、格式化或混入同一逻辑提交。

## 2. 目标、非目标与反目标

### 目标

1. 稳定、高频、低成本的信息在新会话自动可见，不依赖模型主动召回。
2. 明确要求记住、纠正、忘记时，当轮可靠执行。
3. 实质工作完成后自动进行一次有边界的记忆检查，普通问答零额外模型调用。
4. 历史语义信息可按需检索，原始历史可继续翻读。
5. 保留共享 Hindsight bank，同时默认避免跨项目和跨机器污染。
6. 冷存储不可用时不阻塞正常对话，本地热记忆仍可独立工作。
7. 与现有 WorkBuddy 模型连接器可一起安装、独立启停、独立失败。

### 非目标

- 不实现新的向量库、知识图谱、实体消歧或语义检索引擎。
- 不复制 Hermes / WorkBuddy 的完整 Agent、桌面 UI 或技能系统。
- 不把全部 transcript 自动上传到 Hindsight。
- 不默认启用 `reflect`，不自动创建或刷新知识页 / mental models。
- 不自动学习或修改 Skill；只提示“可复用流程应进入 Skill”，不越权实施。
- 第一阶段不做专用管理 UI；优先通过统一工具和可读文件完成管理。

### 反目标

即使功能形式上完成，出现以下情况仍视为失败：

- 热记忆仍需模型主动 `recall` 才能看到；
- 每个用户回合都无条件调用 LLM 或 Hindsight；
- 长任务为了“记忆整理”追加一个模型可见的新回合；
- 共享 bank 中的其他项目事实无条件进入当前项目；
- 将已有 `AGENTS.md`、Skill、通用公开知识或临时任务状态反复写入记忆；
- 记忆服务失败导致用户回复失败，或谎报写入成功；
- 自动整理时静默删除用户明确写入的规则；
- 为了记记忆，把 DSH 的会话日志改成第二份事实源。

## 3. 方案取舍

### 方案 A：仅强化提示词与标签规范

优点是改动小；缺点是写入、召回、收尾仍然依赖模型自觉，无法保证生命周期，不采用。

### 方案 B：本地 Markdown 完全替代 Hindsight

优点是透明、便宜、容易审查；缺点是语义召回、实体关系和跨工具复用变弱，也会重复建设已有会话索引，不采用。

### 方案 C：DSH 控制生命周期，本地热记忆 + Hindsight 冷记忆（采用）

- 本地热记忆解决“每次都该知道”；
- Hindsight 解决“与当前问题可能相关的历史事实”；
- DSH 原始会话日志解决“当时具体说了什么”；
- Skill 解决“以后此类工作应怎么做”。

选择原因：触发时机由程序保证，内容取舍交给模型；固定成本低，冷调用按需发生；保留已有 Hindsight 投入和用户的手动刷新策略。

## 4. 总体结构与职责

```text
用户输入
  │
  ├─ 明确记住 / 纠正 / 忘记 ─→ memory_update 工具 ─┐
  │                                               │
新 / 恢复 Agent ─→ HotStore 冻结快照 ─→ system prompt │
  │                                               │
实质回合完成 ─→ TurnClassifier ─→ Extractor ─→ Router ┤
  │              （仅必要时调用模型）               │
历史问题 ─→ 历史意图门 ─→ memory_recall / session_search
                                                  │
                       ┌──────────────────────────┴──────────┐
                       │                                       │
                 本地 HotStore                          HindsightAdapter
                 用户 + 项目热记忆                     共享 coding bank
```

职责划分：

- **Lifecycle**：监听创建、恢复、回合完成、压缩、关闭等边界；只编排，不做语义判断。
- **HotStore**：分作用域 Markdown、容量、锁、原子写、快照、用户明确内容的保护。
- **Extractor**：从本轮最小必要上下文产生严格结构化候选，不直接写存储。
- **HistoryGate**：判断是否需要历史信息；无历史依赖时零检索。
- **HindsightAdapter**：插件内部确定性调用 Hindsight；不让主模型“代替插件记得调用 MCP”。
- **SessionHistoryAdapter**：调用 DSH `ctx.sessionQuery`，不读取私有 JSONL 文件格式。
- **Tools**：给主模型少量、清晰、受限的管理和按需检索入口。

## 5. 信息分层与内容政策

| 层 | 典型内容 | 读取 | 写入 |
|---|---|---|---|
| 用户热记忆 | 稳定身份、长期沟通偏好、跨项目硬偏好 | 每个新 / 恢复 Agent 自动注入 | 明确要求；多会话反复出现且高置信的稳定事实 |
| 项目热记忆 | 当前项目长期约束、关键约定、当前有效背景 | 每个当前项目 Agent 自动注入 | 明确要求；高置信项目事实 |
| 机器热记忆 | 跨项目复用且确实因机器而异的环境事实 | 仅当前机器自动注入 | 明确要求；高置信机器事实 |
| Hindsight 冷记忆 | 关键决策及理由、排障结论、重要成果、人物关系、旧偏好历史 | 历史意图触发或主模型按需调用 | 实质回合提取；明确要求 |
| DSH 会话历史 | 原始措辞、具体命令、工具结果、完整上下文 | 搜索后按窗口翻读 | 仍由 DSH 原生日志负责 |
| Skill | 可重复流程、工具方法、SOP | 命中任务时加载 | 本插件不自动写 |
| AGENTS.md | 操作纪律与当前配置指令 | DSH 原生加载 | 本插件不复制、不改写 |

### 应保存

- 用户明确、稳定、可执行的偏好和规则；
- 带项目 / 机器边界的真实环境事实；
- 已验证的排障结论，包含必要条件与验证结果；
- 明确决策及简短理由，而非只记录“选择了 X”；
- 对未来工作有价值的关键成果和未决后续；
- 用户对既有记忆的纠正。

### 不保存

- 普通寒暄、一次性请求、临时 TODO、当前回合进度；
- 原始日志、大段代码、搜索结果、随机临时路径；
- 可从当前代码或公开文档低成本重新获得的常识；
- 已由 AGENTS.md / Skill 表达的内容；
- 密钥、Token、Cookie、完整认证 URL、个人敏感信息；
- 对一次性行为的过度泛化，例如“这次要简洁”推成“永远简洁”。

## 6. 存储与身份设计

### 6.1 热记忆：Markdown 即事实源

采用 Hermes 式、有容量边界的 Markdown，而不是为每条记忆建立 JSON 数据库。模型读取和人工编辑使用同一格式，不另生成第二份 Markdown 投影。条目用短标题 / 列表表达，`## 用户偏好`、`## 项目约定`、`## 排障结论` 等章节承担类型作用；不要求稳定 id、逐条时间戳或来源会话。

作用域由文件位置表达，禁止在全局用户偏好上重复附加项目、机器字段，也不维护会无限增长的 `sourceSessionIds[]`。只有确实需要精确修改或删除时才匹配唯一标题 / 原文；出现多个匹配项则返回候选，不模糊覆盖。`memory_update` 的外部操作 id 只是调用协议标识，不强制落进 Markdown。

自动提取只能整理自动维护的章节；用户显式写入的内容位于受保护章节，除非用户明确纠正或人工编辑，不得改写、废止或删除。首版不为每条记忆引入 `authority/status` 字段。

默认布局如下。用户根目录必须由 DSH 公共 home-path / storage API 确定，不能硬编码某台机器的用户目录：

```text
<dsh-user-memory-root>/               # 全局统一存放
  MEMORY.md                           # 跨项目用户偏好
  machines/<current-machine>/MEMORY.md # 可选；跨项目机器事实
  state/extractions.json              # 提取幂等状态，不是记忆内容

<project-root>/.dsh/memory/
  MEMORY.md                           # 当前项目长期热记忆，项目内保存
```

项目热记忆默认放项目内，原因是：项目事实跟项目一起移动、备份和授权；多仓库不会仅靠一个中央哈希键发生隔离错误；用户可以直接查看和维护。中央存储仅作为“项目目录不可写 / 用户明确选择集中存放”的可选后备，后备键仍使用第 6.2 节的项目身份；首版也可先明确报错而不实现后备，不静默换位置。

项目内保存不等于允许进入版本控制：

- `.dsh/memory/` 默认视为本地私有数据；创建前检查 Git ignore 状态，并在结果或首次初始化提示中清楚告知如何排除；不得未经同意改写用户的 `.gitignore`、`.git/info/exclude` 或提交记忆。
- 插件不自动 `git add` / commit；验收必须确认普通项目状态不会被误认为可安全提交。是否让团队共享某份项目约定是另一项显式决策，应放 `AGENTS.md` 或项目文档，不混入私有记忆。
- 从子目录启动时以第 6.2 节的项目根定位，不在每个 cwd 新建 `.dsh`。
- 项目目录不可写、路径解析失败或存在符号链接越界风险时停止该项目的热写并报告，全局热记忆与冷记忆仍可工作。

来源信息分两类处理：防重复提取只使用独立 `state/extractions.json` 的 `sessionId + turnId + extractionPolicyVersion`，不注入提示词；首版不提供逐条记忆审计，也不在 Markdown 中保存来源会话。若未来确有审计需求，再增加有界独立索引，而不是给条目追加无限数组。

### 6.2 项目身份

- Git 仓库：使用 Git common-dir 定位主仓库根，使 linked worktree 共用主项目的记忆；不能直接把 worktree 私有 git 文件所在目录当记忆目录。
- 非 Git 目录：使用规范化后的绝对工作目录；大小写和尾部分隔符处理遵守 Windows 实际语义。
- 项目内存储不需要给每条记忆重复保存项目 id；集中后备和 Hindsight 冷存储才需要稳定哈希键。
- 同一项目路径不等同于同一机器；机器事实必须另外过滤。
- 不把目录 basename 当作全局唯一身份。
- worktree 需要独立任务记忆是未来扩展；首版共享主项目热记忆，临时进度仍不保存。

### 6.3 并发与安全

- 同一 Markdown 文件采用进程内串行队列；跨进程采用锁文件或 DSH 已有原子写设施。
- 每次修改重新读取最新磁盘状态，不能拿启动时缓存覆盖外部更新。
- 临时文件 + 原子替换；失败时保留原文件并报告。
- UTF-8 无 BOM；无法解码或读取失败时拒绝写回，禁止当成空文件。
- 文本采用精确去重 + 规范化去重；相似条目应要求调用方指定唯一标题 / 原文，不能模糊覆盖。
- 写入热记忆前做提示注入 / 秘密信息扫描；发现疑似秘密时拒绝该条目并明确说明，不把秘密复制进错误日志。
- 首版可以只有本地文件备份和独立提取状态，不做复杂回收站。

### 6.4 容量

初始预算取可调配置，而非散落在代码里的常量：

- 用户热记忆：默认 2200 字符；当前机器记忆包含在总注入预算内，不为它无限扩容；
- 当前项目热记忆：默认 4000 字符（原 3000，项目级约定密度高，实测易触顶）；
- 总注入目标约 1000 tokens 量级；
- 达到 80% 时提醒整理；
- 增长操作超限时返回现有条目和需要释放的容量；
- 支持一个原子批次内“缩短旧条目 + 新增”，只校验最终状态；
- 超过重试次数后放弃整理，不阻塞用户回复；
- 不得静默截断用户记忆，也不得为了腾空间自动删除 `explicit-user`。

## 7. 生命周期规则

### 7.1 新会话与恢复会话

在 Agent 创建 / 恢复（`agent/created` 覆盖两者）时同步或短超时完成：

1. 解析工作目录、项目根、项目身份、机器身份；
2. 构造该 Agent 专属的 `HotStore`（作用域路径与容量由它决定），并注册三个记忆工具；
3. 注入内容标记为背景事实，当前用户输入和实时验证优先；不得把记忆当代码现状证明。

**注入机制已由 `ctx.systemPrompt.section()` 改为 `agent/pre-step` 尾部消息（重要修正）。**

原设计要求通过 Agent 作用域的 `ctx.systemPrompt.section()` 注册有界文本，实测该路径在本机默认预设下**不可用**：`pi` 预设声明了 `complete: true` 的 persona，DSH 组装提示词时会把一个 complete section 当作唯一 section，其余注册的 section 全部丢弃。因此记忆改为在 `agent/pre-step` waterfall 中向当步 `messages` 追加一条 user 角色消息，其 `source` 形如：

```ts
{ kind: 'dsh-memory', form: 'snapshot', sections: [{ name: 'memory:hot', text }] }
```

由此带来的行为差异，实施者必须知道：

- **不是冻结快照，也不是「变了就重发」。** 每步重新读取磁盘，但只有在**模型看不到当前记忆**时才注入：从未注入过，或所有副本都已被压缩从 surface 移除。记忆文件变化本身不触发重发——变更的语境对话里已经有了。详见 7.4.1。
- **不再依赖 `interpolate: false`。** 消息内容不走提示词插值，`{{...}}` 无被解析风险。
- **成本形态改变。** 注入位于对话尾部，前缀缓存仍可复用；每条注入都是常驻消息，直到压缩把它遮蔽或吞掉。因此每次都注入完整快照是设计内的选择，不是遗漏。
- **`MEMORY_SOURCE_KIND` 是承重常量。** 可见性判定靠回捞日志中 `source.kind === 'dsh-memory'` 的消息及其 `seq`，改名会让已写入的消息全部失配，导致下一步误判为「从未注入」并重发全文。

### 7.2 明确要求记住、纠正、更新、忘记

主模型在当前回合调用统一 `memory_update` 工具。工具必须接收：

- 操作：`add | patch | invalidate`；
- 目标作用域：`user | machine | project | cold`；
- 章节、内容、机器名（machine / cold 机器事实适用）；
- 修改热记忆时的唯一标题 / 精确原文；修改冷记忆时按实际 Hindsight 契约提供目标；
- 冷写入需要的简要证据；热记忆不保存来源会话数组。

路由原则：

- 跨项目稳定偏好 → 用户热记忆；
- 跨项目且因机器而异的环境事实 → 当前机器热记忆；
- 当前项目长期约束 → 项目热记忆；
- 历史事件、排障结论、阶段性成果 → Hindsight；
- 可复用流程 → 工具返回“应沉淀为 Skill”，本插件不自动创建；
- 忘记 / 纠正 → 优先定位并废止 / 修改原条目，不能只添加相反事实。

`retain` 的“已接受异步处理”不等于“事实已经可召回”；工具结果要如实区分。

### 7.3 实质回合结束后的自动提取

插件必须确定性地获得“回合完成”通知，再判断是否需要提取。`agent.whenIdle()` 不能当作单个回合结束信号，因为多个输入可能共用一个运行区间。

建议两级：

**A. 免费分类器**

仅以下信号触发候选检查：

- 本轮存在文件修改、实际交付物、明确决策、有效排障或用户明确规则；
- 有成功工具结果与最终成果证据，而不是只有报错；
- 本轮尚未执行过相同提取。

以下直接跳过：普通问答、只有读取 / 搜索、全部失败、用户取消、无实质输出的回合。

**B. 有界提取器**

- 使用 DSH `ctx.llm.stream()` 的公共模型调用服务；路由选择复用当前 Agent 已确认模型或显式辅助模型配置，具体公共 API 在实现前核验。
- 声明独立 auxiliary purpose，避免伪装成普通用户输入。
- 输入只含本轮必要用户消息、最终助手结论和相关工具结果摘要；设置输入 / 输出硬上限。
- 不自动再次把提取器输出投放到主 Agent，不制造新任务回合。
- 输出严格结构化：候选项、作用域、章节、置信、简要证据、修改目标 / supersede 关系；这些是提取器临时协议，不是热记忆逐条持久化字段。
- 无候选是正常结果；提取失败只记录诊断，不阻塞原回复。
- 使用 `sessionId + turnId + extractionPolicyVersion` 作为幂等键，记录 `pending | succeeded | empty | failed`；同键重复通知不重复写。
- 同会话按顺序处理，跨会话可有界并发；全局最多 1 个提取模型调用起步，避免完成时抢占主任务资源。
- 冷写入可异步；提取状态不得把“已提交”写成“已整理完成”。

### 7.4 压缩、关闭与崩溃

原设计假设的“压缩钩子”在本机安装的 DSH 中**不存在可供插件注册的公共事件**。`@deepseek-ai/dsh-compaction-basic` 自行监听 `agent/request`、`agent/pre-step`、`agent/request-error` 并调用 `compactRegion()`，压缩是其内部行为，没有对外广播的 `compaction/*` 插件钩子（`compaction/start`、`compaction/summary`、`compaction/end` 是它自己写入会话日志的事件类型，不是 Cordis 事件）。

因此首版采取更简单的立场，并如实记录为已知边界：

- **不做压缩前补提取。** 压缩与提取相互独立：压缩只影响模型可见历史，不影响热记忆文件，也不影响 `state/extractions.json`。漏提取的回合不会因压缩被补上，也不会因压缩被重复提取（幂等键与日志可见性无关）。
- **不监听关闭 / 压缩钩子。** `agent/disposed` 只清理内存中跟踪表，不做磁盘冲刷——热记忆每次写入都是原子落盘，无需冲刷。
- **崩溃恢复依赖幂等台账，不依赖关闭钩子。** `state/extractions.json` 中遗留在 `pending` / `failed` 的回合会因 `shouldRun()` 的语义在下次通知时重试；这是唯一的恢复机制。
- 若未来需要“压缩前补提取”，须先确认 DSH 提供可注册的公共钩子，不得读取 `dsh-compaction-basic` 私有实现或伪造覆盖。

#### 7.4.1 压缩与记忆去重的交互分析（2026-12-01）

这是当前设计中**唯一需要警惕的结构性风险**，必须先讲清两套数据结构的差别：

- **会话日志是 append-only 的。** `session.snapshotEvents()` 返回完整事件序列，压缩**不删除任何历史事件**。
- **模型可见的是 surface。** `session.surface` 是“能产生 LLM 消息的事件”的有序视图，压缩通过追加一条 `surfaceOp: { op: 'replace', startSeq, endSeq }` 的替换事件，把旧范围从 surface 中**遮蔽**（shadow），并在原位插入一条 `<compacted-summary>` 的 user 消息。

**注入判定改为「可见性优先」，而不是「内容变化」（2026-12-01 修订）。**

早期实现按文本比对：记忆文件一变就重发整份文档。实测本会话 6 次注入累计 19,674 字符，其中 5 次是「只加了一行也要重发全文」。这暴露了判据本身的问题——**记忆变更的语境，模型在对话里已经完整看过**，再发一遍等于花钱告诉它它自己刚做过的事。

现在的判定是：**只有当模型看不到当前记忆时才注入**。两种情况成立：

1. 从未注入过（新会话、恢复会话）；
2. 所有已注入的副本都已离开 surface（压缩遮蔽了它们）。

文件变了但旧副本仍可见 → **不重发**。这正是压缩成为唯一触发点的原因：压缩是记忆「失去可见性」的那一刻，也是它终于值得占 token 的那一刻。

实现要点（`src/memory/plugin.ts`）：

- `seenMemoryMessages()` 从 `snapshotEvents()` 取每条注入消息的 **`seq` 与文本**，不再只取文本；
- `surfacePositions()` 读 `session.surface.nodes`（`SessionSurface` 的公开字段）得到模型当前可见的序号集合；
- `hasVisibleSnapshot()` 判断是否还有副本在 surface 上。**surface 未知时按「可见」处理**——猜「没了」会导致每步重发全文，猜「还在」最多漏一次刷新；
- 无 `seq` 的事件记为 `-1`，永不匹配 surface。

**收益与代价同时列出：**

| | 旧行为（内容比对） | 新行为（可见性优先） |
|---|---|---|
| 会话内记忆小改 | 重发全文（约 3.7K 字符/次） | 不重发 |
| 会话内记忆大改 | 重发全文 | 不重发，等压缩 |
| 压缩后 | 不重发（旧消息还在日志里） | 重发一次完整快照 |
| 模型能否看到最新记忆 | 总是 | 压缩前可能落后于文件 |

代价是**模型在本会话内可能持有过期记忆**。接受它，因为：变更发生时模型就在现场，且注入的 wrapper 已声明“当前用户输入、代码现状和实时验证永远优先”；而压缩后必然重新注入，过期的窗口有明确上界。

**仍然成立的残余风险（无法在插件内消除）：**

- **压缩摘要不保证保留记忆细节。** 记忆是 `user/message`，压缩范围只保护 surface 节点 0 的 `system/message`，所以记忆消息完全可以被遮蔽。遮蔽后模型读到的是压缩模型自由撰写的摘要，细节无保证。缓解只能靠「遮蔽后重新注入」（已实现）或改回真正的前缀 section（`pi` 预设 `complete: true` 封死了这条路）。
- **token 计量对 CJK 系统性偏低。** `ctx.tokenMeter` 固定按每 token 四字符计价；本会话记忆实测 29% 为中文，按 1.5 字符/token 估算真实成本约为启发式的 **2.67 倍**，导致压缩触发比实际更晚。

## 8. 召回规则

### 8.1 自动热注入

- 只注入用户热记忆、当前机器热记忆（如有）和当前项目热记忆；
- 不自动拼接 Hindsight 全库摘要；
- 同一 Agent 内冻结，减少前缀变化；
- 恢复会话同样执行，不假设原进程内存仍在。

### 8.2 明确历史请求的强制门

对于“之前 / 上周 / 上次 / 我们讨论过 / 那个决策 / 原来怎么修”等明确指向缺失历史的信息请求，插件应先走检索，再让主模型回答；不可因为记忆索引为空就断言没有历史。

实现可使用轻量规则 + 有界模型分类，但必须做到：

- 自包含请求不检索；
- 当前上下文已有答案时不重复检索；
- 当前文件、代码、状态问题先验证现状，记忆不能代替验证；
- 门控失败时保持 DSH 原有全局规则：明确要求回顾历史时仍调用 Hindsight `recall`，参数 `mid / 1024`，不可静默跳过。

不要承诺仅靠正则完成自然语言历史识别。第一版可将强制门做成保守规则覆盖常见明确措辞，其他场景保留模型主动工具；用真实失败样本迭代。

### 8.3 冷记忆召回

统一 `memory_recall` 默认参数：

- `budget: "mid"`；
- `max_tokens: 1024`；
- 当前项目 + 当前机器优先；
- 用户全局事实作为明确允许的补充作用域；
- 跨项目默认关闭，调用方需显式 `includeOtherProjects: true`；
- 默认 `reflect` 关闭，工具不提供“顺便深度反思”。

因为 Hindsight 标签匹配通常是集合语义，`scope:user OR project:current` 的组合必须在实现前用真实服务验证。不能把 `tags_match: "all"` 错当作用域并集，也不能先召回全部再宣称服务端已过滤。若单次查询无法安全表达，则分两次有界查询、本地去重、标明各自来源。

结果必须包含条目文本、时间、项目、机器、类型、来源 / id（能取得时），让主模型能判断新旧和适用性。召回为空不表示历史从未发生，可继续 `session_search`。

### 8.4 原始会话搜索

统一 `session_search` 包装 DSH 公共查询服务：

- `searchSessions` 做跨会话发现；
- `searchEvents` 做单会话定位；
- `readEvent` 做有界前后翻读；
- 支持 cwd / 时间 / session 过滤和分页游标；
- 输出有界摘要，不倾倒完整 JSONL；
- FTS5 `unicode61` 是 token / phrase 检索，不是任意中文子串或语义搜索；短中文 query 无结果时可用公共 `filterEvents` 的 literal text 作为有界补充，不私自改索引；
- 权限边界：第一版只服务当前用户自己的本地 Agent，仍需核验工具调用方是否允许读取其他 cwd 的会话；不要默认向子 Agent 开放全历史。

## 9. Hindsight 适配与共存

### 内部适配器

控制层通过独立 adapter 调用 Hindsight HTTP API 或经过验证的 SDK，不通过“提示主模型调用 MCP”实现自动化。要求：

- 现有 API URL / bank 可配置，秘密通过 DSH credentials 或环境变量引用；
- 配置中不得出现真实 token；
- 连接、召回、保留均有超时与明确错误；
- 记录内容、作用域、标签、来源、时间，不记录凭据；
- 默认写入 `coding`，但代码不得把 bank 名硬编码成不可配置常量；
- 所有新冷记忆至少携带 `source:dsh`、`scope:*`、`kind:*`、`machine:*`（机器事实必需）、`project:<stable-id>`（项目事实必需）、`session:<id>`（可取得时）。

### 现有 MCP

过渡阶段允许原生 MCP 保留，便于对照和其他客户端使用。稳定后的 DSH 推荐只向主模型暴露本插件的统一工具，避免原生 `retain/recall` 与统一工具重复决策。

不要全局禁用 MCP 来“解决”重复：它可能仍服务其他场景。若需要 DSH Agent 级限制，核验并使用 `agent.ctx` 的工具限制能力，仅对本插件管理的 Agent 生效。

### 故障降级

- Hindsight 不可用：热记忆、session search、显式本地写入照常；冷操作返回明确降级信息；
- 本地热存储不可用：不得假装注入成功，记录诊断并允许普通对话继续；
- 提取模型不可用：跳过自动提取，不影响原答案；
- 历史检索无结果：不编造，不用“没有记忆”证明“没有发生”。

## 10. 建议模型工具面

第一版只暴露三个主工具，参数在执行前用公共 schema 能力核验：

### `memory_update`

- 用于明确新增、纠正、废止；
- 所有修改同一目标的操作尽量单批原子执行；
- 返回作用域、状态、修改目标、容量；不回显秘密，不谎称异步冷写已生效。

### `memory_recall`

- 用于按需查稳定事实、决策、经验、成果；
- 默认限定当前项目和用户全局；
- 参数保留 query、时间、类型、跨项目开关和有界预算。

### `session_search`

- 用于发现原始历史会话并翻读局部窗口；
- 与 `memory_recall` 的描述清楚区分“提炼事实”与“历史原文”。

工具描述写行为与使用场景，不写内部类名。避免再把 34 个原生 Hindsight 工具无差别塞给主模型。

## 11. 仓库集成与解耦边界

### 采用同包、同仓、独立子路径插件

当前个人使用阶段不引入 monorepo，不另建仓库，不把功能直接塞进模型连接器入口。

建议结构（具体构建可按现有 tsdown 约定调整）：

```text
src/
  ...现有 WorkBuddy 连接器代码
  memory/
    index.ts                 # 仅插件装配
    config.ts
    lifecycle.ts
    hot-store.ts
    project-identity.ts
    extraction.ts
    history-gate.ts
    hindsight-adapter.ts
    session-history.ts
    tools.ts
    types.ts
tests/
  memory/
docs/
  superpowers/specs/2026-11-30-dsh-memory-orchestrator-design.md
```

要求：

- 新增 `dsh-workbuddy-connect/memory` export 和构建入口；
- `cordis.patch.yml` 分别注册 `llm-workbuddy` 与 `memory-orchestrator`；
- 两个插件行可独立启停；记忆插件故障不能阻止模型提供方注册；
- `src/memory/**` 禁止 import 原 WorkBuddy 登录、凭据、上游模型、探活和 Client UI 模块；
- 不依赖 WorkBuddy 安装，也不要求用户拥有 WorkBuddy；
- 新依赖只放实际需要的包；优先 DSH 公共能力；
- 原包版本暂时一起递增，接受个人使用下的发布耦合；
- 当仓库出现更多独立插件或外部发布诉求时，再演化为 pnpm workspace `packages/*`，本版不过度设计。

### 配置默认值

建议：

```ts
{
  enabled: true,
  hotMemoryEnabled: true,
  coldMemoryEnabled: false,       // 未配置 Hindsight 时不上传
  autoExtractionEnabled: true,    // 仅本地热存储；冷写还需 coldMemoryEnabled
  autoRecallEnabled: true,
  userCharLimit: 2200,           // 用户 + 当前机器内容受统一总注入预算约束
  projectCharLimit: 4000,
  projectMemoryLocation: 'project', // 默认项目内；central 为显式可选后备
  recallBudget: 'mid',
  recallMaxTokens: 1024,
  reflectEnabled: false,
  bankId: undefined,              // 用户配置后才启用冷存储
  hindsightUrl: undefined,
  // token 只能引用环境变量 / credentials，不写配置明文
}
```

现有个人安装可通过用户 patch 显式开启现有 Hindsight；不得让其他现有用户升级后因默认值而向远端发送会话内容。

## 12. 实现前 API 核验（不可跳过）

以下事实已经由当前安装文档确认：

- `agent/created`、`agent/pre-step`、`agent/turn-stopping`、`agent/disposed` 等事件存在；
- `agent.ctx` 提供 Agent 作用域注册；
- `ctx.systemPrompt.section()` 是增加系统提示文本的正式接口；
- `agent.inject()` 是可记录到日志的模型上下文入口，但不会主动唤醒 Agent；
- `ctx.sessionQuery.searchSessions/searchEvents/readEvent/filterEvents` 是公共历史查询接口；
- `ctx.llm.stream()` 是调用模型的公共路径；DSH 会话日志是唯一事实源；
- 不应新增未知 Session 事件，不应使用保留给 DSH 实验包的 `appendPluginRecord()`；
- 插件自由状态应放公共 storage / projection 机制或自有存储，不污染会话事实日志。

开始写业务代码前，实施者必须阅读当前安装对应包的源码 / 类型，并确定：

1. 实际 `turn/end` 事件签名、turn id、结束原因及事件可见作用域；取消、失败、压缩如何表示；
2. `agent/created` 中获取 `Agent`、Session、cwd、Agent context 的准确方法；
3. 回合切片使用 `turnBoundaryOf(session)` 还是 projection，如何只取本轮必要内容；
4. system prompt section 的注册、更新、冻结和首次渲染时机；
5. 工具注册 API、schema 定义和结果格式；不要模仿私有 MCP 包装器；
6. `ctx.llm.stream()` 的 auxiliary purpose、模型路由、BlockAssembler 和错误处理准确用法；
7. 当前 storage / config / credentials 的公共接口与插件生命周期清理；
8. Hindsight 当前服务实际 HTTP 契约，先以只读请求和小范围测试验证字段，不能凭 MCP 名称推断 REST 路径。

若某接口在当前版本没有稳定公共替代，停止该子功能并报告，不通过修改 app.asar、读取私有实现路径或伪造结果绕过。

## 13. 测试策略与验收

本功能涉及业务逻辑、数据层、生命周期和幂等，采用 TDD：先写失败测试再实现。沿用仓库 Vitest，不引入新测试框架。构建、类型检查、相关测试都要实际运行，不能以阅读代替验证。

### 单元 / 契约测试

- 用户 / 项目 / 机器作用域路由；全局偏好不附带项目、机器或来源会话字段；
- Markdown 读写、章节保护、唯一目标匹配；项目内布局不生成 JSON 事实库或来源会话数组；
- Git 主仓库与 worktree 身份一致，非 Git 路径稳定；
- 项目根定位、子目录启动、不可写项目、Git 未忽略提示与禁止自动提交；
- 原子写、读取失败不覆盖、重复写、并发写；
- 容量、原子批次、显式用户条目保护、更正与废止；
- 免费分类器跳过闲聊，实质任务只入队一次；
- 相同 `session + turn + policy` 重试不重复写；
- 提取失败、Hindsight 失败不传播为原回合失败；
- 冷查询作用域与 `mid / 1024` 参数正确；
- session search 的结果、翻读与分页有界；
- 秘密 / 注入样本被拒绝，日志不泄露秘密；
- 冷功能默认关闭，不因缺少 Hindsight 配置影响原模型插件；
- 两插件独立启停，记忆模块异常不阻断 `llm-workbuddy`。

### 真实验收

至少使用两个不同项目目录和两个新 DSH 会话，不依赖同会话残留上下文：

1. 会话 A 明确要求记住唯一偏好后，会话 B 未提示“请查记忆”也能通过热注入使用；
2. 项目 A 的项目事实在项目 B 默认不可见，用户全局偏好仍可见；项目 A 从子目录和 linked worktree 启动仍能读取主项目热记忆；
3. 明确要求回顾一个 Hindsight 中独有的事实，实际发生 `recall(mid, 1024)`，答案使用正确来源；
4. 一个冷事实无结果时，可通过 session search 找到原始对话并翻读；
5. 实质任务结束只提取一次，普通问答没有额外模型调用；
6. 更正与忘记在下个 Agent 生命周期确实生效；
7. Hindsight 停止或超时后，用户对话、热记忆和本地历史仍工作，限制被如实报告；
8. 全程未自动 `reflect`、未刷新知识页、未上传完整 transcript、未写秘密；
9. 未启用冷存储的新环境没有网络记忆写入；
10. 现有 WorkBuddy 模型选择 / 调用回归正常。

保留测试输出、真实检索参数与结果作为交付证据。UI 未实现不视为缺陷，但不要声称有管理界面。

## 14. 分阶段交付

### 阶段 0：API 核验与测试骨架

完成第 12 节，建立最小插件入口和独立启停验证。任何关键公共 API 不成立时先报告，不继续堆实现。

### 阶段 1：本地热记忆 + 显式更新

完成 Markdown HotStore、项目内目录与项目身份、自动注入、`memory_update`、容量和纠错保护。先证明“新会话不靠 recall 也记得”。

### 阶段 2：Hindsight 冷召回 + DSH 历史检索

完成 adapter、`memory_recall`、`session_search`、共享 bank 作用域过滤及故障降级。保留现有手动知识页与禁用 reflect 的策略。

### 阶段 3：实质回合自动提取

完成回合分类、最小上下文提取、路由、幂等、异步与失败恢复。默认不上传完整会话，不追加主 Agent 回合。

### 阶段 4：真实验收与收口

执行全量针对性测试和双项目、双会话验收；再决定是否在 DSH 中收窄原生 Hindsight 工具。管理 UI、自动 Skill 学习、复杂遗忘策略不进入本次交付。

## 15. 参考资料

设计时已查阅：

- 本机 WorkBuddy：`resources/app.asar.unpacked/resources/plugins/workbuddy-builtin/prompt-common/fragments/workbuddy-memory-system.md`、`workspace-project-memory.md`、`cloud-memory-platform-system.md`。
- WorkBuddy 官方记忆文档：https://www.workbuddy.cn/docs/workbuddy/From-Beginner-to-Expert-Guide/Function-Description/Memory
- Hermes 源码：`tools/memory_tool.py`、`tools/memory_tool_store.py`：https://github.com/NousResearch/hermes-agent
- Hermes 内置记忆与外部 Provider：https://hermes-agent.nousresearch.com/docs/user-guide/features/memory 、https://hermes-agent.nousresearch.com/docs/user-guide/features/memory-providers
- Hindsight Hermes 集成：https://hindsight.vectorize.io/sdks/integrations/hermes
- 当前 DSH 安装：`dsh/docs/user/guide/mcp-memory.zh.md`，以及 `dsh-agent`、`dsh-system-prompt`、`dsh-session`、`dsh-session-query`、`dsh-session-query-sqlite`、`dsh-llm` 的随包 README。

## 16. 实现记录（2026-11-30）

阶段 0–3 已实现，阶段 4 的真实双会话验收仍待执行。本节只记录实施中**改变设计的事实**，避免下一位读者相信已被证伪的假设。

### 已核实的公共 API（与设计一致）

- `ctx.agents`、`Agent.ctx`、`agent.session.header.cwd`、`agent.model.current()` 均可用；
- `ctx.systemPrompt.section()` 接受 `{ name, order, text, interpolate }`，第一方占用 0–10200，记忆段取 10300；
- `agent/created` 覆盖创建与恢复；`agent/disposed` 在 Agent 作用域内可监听；
- `agent/turn-stopping` 提供 `{ agent, turn, signal }`，是回合收尾的正式钩子；
- `ctx.tools.register(defineTool({...}))`，`defineTool` 要求声明 `output.schema` 与 `render`；
- `ctx.llm.stream()` 接受 `{ provider, model, system, messages, maxTokens, purpose, signal }`，增量块为 `text-delta`；
- `@deepseek-ai/dsh-atomic-write` 提供 `writeFileAtomic` 与 `withFileLock`，已用于热记忆写入。

### 被真实服务证伪的设计假设（重要）

1. **`tags_match: "any"` 会返回未打标签的记忆。** 实测：带 `tags=["scope:user"]` 且 `match=any` 返回 5 条全部未命中的条目；改成 `all_strict` 才是真正的过滤。**热记忆作用域过滤必须用 `all_strict`。**
2. **`tags` + `all_strict` 是 AND，无法表达“用户偏好 OR 当前项目”。** 实测正确写法是 `tag_groups: [{ or: [{tags:[...],match:"all_strict"}, ...] }]`。适配器已按此实现。
3. **写入端点不是 `knowledge-banks/{bank}/ingest`（该路径对记忆 bank 返回 404），而是 `POST /v1/default/banks/{bank}/memories`**，条目字段是 `content` 而非 `text`。原设计中的“knowledge ingest”假设已被推翻。
4. **`POST` 端点本身不返回事实是否已可召回。** `async: true` 只表示已入队；实测提交后约 15 秒才可召回。工具与适配器的措辞必须保持“已提交 ≠ 可召回”。

### 实现结构（与设计的差异）

```text
src/memory/
  index.ts              # 子路径导出 dsh-workbuddy-connect/memory
  plugin.ts             # Cordis 行、热注入、回合钩子装配
  document.ts           # Markdown 解析/编辑，章节保护
  hot-store.ts          # 作用域路径、锁、原子写、容量
  project-identity.ts   # 项目根、worktree、Git 忽略检测
  tools.ts              # memory_update / memory_recall / session_search
  hindsight-adapter.ts  # 真实 REST 契约与 tag_groups 过滤
  session-history.ts    # 包装 ctx.sessionQuery，有界窗口
  extraction.ts         # 免费分类器、幂等台账、有界提取
  llm-extractor.ts      # 接 ctx.llm.stream() 的辅助调用
scripts/
  memory-integration-probe.mjs  # 构建产物装配验证
  memory-live-probe.mjs         # 真实服务只读验收
  memory-e2e-probe.mjs          # 真实写入 + 跨项目隔离验收
```

热记忆路径按最终设计落地：`<project>/.dsh/memory/MEMORY.md` 与 `<DSH_HOME>/memory/MEMORY.md`、`<DSH_HOME>/memory/machines/<机器>/MEMORY.md`。实施中发现并修正过一次 `userRoot` 被重复拼接 `memory` 的缺陷，已由集成探针捕获。

### 已验证

- 1004 项 Vitest 通过（含 94 项记忆测试）；
- 构建产出 `lib/memory/index.js`；
- 构建产物集成探针：`agent/created` 注册 1 个 `interpolate: false` 的提示词段与 3 个工具；项目记忆不外泄到用户记忆；未配置冷记忆时返回 `rejected` 而非假装成功；
- 真实服务只读探针：同一查询下真实标签命中 5 条、作用域过滤命中 0 条，证明过滤生效；
- 真实写入端到端探针：项目 A/B 各自只能召回自己的事实，无关项目召回 0 条；探针数据已删除。

### 仍未完成（必须如实告知）

- **真实 DSH 双会话验收未做**：profile 中安装的是本包的拷贝，更新它会影响用户当前运行实例，需用户同意后再执行；
- ~~**自动提取的模型调用尚未在真实会话中跑通**~~ —— **已于 2026-12-01 证实跑通**：本机 `~/.dsh/memory/state/extractions.json` 累计 52 条记录（42 `succeeded` / 10 `empty`），其中 35 个回合实际写入候选共 67 条，三份热记忆文件均有内容。`collectTurn` 改读 `session.snapshotEvents()` 的路径有效；
- `tsconfig` 中仍有 2 个既有类型错误（`tests/issue-116-projection-context.spec.ts`），本次未触碰该文件；
- 未 commit。

## 17. 逐条核对记录（2026-12-01）

本节记录对第 1–16 节论断的一次实际代码核对，只列**与文档不符**或**文档未覆盖**的项。核对对象为本仓库 `src/memory/**` 与 DSH `0.2.2-rc.5` 安装包。

### 已作废的文档论断

| 原文位置 | 论断 | 实际 |
|---|---|---|
| 第 4 节结构图、7.1 | 新 / 恢复 Agent → HotStore 冻结快照 → system prompt | 已改为 `agent/pre-step` 尾部消息，逐 step 重读磁盘。见修订后的 7.1。 |
| 7.1 第 4 条 | 同一 Agent 生命周期内使用冻结快照，本回合写入下个生命周期生效 | 作废。当步即可生效，`memory_update` 返回文案“新内容在下一个会话或恢复的 Agent 生效”与实现不符，属待修文案缺陷。 |
| 7.4 | “在上下文压缩前，只补处理已经完成但尚未提取的回合” | 作废。DSH 无公共压缩钩子，见修订后的 7.4。 |
| 第 6.1 节 | “自动提取只能整理自动维护的章节；用户显式写入的内容位于受保护章节” | **未实现。** `AGENT_SECTION`、`classifySection`、`protectedSections`、`visibleText({onlyWritable})`、`supersedeEntry` 在 `document.ts` 定义并导出，但生产链路无任何调用点。工具与提取器都能改写任意章节。 |

### 文档未覆盖的实现事实

1. **`memory_update` 的 `machine` 参数对热记忆无效。** `args.machine` 只进入 cold 分支；热记忆文件名来自 `HotStore.machine`（`DSH_MACHINE_NAME` 或主机名）。工具描述中“scope=machine … 必须给 machine”是误导，实际传了也会被忽略。
2. **自动提取不能 `invalidate`。** `applyCandidate()` 只会产生 `add` 或 `patch`，删除只能由模型的 `memory_update` 触发。写错的事实不会自动清理。
3. **`patch` 的命中依赖 `supersedes` 字面匹配。** `locateEntry()` 要求与现有条目规范化文本全等或为其唯一前缀；提取器填错即抛错，该候选被 `logger.warn` 记下后**静默丢弃**，纠正不会发生，反而可能在下一轮以新条目形式重复追加。
4. **超限是报错而非淘汰。** `#writeLocked()` 在 `length > limit` 时抛 `memory limit exceeded`，不自动清理旧条目。工具侧用户可见；抽取侧静默丢弃。记忆只会写满，不会自我轮换。
5. **冷记忆自动写入缺少元数据。** 提取路径写 cold 时 `kind` 缺省为 `note`、`evidence` 恒为空；`project` 标签只在 scope 为 project 时附加。
6. **`retain` 的异步语义已被如实描述。** 适配器返回“已提交 ≠ 可召回”，与第 16 节实测一致，无需修正。

### 建议的后续改动（未实施）

- 修 `tools.ts` 中过时的生效时语文案；
- 决定章节保护是接线还是删除死代码（当前导出给外部使用，属半成品状态）；
- 为 `memory_update` 补上“本次会话已注入版本”的回执，让模型能判断是否需当场重述；
- 在 `state/extractions.json` 层面观察候选丢弃率，作为记忆质量的长期指标。

## 18. `session_search` 下线记录（2026-12-01）

第 10 节设计的三个主工具，现在只向模型注册两个。`session_search` **暂停注册**，实现代码保留。

### 实测依据

以下结论来自本机 DSH `0.2.2-rc.5` 的实测，不是文档推断：

1. **关键词分支完全不可用。** `session-query-sqlite` 的 base 配置是 `openAt: never`（`dsh-base/cordis.patch.yml`），`searchSessions` / `searchEvents` 在任何请求规范化之前就抛 `SESSION_QUERY_SEARCH_DISABLED`。实测工具调用即返回该错误。
2. **即使开启，中文也搜不到。** `unicode61` 把「两个标点之间的整段中文」当作**一个 token**，用 SQLite FTS5 直接验证：单字、双字词、四字词、短语子串全部 0 命中；只有提交完整整句才命中。英文标识符（`systemPrompt`、`sh000832`）正常。
3. **官方否决的 trigram 反而是中文最优解。** 同样实测：trigram 对 3 字及以上中文是真正的子串匹配（`回测时`、`严格复现`、`记忆插件` 全命中），2 字词仍不命中；英文大小写不敏感子串。README 否决它的理由是「索引体积与双字符 token 支持」，未考虑中文主要场景。
4. **语义召回已经覆盖同一意图且中文更好。** 同一中文查询经 Hindsight `recall` 一次命中正确事实（`final: 1.04`）。字面检索在中文任务上劣于语义检索。
5. **`aroundSeq` 参数是空的。** 工具声明了它，`SessionHistoryAdapter.read()` 却没有 `seq` 入参，只能锚定到会话最新事件。声明与行为不符。
6. **拿不到 session id。** 当前会话可用 `DSH_SESSION_ID` 环境变量；历史会话只能靠目录名枚举。`listSessions()` 服务支持但适配器从未调用。

### 判定

一个答不了自己宣传问题的工具，比没有这个工具更糟：模型会反复撞一条死路。因此**不注册**，而不是保留一个半坏的入口。

### 恢复条件

满足任一即可在 `registerMemoryTools` 追加一行 `deps.registerTool(sessionSearchTool(deps))` 恢复：

- DSH 提供能正确切分中文的 tokenizer（trigram 或等价方案），且全文搜索在某层 patch 中开启；
- 或插件改用 `filterEvents()` 的字面子串扫描作为中文补充路径（见第 8.4 节）。

代码位置：`src/memory/tools.ts` 的 `sessionSearchTool` 与 `registerMemoryTools` 的文档注释记录了原因与恢复方法；`HistoryPort` 仍保留在 `ToolDeps` 上，`SessionHistoryAdapter` 与其 7 项测试仍在，未删除。
