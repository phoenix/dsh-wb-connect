import { useEffect, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import type { WorkBuddyWebCredits } from '../status-paths.ts'
import { projectBurnup } from './credit-burnup.ts'
import type { WorkBuddyPluginCardInjected } from './WorkBuddyPluginCard.tsx'

const panel: CSSProperties = {
  position: 'absolute', right: 0, bottom: 'calc(100% + 10px)', zIndex: 1002,
  width: 'min(380px, calc(100vw - 32px))', padding: 14,
  border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 12,
  background: 'var(--dsw-alias-bg-layer-1, #fff)', boxShadow: 'var(--dsw-shadow-lv2)',
  color: 'var(--dsw-alias-label-primary)', fontSize: 12, lineHeight: '18px',
}
const muted: CSSProperties = { color: 'var(--dsw-alias-label-secondary)' }
const select: CSSProperties = {
  maxWidth: 160, padding: '4px 8px', border: '1px solid var(--dsw-alias-border-l2)',
  borderRadius: 6, background: 'var(--dsw-alias-bg-layer-1)', color: 'inherit', font: 'inherit',
}
const number = (value: number): string => new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format(value)
const time = (value: number): string => new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(value)

/** Real current-cycle observations against a cycle-initial ideal burnup. */
export function WorkBuddyCreditBurnup({ credits, t, onClose }: {
  credits: WorkBuddyWebCredits
  t: WorkBuddyPluginCardInjected['t']
  onClose: () => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  const [key, setKey] = useState('total')
  const [focused, setFocused] = useState<number>()
  const projection = projectBurnup(credits, key)
  useEffect(() => {
    const outside = (event: PointerEvent): void => {
      if (event.target instanceof Node && ref.current?.contains(event.target) !== true) onClose()
    }
    const escape = (event: KeyboardEvent): void => { if (event.key === 'Escape') onClose() }
    document.addEventListener('pointerdown', outside)
    document.addEventListener('keydown', escape)
    return () => { document.removeEventListener('pointerdown', outside); document.removeEventListener('keydown', escape) }
  }, [onClose])

  return <div ref={ref} role="dialog" aria-label={t('burnupTitle')} style={panel} onPointerDown={event => event.stopPropagation()}>
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, marginBottom: 10 }}>
      <strong>{t('burnupTitle')}</strong>
      <select aria-label={t('burnupPackage')} style={select} value={key} onChange={event => { setKey(event.target.value); setFocused(undefined) }}>
        <option value="total">{t('burnupTotal')}</option>
        {(credits.history ?? []).map(item => <option key={item.key} value={item.key}>{item.packageName}</option>)}
      </select>
    </div>
    {projection === undefined ? <p style={{ ...muted, margin: 0 }}>{credits.unlimited === true ? t('burnupUnlimited') : t('burnupNoCycle')}</p> : <>
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, marginBottom: 10 }}>
        <span>{t('burnupRemaining', { total: number(projection.actualTotal) })}</span>
        <span style={muted}>{projection.delta === undefined ? t('burnupNoSamples') : t(projection.delta < 0 ? 'burnupFaster' : 'burnupSlower')}</span>
      </div>
      <svg viewBox="0 0 340 160" role="img" aria-label={t('burnupSummary')} style={{ display: 'block', width: '100%', height: 160, overflow: 'visible' }}>
        <line x1="30" y1="130" x2="325" y2="130" stroke="var(--dsw-alias-border-l2)" />
        <line x1="30" y1="10" x2="30" y2="130" stroke="var(--dsw-alias-border-l2)" />
        <text x="4" y="134" fill="currentColor" fontSize="10">0</text>
        <text x="30" y="149" fill="currentColor" fontSize="10">{time(projection.startTimeMs)}</text>
        <text x="325" y="149" textAnchor="end" fill="currentColor" fontSize="10">{time(projection.endTimeMs)}</text>
        <BurnupLines projection={projection} focused={focused} setFocused={setFocused} t={t} />
      </svg>
      <div style={{ display: 'flex', gap: 16, margin: '6px 0' }}>
        <span>━ {t('burnupActual')}</span><span style={muted}>┄ {t('burnupIdeal')}</span>
      </div>
      <p style={{ ...muted, margin: '4px 0 0' }}>{projection.estimated ? t('burnupEstimated') : t('burnupDaily')}{projection.partial ? ` ${t('burnupPartial')}` : ''}</p>
      <p role="status" style={{ margin: '6px 0 0', minHeight: 18 }}>
        {focused !== undefined && projection.actual[focused] !== undefined
          ? `${time(projection.actual[focused].at)} · ${t('burnupRemaining', { total: number(projection.actual[focused].value) })}`
          : projection.actual.length < 2 ? t('burnupFirstPoint') : ''}
      </p>
    </>}
  </div>
}

function BurnupLines({ projection, focused, setFocused, t }: {
  projection: NonNullable<ReturnType<typeof projectBurnup>>
  focused: number | undefined
  setFocused: (index: number | undefined) => void
  t: WorkBuddyPluginCardInjected['t']
}) {
  const samples = [...projection.actual.map(point => point.value), projection.idealTotal]
  const maximum = Math.max(1, ...samples)
  const x = (at: number): number => 30 + Math.min(1, Math.max(0, (at - projection.startTimeMs) / (projection.endTimeMs - projection.startTimeMs))) * 295
  const y = (value: number): number => 130 - value / maximum * 120
  const path = projection.actual.map((point, index) => `${index === 0 ? 'M' : 'L'}${x(point.at)},${y(point.value)}`).join(' ')
  return <>
    <text x="4" y="14" fill="currentColor" fontSize="10">{number(maximum)}</text>
    <path d={`M${x(projection.startTimeMs)},${y(projection.ideal(projection.startTimeMs))} L${x(projection.endTimeMs)},130`}
      fill="none" stroke="var(--dsw-alias-label-tertiary)" strokeWidth="1.5" strokeDasharray="5 4" />
    {path !== '' && <path d={path} fill="none" stroke="var(--dsw-alias-button-primary-fill)" strokeWidth="2" />}
    {projection.actual.map((point, index) => <circle key={point.at} cx={x(point.at)} cy={y(point.value)} r={focused === index ? 5 : 3.5}
      fill="var(--dsw-alias-button-primary-fill)" stroke="var(--dsw-alias-bg-layer-1)" strokeWidth="1.5"
      tabIndex={0} role="button" aria-label={`${time(point.at)} ${t('burnupRemaining', { total: number(point.value) })}`}
      onMouseEnter={() => setFocused(index)} onMouseLeave={() => setFocused(undefined)}
      onFocus={() => setFocused(index)} onBlur={() => setFocused(undefined)} />)}
  </>
}
