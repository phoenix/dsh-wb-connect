/**
 * The compression discipline every piece of prose memory stores.
 *
 * Each destination the model writes to — a journal entry, a hot memory entry —
 * is read later by someone scanning, not by someone studying. The rules that
 * achieve that are the same for both, so they live here once. When they were
 * copied into each site they drifted: the injected checklist asked for "about
 * 300 characters per entry" while the tool description asked for "40 characters
 * if you can", and a model reading both had to pick.
 *
 * These rules are rendered in exactly one place: the `memory_journal` tool
 * description, which every step carries in the tool schema. The injected
 * pre-reply checklist and the `memory_update` description point at it instead of
 * restating it — a second copy is not redundancy the model can skip, it is
 * tokens spent twice on the same paragraph, and the two copies drift apart.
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
 * Render {@link DENSITY_RULES} as one block of prompt text.
 * @param indent - prefix for every line, used to nest the rules in a list item.
 * @returns the rules, one per line.
 */
export function densityRules(indent = ''): string {
  return DENSITY_RULES.map(rule => `${indent}${rule}`).join('\n')
}
