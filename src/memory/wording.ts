/**
 * The distillation rules for everything the model writes into memory.
 *
 * Two destinations carry prose: a journal entry and a hot memory entry. Both are
 * read later by someone scanning, not by someone studying, and both are bounded
 * — the journal by a per-entry cap, the hot store by a hard character budget
 * that refuses an over-limit batch outright. The rules that make text survive
 * that reading are the same for both, so they live here once.
 *
 * The block is rendered in exactly one place: the `【日志和记忆提炼规则】` section
 * of the injected pre-step message. Tool descriptions describe *mechanism* —
 * parameters, action semantics, failure modes — and stay out of composition
 * advice, because a model reads its tool schema on every step and paying for the
 * same paragraph twice is the one duplication it cannot skip. When the rules
 * lived in the `memory_journal` description instead, the injected checklist had
 * to point at it, which is exactly the indirection that produced two copies
 * drifting apart (one asked for "about 300 characters", the other "40 if you
 * can").
 *
 * Each rule survives compression of this file itself: drop the reason a later
 * editor would need and the rule quietly becomes a suggestion, so the "why" is
 * in the module doc rather than in every line.
 *
 * @module memory/wording
 */

/**
 * Compression rules, applied to anything the model writes into memory.
 *
 * Order matters: the reader's eye comes first (what the text is for), the
 * banned contents second (the biggest source of bulk), then the word-level
 * edits. A model that reads the first rule already writes shorter notes.
 */
export const DENSITY_RULES: readonly string[] = [
  '三个月后被人扫一眼就要看懂，不是存档：写结论，不写过程。',
  '不写：改动的完整清单、提交号、测试数字、证据路径、命令清单、原始输出——那些都在 git 和你的回复里。',
  '删掉“了/已经/本次/目前”这类只表示时态或过渡的字；not/never/only/except 这类否定和限定一个都不能删。',
  '缩写只在项目自己用的时候写（DSH、MCP、WAL），不要为省字数生造。',
  '一句话说一件事，不要套两个转折；压缩和清楚冲突时，清楚优先。',
  '每句话删掉一半还能读懂，就删掉一半再交。',
]

/**
 * How an entry should be shaped, per destination.
 *
 * These are composition rules, not tool mechanics, so they belong with
 * {@link DENSITY_RULES} rather than in a tool schema.
 */
export const ENTRY_RULES: readonly string[] = [
  '日志：一条约 300 字，记做了什么、为什么、什么还没解决；标题一句话说完，标题说清了就不要正文，空正文正常。',
  '日志：标题第一句是不是在宣布"我准备做什么"？删。最后是不是在总结或表态？删。',
  '日志：一条记一件事，几件不相干的工作分开写几条，不要合并成一个大条目。',
  '记忆：只写当前项目或当前文件查不到的东西；项目名、路径前缀这类文件位置已经说明的上下文不必重复。',
  '记忆：一条事实必须离开某个范围仍然成立才值得写；本机事实确实要记就进 brain 并带 machine 标签，不要占 user 的注入额度。',
  '记忆接近上限时先压缩或 invalidate 旧条目，用 add 硬塞只会让整批写入作废。',
]

/**
 * Render one rule list as prompt lines.
 * @param rules - the rules to render.
 * @param indent - prefix for every line, used to nest them under a heading.
 * @returns the rules, one per line.
 */
function render(rules: readonly string[], indent: string): string {
  return rules.map(rule => `${indent}${rule}`).join('\n')
}

/**
 * Render the whole `【日志和记忆提炼规则】` section.
 *
 * Kept as one function so the section reads as a unit and cannot be half-copied:
 * a caller that wants part of it is a caller that should not have it.
 * @returns the section text, without a trailing newline.
 */
export function distillationRules(): string {
  return [
    '【日志和记忆提炼规则】写日志和写记忆用同一套标准。',
    '',
    '怎么写短：',
    render(DENSITY_RULES, '  '),
    '',
    '写什么：',
    render(ENTRY_RULES, '  '),
  ].join('\n')
}
