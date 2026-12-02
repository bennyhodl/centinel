import { Link } from '@tanstack/react-router'
import { CircleAlert, CircleCheck, CircleMinus, CirclePause, CircleX, type LucideIcon } from 'lucide-react'
import type { RunAttempt } from './api'
import { number, plural, seconds, sourcesPhrase } from './format'
import { LIST_ROW, When } from './ui'

type Outcome = RunAttempt['outcome']

/** How an attempt ended, in the words and the mark every list of attempts uses. */
export const outcomes: Record<Outcome, { words: string; Icon: LucideIcon; tone: string }> = {
  ok: { words: 'Finished', Icon: CircleCheck, tone: 'text-moss' },
  partial: { words: 'Finished with gaps', Icon: CircleAlert, tone: 'text-flame' },
  interrupted: { words: 'Stopped early', Icon: CirclePause, tone: 'text-flame' },
  failed: { words: 'Failed', Icon: CircleX, tone: 'text-destructive' },
  skipped: { words: 'Skipped', Icon: CircleMinus, tone: 'text-stone' },
}

/** What an attempt covered: one or two sources by name, more by count. */
export const attemptScope = (attempt: RunAttempt) => attempt.sources?.length ? sourcesPhrase(attempt.sources) : 'Every source'
/** What set it off: `Manual`, or the schedule's name. */
export const attemptTrigger = (attempt: RunAttempt) => attempt.trigger === 'manual' ? 'Manual' : `${attempt.schedule ?? 'A schedule'}${attempt.trigger === 'catch_up' ? ' · catch-up' : ''}`
export const attemptElapsed = (attempt: RunAttempt) => seconds(Date.parse(attempt.finished_at) - Date.parse(attempt.started_at))

/**
 * What an attempt changed, as a person would tell it: what it added first, then what it
 * could not get. `Added 3,536 documents`, and `166 gone · 16 blocked · 36 errors` beside
 * it. An attempt that changed nothing says why it ended, or that nothing was new.
 */
export function attemptStory(attempt: RunAttempt): { gained: string; lost: string } {
  const { added, subtracted: lost } = attempt
  const gained = added.documents ? `Added ${plural(added.documents, 'document')}` : added.derived ? `Read ${plural(added.derived, 'document')} again` : ''
  const missing = [lost.vanished && `${number(lost.vanished)} unlisted`, lost.gone && `${number(lost.gone)} gone`, lost.blocked && `${number(lost.blocked)} blocked`, lost.errored && `${plural(lost.errored, 'error')}`].filter(Boolean).join(' · ')
  return { gained: gained || (missing ? '' : attempt.detail || 'Nothing new'), lost: missing }
}

/**
 * One attempt in a line: how it ended, when, and what it changed. `scope` says which
 * sources it ran over, for a list that mixes them. The row opens the attempt.
 */
export function AttemptRow({ attempt, scope }: { attempt: RunAttempt; scope?: boolean }) {
  const { words, Icon, tone } = outcomes[attempt.outcome]
  const { gained, lost } = attemptStory(attempt)
  return <Link to="/history" search={{ source: '', schedule: '', outcome: '', page: 1, run: attempt.run_id }} className={`grid grid-cols-[16px_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-0.5 py-2.5 text-[13px] sm:grid-cols-[16px_150px_minmax(0,1fr)_auto] ${LIST_ROW}`}>
    <Icon className={`size-4 ${tone}`} aria-label={words} />
    <When at={attempt.started_at} className="font-medium tabular-nums" />
    <span className="min-w-0 truncate max-sm:col-span-2 max-sm:col-start-2" title={attempt.detail}>
      {scope && <span className="font-medium" title={attempt.sources?.join(', ')}>{attemptScope(attempt)} · </span>}
      <span className={gained ? '' : 'text-muted-foreground'}>{gained || words}</span>
      {lost && <span className="text-muted-foreground">{gained ? ' · ' : ' · '}{lost}</span>}
    </span>
    <span className="text-xs text-muted-foreground max-sm:col-start-3 max-sm:row-start-1">{attemptTrigger(attempt)}</span>
  </Link>
}
