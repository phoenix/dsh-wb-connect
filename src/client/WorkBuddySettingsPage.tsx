/**
 * The bundle's own page in the Settings panel (DSH 0.2.x `settings.section`).
 *
 * The same three cards the Plugins page shows — one per WorkBuddy variant plus
 * the memory orchestrator's — reachable straight from Settings instead of
 * through Plugins → this bundle. The page owns no state and fetches nothing:
 * every card reads and writes through its own loopback route, so mounting it
 * here costs exactly what mounting it on the Plugins page cost.
 */

import type { ReactNode } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
// Type-only: the SlotMap registration this page renders through. The seat is
// mirrored in the client entry rather than imported from its declarer
// (`@deepseek-ai/dsh-client-ui-settings`): that package is a host package the
// pre-0.2 host generations this bundle still loads into never ship, so naming
// it would need a peer that cannot resolve there.
import type {} from '@deepseek-ai/dsh-client-ui-slots'
import { WorkBuddyCards } from './WorkBuddyConfigPage.tsx'

/**
 * Owner share of the settings-section seat, as the settings shell dispatches it.
 *
 * Mirrored from `SettingsSectionOwnerProps` in
 * `@deepseek-ai/dsh-client-ui-settings` (see the rationale above). This page
 * takes no flow that leaves Settings, so the affordance arrives unused.
 */
export interface WorkBuddySettingsSectionOwnerProps {
  /** Close the settings panel (the shell owns the open state). */
  close: () => void
}

/** Props the settings shell delivers to this section: the owner seat and copy. */
export type WorkBuddySettingsPageProps =
  WorkBuddySettingsSectionOwnerProps
  & PropsLocale<'settings.workbuddy'>

/**
 * Render the section: the bundle's cards, stacked.
 * @param props - the shell's owner props and this namespace's copy.
 * @returns the section body.
 */
export function WorkBuddySettingsPage({ t }: WorkBuddySettingsPageProps): ReactNode {
  return <WorkBuddyCards t={t} />
}
