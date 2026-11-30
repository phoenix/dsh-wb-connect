import { describe, expect, it } from 'vitest'
import {
  EMPTY_MEMORY_DOCUMENT,
  entryText,
  appendEntry,
  parseMemoryDocument,
  patchEntry,
  removeEntry,
  protectedSections,
  renderMemoryDocument,
  supersedeEntry,
  visibleText,
} from '../../src/memory/document.ts'

/**
 * The hot store's contract is "one readable Markdown file, edited in place".
 * These tests pin the two properties that make that safe: a section the user
 * owns survives automatic cleanup untouched, and a write that lands on nothing
 * (or on two entries at once) fails loudly instead of guessing.
 */

describe('memory document parsing', () => {
  it('round-trips a document it rendered itself', () => {
    expect(renderMemoryDocument(EMPTY_MEMORY_DOCUMENT)).toBe('')
    const edited = appendEntry(EMPTY_MEMORY_DOCUMENT, { section: '用户偏好', text: '回复简洁' })
    const rendered = renderMemoryDocument(edited)
    expect(renderMemoryDocument(parseMemoryDocument(rendered))).toBe(rendered)
  })

  it('reads sections and entries in file order', () => {
    const parsed = parseMemoryDocument('# Memory\n\n## 用户偏好\n\n- 回复简洁\n- 用 pnpm\n\n## 项目约定\n\n- 只改必要逻辑\n')
    expect(parsed.sections.map(section => section.title)).toEqual(['用户偏好', '项目约定'])
    expect(parsed.sections[0]?.entries.map(entryText)).toEqual(['回复简洁', '用 pnpm'])
  })

  it('keeps an entry that spans several lines together', () => {
    const parsed = parseMemoryDocument('## 排障结论\n\n- 公司机 Docker 不通时\n  先检查 tailscale 状态\n')
    expect(parsed.sections[0]?.entries).toHaveLength(1)
    expect(entryText(parsed.sections[0]!.entries[0]!)).toBe('公司机 Docker 不通时\n先检查 tailscale 状态')
  })

  it('treats free prose as a note rather than dropping it', () => {
    const parsed = parseMemoryDocument('## 项目背景\n\n这是一个个人记忆插件。\n')
    expect(parsed.sections[0]?.notes).toEqual(['这是一个个人记忆插件。'])
  })

  it('preserves unknown sections on rewrite', () => {
    const parsed = parseMemoryDocument('## 我自己写的\n\n- 不要动我\n')
    const rendered = renderMemoryDocument(parsed)
    expect(rendered).toContain('## 我自己写的')
    expect(rendered).toContain('不要动我')
  })

  it('rejects a document whose section appears twice', () => {
    expect(() => parseMemoryDocument('## 用户偏好\n- a\n\n## 用户偏好\n- b\n')).toThrow(/duplicate/i)
  })
})

describe('memory document editing', () => {
  const base = parseMemoryDocument('## 项目约定\n\n- 只改必要逻辑\n')

  it('appends into an existing section', () => {
    const next = appendEntry(base, { section: '项目约定', text: '用 pnpm' })
    expect(next.sections[0]?.entries.map(entryText)).toEqual(['只改必要逻辑', '用 pnpm'])
  })

  it('creates a missing section at the end', () => {
    const next = appendEntry(base, { section: '排障结论', text: '先看日志' })
    expect(next.sections.map(section => section.title)).toEqual(['项目约定', '排障结论'])
  })

  it('refuses an exact duplicate instead of adding it twice', () => {
    expect(() => appendEntry(base, { section: '项目约定', text: '只改必要逻辑' }))
      .toThrow(/already/i)
  })

  it('treats whitespace-only differences as the same entry', () => {
    expect(() => appendEntry(base, { section: '项目约定', text: '  只改必要逻辑  ' }))
      .toThrow(/already/i)
  })

  it('patches the one entry that matches', () => {
    const next = patchEntry(base, { section: '项目约定', match: '只改必要逻辑', text: '只改必要逻辑，不动格式' })
    expect(next.sections[0]?.entries.map(entryText)).toEqual(['只改必要逻辑，不动格式'])
  })

  it('reports the candidates when a patch target is ambiguous', () => {
    const ambiguous = parseMemoryDocument('## 项目约定\n\n- 用 pnpm\n- 用 pnpm 安装\n')
    expect(() => patchEntry(ambiguous, { section: '项目约定', match: '用', text: '改用 pnpm' }))
      .toThrow(/ambiguous/i)
  })

  it('prefers an exact match over a longer entry sharing the prefix', () => {
    const doc = parseMemoryDocument('## 项目约定\n\n- 用 pnpm\n- 用 pnpm 安装\n')
    const next = patchEntry(doc, { section: '项目约定', match: '用 pnpm', text: '统一用 pnpm' })
    expect(next.sections[0]?.entries.map(entryText)).toEqual(['统一用 pnpm', '用 pnpm 安装'])
  })

  it('fails a patch whose target is absent', () => {
    expect(() => patchEntry(base, { section: '项目约定', match: '不存在的条目', text: 'x' }))
      .toThrow(/not found/i)
  })

  it('removes exactly one entry', () => {
    const two = appendEntry(base, { section: '项目约定', text: '用 pnpm' })
    const next = removeEntry(two, { section: '项目约定', match: '只改必要逻辑' })
    expect(next.sections[0]?.entries.map(entryText)).toEqual(['用 pnpm'])
  })

  it('supersedes an entry by replacing its text in place', () => {
    const next = supersedeEntry(base, { section: '项目约定', match: '只改必要逻辑', text: '只改必要逻辑且先写测试' })
    expect(next.sections[0]?.entries.map(entryText)).toEqual(['只改必要逻辑且先写测试'])
  })

  it('drops a section once its last entry and note are gone', () => {
    const next = removeEntry(base, { section: '项目约定', match: '只改必要逻辑' })
    expect(next.sections).toEqual([])
  })
})

describe('protected sections', () => {
  it('keeps user-owned entries out of automatic cleanup', () => {
    const parsed = parseMemoryDocument('## 用户偏好\n\n- 回复简洁\n\n## 自动整理\n\n- 上次改过 a.ts\n')
    expect(protectedSections(parsed)).toEqual(['用户偏好'])
  })

  it('treats an unmarked section as user-owned', () => {
    const parsed = parseMemoryDocument('## 我手写的\n\n- x\n')
    expect(protectedSections(parsed)).toEqual(['我手写的'])
  })

  it('exposes only unprotected sections to the extractor', () => {
    const parsed = parseMemoryDocument('## 用户偏好\n\n- 回复简洁\n\n## 自动整理\n\n- 上次改过 a.ts\n')
    expect(visibleText(parsed, { onlyWritable: true })).not.toContain('回复简洁')
    expect(visibleText(parsed, { onlyWritable: true })).toContain('上次改过 a.ts')
  })
})
