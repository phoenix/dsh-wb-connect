/**
 * The memory-orchestrator card on the Plugins page.
 *
 * Until now the memory row had no surface at all: every switch lived in a
 * profile file the user has to hand-edit, and cold memory — the only part that
 * needs an address and a bank — could not be turned on without one. This card
 * is that surface.
 *
 * It is deliberately the *same* shape as the account cards beside it: React in
 * the bundle-keyed slot, copy through the client locale, theme tokens only, and
 * one loopback-guarded JSON route for reads and writes. The route is the only
 * thing here that touches configuration: saving goes through DSH's own config
 * editor on the Host, so the profile file stays the single source of truth and
 * a restart of this row applies the change.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, ReactNode } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { WorkBuddySettingsKey } from './locales.ts'
import { MEMORY_STATUS_PATH, memoryWriteHeaders } from '../memory/status-path.ts'
import type { MemoryCardStatus, MemoryCardUpdate, MemoryCardField } from '../memory/status-path.ts'

/** Props the Plugins page delivers: only copy this card needs. */
export type MemoryConfigCardProps = PropsLocale<'settings.workbuddy'>

/** One switch the card can flip without a free-text field. */
interface ToggleRow {
  field: Extract<MemoryCardField, 'enabled' | 'hotMemoryEnabled' | 'coldMemoryEnabled'>
  labelKey: WorkBuddySettingsKey
  hintKey: WorkBuddySettingsKey
}

/**
 * Switches, in the order they read: is it on, what does it inject, what does it
 * recall.
 *
 * `autoExtractionEnabled` is deliberately absent. The auxiliary extractor is
 * shelved: it spent a cold model call per substantive turn to re-derive what the
 * model already knew while it was working. The config field still exists so a
 * profile that had it on keeps a value, but offering the switch would invite a
 * user to buy the cost back without knowing what it buys.
 */
const TOGGLES: readonly ToggleRow[] = [
  { field: 'enabled', labelKey: 'memoryEnabled', hintKey: 'memoryEnabledHint' },
  { field: 'hotMemoryEnabled', labelKey: 'memoryHot', hintKey: 'memoryHotHint' },
  { field: 'coldMemoryEnabled', labelKey: 'memoryCold', hintKey: 'memoryColdHint' },
]

const cardStyle: CSSProperties = {
  boxSizing: 'border-box',
  border: '1px solid var(--dsw-alias-border-l2)',
  borderRadius: 12,
  background: 'var(--dsw-alias-bg-module-platform)',
  overflow: 'hidden',
}
const headerStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'flex-start',
  justifyContent: 'space-between',
  gap: 12,
  padding: '14px 16px',
}
const headTextStyle: CSSProperties = { display: 'flex', minWidth: 0, flexDirection: 'column', gap: 3 }
const nameStyle: CSSProperties = { fontSize: 14, lineHeight: '20px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)' }
const descriptionStyle: CSSProperties = { fontSize: 13, lineHeight: '18px', color: 'var(--dsw-alias-label-tertiary)' }
const bodyStyle: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 14,
  borderTop: '1px solid var(--dsw-alias-border-l2)',
  padding: '16px 16px 18px',
}
const rowStyle: CSSProperties = { display: 'flex', alignItems: 'flex-start', gap: 10 }
const rowCopyStyle: CSSProperties = { display: 'flex', minWidth: 0, flexDirection: 'column', gap: 2 }
const labelStyle: CSSProperties = { fontSize: 14, lineHeight: '20px', color: 'var(--dsw-alias-label-primary)' }
const hintStyle: CSSProperties = { fontSize: 12, lineHeight: '18px', color: 'var(--dsw-alias-label-tertiary)' }
const fieldStyle: CSSProperties = { display: 'flex', flexDirection: 'column', gap: 6 }
const inputStyle: CSSProperties = {
  boxSizing: 'border-box',
  width: '100%',
  minHeight: 34,
  padding: '6px 10px',
  border: '1px solid var(--dsw-alias-border-l2)',
  borderRadius: 8,
  background: 'var(--dsw-alias-bg-layer-1)',
  color: 'var(--dsw-alias-label-primary)',
  font: 'inherit',
  fontSize: 13,
}
const actionsStyle: CSSProperties = { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 10 }
const buttonStyle: CSSProperties = {
  boxSizing: 'border-box',
  minHeight: 34,
  padding: '6px 14px',
  border: '1px solid var(--dsw-alias-border-l2)',
  borderRadius: 18,
  background: 'var(--dsw-alias-bg-layer-1)',
  color: 'var(--dsw-alias-label-primary)',
  font: 'inherit',
  fontSize: 14,
  cursor: 'pointer',
}
/**
 * The paired fill/foreground tokens the host itself uses for a primary
 * button: in dark theme the brand fill flips near-white, so the foreground
 * token must flip with it. `label-on-brand` does not exist in the host
 * theme — inheriting the #fff fallback on a white fill made 保存 invisible
 * in dark mode.
 */
