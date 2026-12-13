/**
 * The Settings section's rendered content.
 *
 * The registration specs (`slot-registration`, `client-fallback`) pin *that*
 * the section is registered; this one pins *what* it mounts. The section is a
 * second surface for the same three cards, so the property worth holding is
 * that it renders them — and renders them through the one shared list, not a
 * copy that would drift the first time a card is added.
 */

import './setup-react-act.ts'
import { renderForTest } from './helpers/render-for-test.ts'
import { createElement } from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WorkBuddySettingsPage } from '../src/client/WorkBuddySettingsPage.tsx'
import { WorkBuddyCards } from '../src/client/WorkBuddyConfigPage.tsx'
import { CARD_VARIANTS } from '../src/client/WorkBuddyPluginCard.tsx'
import { en, type WorkBuddySettingsKey } from '../src/client/locales.ts'

/**
 * Both cards poll their loopback route on mount; these specs are about the
 * section's composition, not the account data, so every request answers with
 * the "cannot reach the plugin" failure the cards already render as a hint.
 */
function stubOfflineFetch(): void {
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline in tests') }))
}

/** Localized copy for the section's namespace, with params filled in. */
const t = (key: WorkBuddySettingsKey, params?: Record<string, unknown>): string => {
  const template = en[key] as string
  return params === undefined
    ? template
    : template.replace(/\{(\w+)\}/g, (_match, name: string) => String(params[name] ?? `{${name}}`))
}

/**
 * The same translate, wearing the framework's type.
 *
 * The locale seat is `TranslateNS<'settings.workbuddy'>`, whose key domain is
 * that namespace's dictionary plus the framework's own common vocabulary — so
 * this test helper (typed against the dictionary alone) needs the cast every
 * other card spec in this repo makes for the same reason.
 */
const translate = t as unknown as Parameters<typeof WorkBuddySettingsPage>[0]['t']

/**
 * Every text run in the tree, in document order.
 *
 * Matched against titles rather than selecting on a tag: the cards draw their
 * headings as styled spans, and the assertion worth making is "these cards are
 * mounted", not which element happened to carry the text.
 */
function textsOf(renderer: ReactTestRenderer): string[] {
  return renderer.root.findAll(node => node.children.some(child => typeof child === 'string'))
    .map(node => node.children.filter(child => typeof child === 'string').join(''))
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('the settings section', () => {
  it('renders one card per WorkBuddy variant plus the memory card', async () => {
    stubOfflineFetch()
    let view: ReactTestRenderer | undefined
    await act(async () => {
      view = renderForTest(createElement(WorkBuddySettingsPage, { close: () => {}, t: translate }))
    })
    const texts = textsOf(view!)
    for (const variant of CARD_VARIANTS) expect(texts).toContain(t(variant.titleKey))
    expect(texts).toContain(t('memoryTitle'))
    view!.unmount()
  })

  it('mounts the same card list the Plugins page does', async () => {
    // The shared list is what keeps the two surfaces from drifting: a card
    // added to `WorkBuddyCards` must appear on both, and the section must not
    // grow a layout of its own.
    expect(WorkBuddySettingsPage.length).toBe(1)
    stubOfflineFetch()
    let section: ReactTestRenderer | undefined
    let shared: ReactTestRenderer | undefined
    await act(async () => {
      section = renderForTest(createElement(WorkBuddySettingsPage, { close: () => {}, t: translate }))
      shared = renderForTest(createElement(WorkBuddyCards, { t: translate }))
    })
    expect(textsOf(section!)).toEqual(textsOf(shared!))
    section!.unmount()
    shared!.unmount()
  })
})
