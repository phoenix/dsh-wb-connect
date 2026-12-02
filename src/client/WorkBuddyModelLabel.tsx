/**
 * The composer model picker's label: the catalog name, the billing rate, the
 * upstream's promo chip, and — on hover — what that promotion actually means.
 *
 * WHY A SLOT AT ALL. `ModelSelect` renders `model.name` as a plain string and
 * builds the trigger's `title` from that name plus the reasoning effort, so a
 * provider has no way to attach a tooltip of its own. The host's one seam for
 * this is the `conversation.input.model.label` slot, whose contract is
 * "non-interactive inline content" while the picker keeps owning clicks, focus
 * and check marks.
 *
 * WHY THIS YIELDS TO OTHER PLUGINS. That slot is declared `single`: one cell,
 * and the LOWEST `priority` among live entries renders. Winning it means every
 * other provider's rows route through this component as well, and a sibling
 * connector may already be paying that cost to draw its own promo capsules. So
 * this entry bids a large POSITIVE priority — it loses to every connector that
 * bids a negative one — and refuses to register at all while the cell is
 * already held. On a host where another plugin owns the label nothing changes
 * for anyone; on a host where the cell is free, WorkBuddy's rows gain the
 * tooltip.
 *
 * WHERE THE TOOLTIP COMES FROM. Not from a fetch: the adapter already knows the
 * promotion (it chose the badge from it) and puts the one-line description on
 * the catalog `description`, which the picker does not print anywhere else.
 * Nothing here has to re-read the status route, so hover costs no request.
 *
 * @module dsh-workbuddy-connect/client/WorkBuddyModelLabel
 */

import type { ReactNode } from 'react'
import type { ModelLabelOwner } from '@deepseek-ai/dsh-client-ui-model-selection/client'

/**
 * The priority this entry bids for the label cell.
 *
 * Deliberately a large positive number. `SlotCore` renders the LOWEST priority
 * in a cell, so a positive value is the "yield to everyone" bid: the official
 * release badges and the sibling connectors all bid negative values, and this
 * registration is shadowed by whichever of them is live. It renders only when
 * nothing else claims the cell.
 *
 * `single` also THROWS when two entries share one priority, so the value must
 * also stay distinct from the well-known bids (-100, -101, -102) rather than
 * merely differing in sign.
 */
export const MODEL_LABEL_PRIORITY = 100

/** The host's four badge tones, as they arrive on the wire. */
const HOST_TONES = new Set(['neutral', 'info', 'success', 'warning'])

/**
 * One provider-authored badge, drawn where the host draws its own.
 *
 * Inline styles rather than the card's stylesheet: a slot component renders
 * OUTSIDE the card, so a picker opened on a page that never mounted the card
 * would otherwise get an uncoloured pill. The geometry is the host `Tag`'s own.
 *
 * No `max-width` / ellipsis: the host does not truncate here, so truncating
 * would show less than the fallback it replaced.
 */
function PromoPill({ label, tone, hint }: { label: string, tone: string, hint: string | undefined }): ReactNode {
  const kind = HOST_TONES.has(tone) ? tone : 'neutral'
  const colour = kind === 'success'
    ? 'var(--dsw-alias-state-success-primary, #22a06b)'
    : kind === 'info'
      ? 'var(--dsw-alias-state-business-primary, #3b7ddd)'
      : kind === 'warning'
        ? 'var(--dsw-alias-state-warn-primary, #b26a00)'
        : 'var(--dsw-alias-label-secondary, #8a8a8a)'
  return (
    <span
      title={hint}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        flex: 'none',
        borderRadius: 999,
        padding: '1px 8px',
        fontSize: 11,
        lineHeight: '17px',
        fontWeight: 500,
        whiteSpace: 'nowrap',
        color: colour,
        background: kind === 'neutral'
          ? 'var(--dsw-alias-bg-module-platform, rgba(127, 127, 127, 0.12))'
          : `color-mix(in srgb, ${colour} 10%, transparent)`,
      }}
    >
      {label}
    </span>
  )
}

/** The layout every placement shares: inline, one line, baseline-aligned. */
const wrapperStyle = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 5,
  whiteSpace: 'nowrap',
  verticalAlign: 'baseline',
} as const

/**
 * The one line a badge shows, or undefined when it says nothing.
 *
 * `badge.text` is `LocalizedText`: a literal, or a table keyed by language.
 * This component is rendered outside the host's locale face, so a table is read
 * the way the host's own `resolveText` does it — running language, its base tag,
 * then the required `en`. A blank string counts as absent (stricter than the
 * host, which would paint an empty pill).
 */
function badgeLabel(text: unknown): string | undefined {
  if (typeof text === 'string') return text.trim() === '' ? undefined : text
  if (typeof text !== 'object' || text === null || Array.isArray(text)) return undefined
  const table = text as Record<string, unknown>
  const language = typeof document === 'undefined' ? 'en' : (document.documentElement.lang || 'en').toLowerCase()
  const base = language.split('-')[0] ?? ''
  for (const candidate of [table[language], base === '' ? undefined : table[base], table['en']]) {
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate
  }
  return undefined
}

/**
 * The label for one model row.
 *
 * The host draws the badge BEFORE the name in the trigger and AFTER it in menus
 * (see `ModelSelect`'s fallback), so this follows the same order: a row keeps
 * looking like every other row when this component wins the cell.
 *
 * The tooltip is the promotion description the adapter attached to the catalog
 * row. It is read defensively — `model` arrives from the host's catalog, and an
 * unreadable value must degrade to "no tooltip", never to a thrown component
 * (a throw would retire this entry from the `single` cell and strip the label
 * off EVERY row in the picker).
 */
export function WorkBuddyModelLabel(props: ModelLabelOwner): ReactNode {
  const { model, placement } = props
  const badge = model.badge
  const label = badge === undefined ? undefined : badgeLabel(badge.text)
  const hint = typeof model.description === 'string' && model.description.trim() !== '' ? model.description : undefined
  const pill = label === undefined ? null : <PromoPill label={label} tone={badge?.tone ?? 'neutral'} hint={hint} />
  return (
    <span style={wrapperStyle}>
      {placement === 'trigger' && pill !== null ? <>{pill} </> : null}
      <span>{model.name}</span>
      {placement !== 'trigger' && pill !== null ? <> {pill}</> : null}
    </span>
  )
}