const primaryButtonStyle: CSSProperties = {
  ...buttonStyle,
  appearance: 'none',
  border: '1px solid var(--dsw-alias-button-primary-fill, var(--dsw-alias-border-l2))',
  background: 'var(--dsw-alias-button-primary-fill, var(--dsw-alias-bg-layer-1))',
  color: 'var(--dsw-alias-label-primary-foreground, #fff)',
}
const statusLineStyle: CSSProperties = { margin: 0, fontSize: 12, lineHeight: '18px', color: 'var(--dsw-alias-label-secondary)' }
const errorLineStyle: CSSProperties = { ...statusLineStyle, color: 'var(--dsw-alias-state-error-primary)' }
const pathStyle: CSSProperties = {
  margin: 0,
  fontSize: 12,
  lineHeight: '18px',
  color: 'var(--dsw-alias-label-tertiary)',
  overflowWrap: 'anywhere',
  userSelect: 'text',
}

/**
 * The status document plus the per-process control key the route hands out on
 * the read. The key authorizes writes, so it only ever rides the GET.
 */
type MemoryCardDocument = MemoryCardStatus & { key?: string }

/** Whether a parsed body is the card's status document. */
function isCardStatus(value: unknown): value is MemoryCardDocument {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  return typeof record['config'] === 'object'
    && record['config'] !== null
    && typeof record['paths'] === 'object'
    && record['paths'] !== null
}

/**
 * Render the memory card: the four switches, the two Hindsight fields, and
 * what the plugin is doing with them right now.
 */
