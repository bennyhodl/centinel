import { Link } from '@tanstack/react-router'
import { CircleAlert, CircleCheck, CircleMinus, CirclePause, CircleX, type LucideIcon } from 'lucide-react'
import type { RunAttempt, RunReport, StageRun } from './api'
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
 * Why an attempt ended as it did, as a person would say it. The journal's own sentence
 * names the process: `process 2456771 did not finish`, `a run has been in flight since 3
 * minutes ago (pid 41)`. A reader wants what happened. A sentence this does not know is
 * passed on as written.
 */
export function attemptReason(detail?: string): string {
  if (!detail) return ''
  if (/^process \d+ did not finish$/.test(detail)) return 'The process running it ended before it finished'
  const waiting = /^.+ has been in flight since .+ \(pid \d+(?:, schedule `(.+)`)?\)$/.exec(detail)
  if (waiting) return waiting[1] ? `Skipped: the ${waiting[1]} schedule's run was still going` : 'Skipped: another run was still going'
  return detail
}

/**
 * What an attempt changed, as a person would tell it: what it added first, then what it
 * could not get. `Added 3,536 documents`, and `166 gone · 16 blocked · 36 errors` beside
 * it. An attempt that changed nothing says why it ended, or that nothing was new.
 */
export function attemptStory(attempt: RunAttempt): { gained: string; lost: string } {
  const { added, subtracted: lost } = attempt
  const gained = added.documents ? `Added ${plural(added.documents, 'document')}` : added.derived ? `Read ${plural(added.derived, 'document')} again` : ''
  const missing = [lost.vanished && `${number(lost.vanished)} unlisted`, lost.gone && `${number(lost.gone)} gone`, lost.blocked && `${number(lost.blocked)} blocked`, lost.errored && `${plural(lost.errored, 'error')}`].filter(Boolean).join(' · ')
  return { gained: gained || (missing ? '' : attemptReason(attempt.detail) || 'Nothing new'), lost: missing }
}

/** A stage by the name the rest of the workspace gives it: extraction is reading. */
const STAGE: Record<string, string> = { discover: 'Discover', collect: 'Collect', extract: 'Read', transcribe: 'Transcribe', index: 'Index', embed: 'Embed' }
export const stageName = (stage: string) => STAGE[stage] ?? stage.charAt(0).toUpperCase() + stage.slice(1)

/**
 * What stopped a stage, in two parts: what happened, and what the other side said. A
 * failure against a model server arrives as a sentence with the server's JSON answer in
 * the middle of it; the answer's own message is lifted out, and the sentence is left
 * whole around it. An error with no such answer is all `what`.
 */
export function stageFailure(error: string): { what: string; said?: string } {
  const from = error.indexOf('{')
  const to = error.lastIndexOf('}')
  if (from < 0 || to < from) return { what: error }
  try {
    const answer = JSON.parse(error.slice(from, to + 1)) as { error?: { message?: string } | string; message?: string }
    const said = typeof answer.error === 'object' ? answer.error?.message : typeof answer.error === 'string' ? answer.error : answer.message
    if (!said) return { what: error }
    return { what: `${error.slice(0, from).replace(/:\s*$/, '')}${error.slice(to + 1)}`.trim(), said }
  } catch { return { what: error } }
}

/** One line of a run's account of itself: a stage, how it went, what it says of itself, and how long it took. */
export type StageLine = { stage: string; status: StageRun['status']; says: string; seconds: number; error?: string }

/** What a stage that was left out says: the flag that left it out is the run's doing, not news. */
const leftOut = (stage: StageRun) => !stage.reason || stage.reason === '--skip' ? 'Not part of this run' : stage.reason

/**
 * A run's stages in the order they happen, a line each. The stages a run does for the
 * corpus as one are their own lines. Acquisition happens a source at a time: one source's
 * stages are given as they are, and several are folded into a line a stage that says how
 * many sources it ran for, failed for and left out.
 */
export function stageLines(report: RunReport): StageLine[] {
  const line = (stage: StageRun): StageLine => ({ stage: stage.stage, status: stage.status, says: stage.status === 'skipped' ? leftOut(stage) : stage.status === 'failed' ? 'Failed' : stage.summary, seconds: stage.elapsed_secs, error: stage.error })
  if (report.sources.length === 1) return [...report.sources[0].stages, ...report.derive].map(line)
  const names = [...new Set(report.sources.flatMap(source => source.stages.map(stage => stage.stage)))]
  const folded = names.map((name): StageLine => {
    const stages = report.sources.flatMap(source => source.stages.filter(stage => stage.stage === name))
    const count = (status: StageRun['status']) => stages.filter(stage => stage.status === status).length
    const [ran, failed, skipped] = [count('ran'), count('failed'), count('skipped')]
    const added = stages.reduce((sum, stage) => sum + stage.new, 0)
    const says = !ran && !failed ? 'Not part of this run'
      : [ran && `${plural(ran, 'source')}${added ? ` · ${number(added)} new` : ''}`, failed && `${number(failed)} failed`, skipped && `${number(skipped)} left out`].filter(Boolean).join(' · ')
    return { stage: name, status: failed ? 'failed' : ran ? 'ran' : 'skipped', says, seconds: stages.reduce((sum, stage) => sum + stage.elapsed_secs, 0) }
  })
  return [...folded, ...report.derive.map(line)]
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