export function MemoryConfigCard({ t }: MemoryConfigCardProps): ReactNode {
  const [status, setStatus] = useState<MemoryCardStatus | undefined>(undefined)
  /**
   * The write authorization minted per process: the route refuses a POST
   * without it (`403 invalid-memory-key`), so the document's key is kept here
   * and replayed on every save.
   */
  const [controlKey, setControlKey] = useState<string | undefined>(undefined)
  const [loadError, setLoadError] = useState<string | undefined>(undefined)
  const [draft, setDraft] = useState<{ url: string; bank: string }>({ url: '', bank: '' })
  const [dirty, setDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'error'; text: string } | undefined>(undefined)
  /** The last saved values, so a background read never overwrites an edit in progress. */
  const savedRef = useRef<{ url: string; bank: string }>({ url: '', bank: '' })

  const load = useCallback(async (signal?: AbortSignal) => {
    const response = await fetch(MEMORY_STATUS_PATH, {
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { accept: 'application/json' },
      ...(signal === undefined ? {} : { signal }),
    })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    const value: unknown = await response.json().catch(() => undefined)
    if (!isCardStatus(value)) throw new Error(t('memoryStatusInvalid'))
    setStatus(value)
    setControlKey(value.key)
    setLoadError(undefined)
    // A read that lands while the user is typing must not rewind their input;
    // the saved values still update underneath so the baseline stays right.
    const next = {
      url: value.config.hindsightUrl ?? '',
      bank: value.config.hindsightBankId ?? '',
    }
    savedRef.current = next
    setDraft(current => (current.url === savedRef.current.url && current.bank === savedRef.current.bank
      ? next
      : current))
    return value
  }, [t])

  useEffect(() => {
    const controller = new AbortController()
    void load(controller.signal).catch((error: unknown) => {
      if (controller.signal.aborted) return
      setLoadError(error instanceof Error ? error.message : String(error))
    })
    return () => { controller.abort() }
  }, [load])

  const save = useCallback(async (update: MemoryCardUpdate) => {
    setSaving(true)
    setFeedback(undefined)
    try {
      const response = await fetch(MEMORY_STATUS_PATH, {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: memoryWriteHeaders(controlKey),
        body: JSON.stringify(update),
      })
      const value: unknown = await response.json().catch(() => undefined)
      const record = typeof value === 'object' && value !== null ? value as Record<string, unknown> : undefined
      if (!response.ok || record?.['saved'] !== true) {
        // A refused save must say why, never look saved: the host persists
        // through DSH's config editor, which rejects values a higher layer
        // overrides and fails outright in a profile that cannot save config.
        const detail = typeof record?.['detail'] === 'string' ? record['detail'] : `HTTP ${response.status}`
        setFeedback({ kind: 'error', text: t('memorySaveFailed').replace('{message}', detail) })
        return
      }
      const hasToggles = 'enabled' in update || 'hotMemoryEnabled' in update
        || 'coldMemoryEnabled' in update
      if ('hindsightUrl' in update || 'hindsightBankId' in update) {
        setDirty(false)
        setDraft({ url: savedRef.current.url, bank: savedRef.current.bank })
      }
      setFeedback({ kind: 'ok', text: hasToggles ? t('memorySavedRestart') : t('memorySaved') })
      await load()
    } catch (error: unknown) {
      setFeedback({ kind: 'error', text: t('memorySaveFailed').replace('{message}', error instanceof Error ? error.message : String(error)) })
    } finally {
      setSaving(false)
    }
  }, [controlKey, load, t])

  const config = status?.config
  const paths = status?.paths
  /** Cold memory can only be switched on once it has somewhere to talk to. */
  const canEnableCold = useMemo(() => {
    const url = (dirty ? draft.url : config?.hindsightUrl ?? '').trim()
    return url !== ''
  }, [config?.hindsightUrl, dirty, draft.url])

  if (loadError !== undefined) {
    return (
      <section style={cardStyle}>
        <div style={headerStyle}>
          <div style={headTextStyle}>
            <span style={nameStyle}>{t('memoryTitle')}</span>
            <span style={descriptionStyle}>{t('memoryDescription')}</span>
          </div>
        </div>
        <div style={bodyStyle}>
          <p style={errorLineStyle}>{t('memoryUnavailable')}</p>
          <p style={statusLineStyle}>{loadError}</p>
        </div>
      </section>
    )
  }

  return (
    <section style={cardStyle}>
      <div style={headerStyle}>
        <div style={headTextStyle}>
          <span style={nameStyle}>{t('memoryTitle')}</span>
          <span style={descriptionStyle}>{t('memoryDescription')}</span>
        </div>
      </div>
      <div style={bodyStyle}>
        {config === undefined
          ? <p style={statusLineStyle}>{t('loading')}</p>
          : (
            <>
              {TOGGLES.map(row => {
                const checked = config[row.field] === true
                const blocked = row.field === 'coldMemoryEnabled' && !canEnableCold && !checked
                return (
                  <label style={rowStyle} key={row.field}>
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={saving || blocked}
                      onChange={event => { void save({ [row.field]: event.target.checked } as MemoryCardUpdate) }}
                    />
                    <span style={rowCopyStyle}>
                      <span style={labelStyle}>{t(row.labelKey)}</span>
                      <span style={hintStyle}>{blocked ? t('memoryColdNeedsUrl') : t(row.hintKey)}</span>
                    </span>
                  </label>
                )
              })}

              <div style={fieldStyle}>
                <label style={labelStyle} htmlFor="dsh-memory-hindsight-url">{t('memoryHindsightUrl')}</label>
                <input
                  id="dsh-memory-hindsight-url"
                  style={inputStyle}
                  value={dirty ? draft.url : config.hindsightUrl ?? ''}
                  placeholder="http://127.0.0.1:8888"
                  spellCheck={false}
                  onChange={event => {
                    setDirty(true)
                    setDraft(current => ({ ...current, url: event.target.value }))
                  }}
                />
                <span style={hintStyle}>{t('memoryHindsightUrlHint')}</span>
              </div>

              <div style={fieldStyle}>
                <label style={labelStyle} htmlFor="dsh-memory-hindsight-bank">{t('memoryHindsightBank')}</label>
                <input
                  id="dsh-memory-hindsight-bank"
                  style={inputStyle}
                  value={dirty ? draft.bank : config.hindsightBankId ?? ''}
                  placeholder="coding"
                  spellCheck={false}
                  onChange={event => {
                    setDirty(true)
                    setDraft(current => ({ ...current, bank: event.target.value }))
                  }}
                />
                <span style={hintStyle}>{t('memoryHindsightBankHint')}</span>
              </div>

              <div style={actionsStyle}>
                <button
                  type="button"
                  style={primaryButtonStyle}
                  disabled={saving || !dirty}
                  onClick={() => {
                    void save({
                      hindsightUrl: draft.url.trim(),
                      hindsightBankId: draft.bank.trim(),
                    })
                  }}
                >
                  {saving ? t('memorySaving') : t('memorySave')}
                </button>
                {dirty
                  ? (
                    <button
                      type="button"
                      style={buttonStyle}
                      disabled={saving}
                      onClick={() => {
                        setDirty(false)
                        setDraft({ url: savedRef.current.url, bank: savedRef.current.bank })
                        setFeedback(undefined)
                      }}
                    >
                      {t('cancel')}
                    </button>
                  )
                  : null}
              </div>

              {feedback === undefined
                ? null
                : <p style={feedback.kind === 'error' ? errorLineStyle : statusLineStyle}>{feedback.text}</p>}

              {paths === undefined
                ? null
                : (
                  <>
                    <p style={statusLineStyle}>{t('memoryPathsHeading')}</p>
                    <p style={pathStyle}>{t('memoryUserPath')}: {paths.userMemory}</p>
                    {paths.projectMemory === undefined
                      ? null
                      : <p style={pathStyle}>{t('memoryProjectPath')}: {paths.projectMemory}</p>}
                    {paths.projectUntracked === true
                      ? <p style={statusLineStyle}>{t('memoryProjectUntracked')}</p>
                      : null}
                  </>
                )}
            </>
          )}
      </div>
    </section>
  )
}
