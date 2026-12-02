import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { Link } from '@tanstack/react-router'
import { useMutation, useQuery } from '@tanstack/react-query'
import { ChevronLeft, Square } from 'lucide-react'
import { api, type JobEvent, type JobItem, type JobPart, type JobState, type RunResult } from './api'
import { inParts, jobName, jobProgress, jobScope, jobTitle, outcomeWord, partOver, partStage, partStarted, succeeded } from './job-state'
import { clock, number, percent, seconds, tail } from './format'
import { SourceIcon } from './host-icon'
import { answerSummary } from './policy'
import { queries } from './queries'
import { Bar, useJobs } from './jobs'
import { DocumentLink, IconButton, LIST_ROW, PageHeader, Segmented, Spinner } from './ui'
import { Button } from '@/components/ui/button'

type Counted = Pick<JobState, 'done' | 'total'>

const count = (job: Counted) => job.total ? `${number(job.done ?? 0)} / ${number(job.total)}` : ''
const verdictTone: Record<JobItem['verdict'], string> = { ok: 'text-[#8FB58A]', warn: 'text-[#E8A65A]', missing: 'text-[#E8A65A]', fail: 'text-[#E57D6E]' }

/**
 * One job as it happens, on the clock of the process running it, as a page of its own.
 * The head says what it is and how far along; a run over several sources lists the ones
 * under way, and the rest on request; the log under it goes line by line, failures in
 * their own colour. A classifier run also reads its answers from the run, so a scored
 * line says what Jev decided.
 */
export function JobPage({ id }: { id: string }) {
  const job = useJobs().find(candidate => candidate.id === id)
  const classify = job?.kind === 'classify'
  const detail = useQuery({ ...queries.run(id, { page: 1, page_size: 1 }, 2000), enabled: classify })
  const run = classify ? detail.data : undefined
  const totals = run?.view?.documents
  const questions = run ? (run.effective_questions?.length ? run.effective_questions : run.questions) : []
  const answers = new Map((run?.view?.recent || []).map(result => [result.resource, result]))
  const running = Boolean(job && !job.outcome)
  // One part's lines alone, when the reader picks a part.
  const [only, setOnly] = useState<string>()
  const parts = job?.parts ?? []
  const lines = (job?.log || []).filter(line => !only || line.part === only)
  // Oldest first, like a terminal: the newest line lands at the bottom, and the log follows
  // it until the reader scrolls up, and again once they scroll back down.
  const log = useRef<HTMLDivElement>(null)
  const [following, setFollowing] = useState(true)
  const latest = lines.at(-1)?.seq
  useLayoutEffect(() => {
    if (log.current && following) log.current.scrollTop = log.current.scrollHeight
  }, [following, latest, detail.dataUpdatedAt])
  // A run walking several sources is counted in sources; anything else in its own work.
  const at = job && jobProgress(job)
  const bySource = Boolean(job && inParts(job))
  const back = <button type="button" onClick={() => history.back()} className="inline-flex items-center gap-1 hover:text-foreground"><ChevronLeft className="size-3.5" />Back</button>

  if (!job) return <>
    <PageHeader eyebrow={back} title="Job" />
    <p className="text-sm text-muted-foreground">This job is not running on this store, and it is not among the last few that finished. <span className="font-mono text-xs">{id}</span></p>
  </>

  return <div className="flex flex-col lg:h-[calc(var(--panel-h)-var(--page-y)*2)]">
    <PageHeader eyebrow={back} title={job.outcome ? jobName(job.kind) : jobTitle(job)} detail={<span className="inline-flex flex-wrap items-center gap-x-2" title={job.label}>
      <span className={`inline-flex items-center gap-1.5 font-medium ${running ? 'text-flame-ink' : job.outcome === 'failed' ? 'text-destructive' : ''}`}>{running && <span className="size-1.5 rounded-full bg-flame shadow-[0_0_0_3px_var(--flame-halo)]" />}{running ? 'Working' : outcomeWord(job.outcome ?? '')}</span>
      <span>{seconds((job.finished_at ?? Date.now()) - job.started_at)}</span>
      <span>· {jobScope(job)}</span>
    </span>}>
      <div className="flex items-center gap-2">
        {classify && <Button asChild variant="outline"><Link to="/runs" search={{ run: id, page: 1, outcome: '' }}>Open the run</Link></Button>}
        {running && job.stoppable && <StopJobButton key={job.id} id={job.id} />}
      </div>
    </PageHeader>
    {job.error && <p className="mb-5 text-sm text-destructive">{job.error}</p>}
    <div className="grid min-h-0 flex-1 grid-cols-1 gap-8 lg:grid-cols-[minmax(0,380px)_minmax(0,1fr)]">
      <div className="grid min-h-0 content-start gap-7 lg:overflow-y-auto lg:pr-1">
        <div className="grid gap-2">
          <div className="flex items-baseline justify-between gap-3"><b className="text-3xl leading-9 font-semibold tracking-[-0.02em] tabular-nums">{percent(at?.done, at?.total) || (job.outcome ? '100%' : '—')}</b><span className="truncate text-xs text-muted-foreground">{bySource ? '' : job.message}</span></div>
          <Bar job={{ ...at, outcome: job.outcome }} />
          {at && <span className="text-[13px] text-muted-foreground tabular-nums">{bySource ? `${number(parts.filter(partOver).length)} of ${number(parts.length)} sources done` : `${number(at.done)} of ${number(at.total)}`}</span>}
        </div>
        <div className="flex flex-wrap gap-x-6 gap-y-3">
          {totals
            ? <>
              <Count value={totals.kept} label="kept" />
              <Count value={totals.tagged} label="tagged" tone="text-moss" />
              <Count value={totals.review} label="to review" tone="text-flame-ink" />
              <Count value={totals.excluded} label="excluded" />
              <Count value={totals.errors} label="errors" tone="text-destructive" />
            </>
            : <>
              <Count value={job.ok} label="went through" tone="text-moss" />
              <Count value={job.failed} label="failed" tone="text-destructive" />
            </>}
        </div>
        {parts.length > 1 && <Parts parts={parts} only={only} onOnly={setOnly} />}
      </div>
      <div className="flex min-h-80 flex-col overflow-hidden rounded-xl bg-terminal pt-3 pb-3 font-mono text-xs leading-[22px] max-lg:h-[70svh]">
        <div className="flex justify-between gap-3 px-5 pb-2 font-sans text-[11px] text-[#B9AE98]">
          <span className="truncate">{!running ? 'Log' : following ? 'Live log' : 'Paused · scroll down to follow'}{only && <> · {only} <button type="button" className="underline underline-offset-2 hover:text-terminal-ink" onClick={() => setOnly(undefined)}>show all</button></>}</span>
          <span className="shrink-0">{job.step}</span>
        </div>
        <div ref={log} onScroll={event => { const { scrollHeight, scrollTop, clientHeight } = event.currentTarget; setFollowing(scrollHeight - scrollTop - clientHeight < 24) }} className="min-h-0 flex-1 overflow-y-auto">
          {lines.map(line => <LogLine key={line.seq} line={line} part={parts.length > 1 && !only ? line.part : undefined} answer={line.type === 'item' ? answers.get(line.item.address) : undefined} questions={questions} />)}
          {!lines.length && <div className="px-5 text-[#B9AE98]">{only ? `Nothing from ${only} in the latest lines.` : 'Waiting for the first event…'}</div>}
        </div>
      </div>
    </div>
  </div>
}

/**
 * The sources of a run over several. The ones under way are what a reader came for, so
 * they are what shows; the finished ones and the ones still waiting are a count until
 * asked for. Picking a source shows its lines of the log alone.
 */
function Parts({ parts, only, onOnly }: { parts: JobPart[]; only?: string; onOnly: (name?: string) => void }) {
  const active = parts.filter(partStarted)
  const failed = parts.filter(part => part.failed > 0)
  const [show, setShow] = useState<'active' | 'failed' | 'all'>()
  // Until the reader chooses: the sources under way, else the ones that failed, else none of them.
  const showing = show ?? (active.length ? 'active' : failed.length ? 'failed' : undefined)
  const listed = showing === 'active' ? active : showing === 'failed' ? failed : showing === 'all' ? parts : []
  const options: Array<['active' | 'failed' | 'all' | '', string]> = [['active', `Active ${number(active.length)}`], ['failed', `Failed ${number(failed.length)}`], ['all', `All ${number(parts.length)}`]]
  return <div className="grid min-w-0 gap-2">
    <div className="flex items-center justify-between gap-3">
      <h2 className="text-[13px] font-medium">Sources</h2>
      <Segmented small label="Which sources to list" value={showing ?? ''} onChange={value => setShow(value || undefined)} options={options.filter(([key]) => key === 'all' || (key === 'active' ? active.length : failed.length) > 0)} />
    </div>
    <ul className="grid gap-px" aria-label="Sources in this run">
      {listed.map(part => <li key={part.name}><PartRow part={part} selected={only === part.name} onSelect={() => onOnly(only === part.name ? undefined : part.name)} /></li>)}
    </ul>
  </div>
}

/**
 * One source of a run over several: what it is doing, how far through, and how its items
 * went. A click shows its lines of the log alone.
 */
function PartRow({ part, selected, onSelect }: { part: JobPart; selected: boolean; onSelect: () => void }) {
  const over = partOver(part)
  const waiting = part.step === undefined
  return <button type="button" aria-pressed={selected} title={part.current} onClick={onSelect} className={`grid w-full gap-1.5 text-left ${LIST_ROW} -mx-2 px-2 py-1.5 ${selected ? 'bg-muted' : ''}`}>
    <span className="flex items-center gap-2 text-[13px]">
      <SourceIcon source={part.name} size={16} />
      <span className={`min-w-0 flex-1 truncate ${over || waiting ? 'text-muted-foreground' : 'font-medium'}`}>{part.name}</span>
      {part.failed > 0 && <span className="shrink-0 text-xs tabular-nums text-destructive">{number(part.failed)} failed</span>}
      <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{count(part) || (part.ok ? number(part.ok) : '')}</span>
      <span className={`w-[4.5rem] shrink-0 text-right text-xs ${over || waiting ? 'text-muted-foreground' : 'text-flame-ink'}`}>{partStage(part)}</span>
    </span>
    {!over && !waiting && <Bar job={part} thin />}
  </button>
}

/** Requests cancellation through the job's own token, at its next item boundary. */
export function StopJobButton({ id, icon }: { id: string; /** Only the icon, named on hover. */ icon?: boolean }) {
  const stop = useMutation({ mutationFn: () => api.stopJob(id) })
  const stopping = stop.isPending || stop.isSuccess
  if (icon) return <IconButton label={stop.error?.message ?? (stopping ? 'Stopping at the next page' : 'Stop the run')} variant="outline" disabled={stopping} onClick={() => stop.mutate()}>{stopping ? <Spinner /> : <Square />}</IconButton>
  return <span className="grid gap-1">
    <Button size="sm" variant="outline" disabled={stopping} onClick={() => stop.mutate()}>
      {stopping ? <Spinner /> : <Square />}{stopping ? 'Stopping' : 'Stop'}
    </Button>
    {stop.error && <span role="alert" className="text-xs text-destructive">{stop.error.message}</span>}
  </span>
}

/** One line of a job's log, on the clock of the process that ran it. A scored line says what Jev decided when its answer and questions are given. */
export function LogLine({ line, part, answer, questions = [] }: {
  line: JobEvent
  /** The part the line came from, shown when a log mixes several. */
  part?: string
  answer?: RunResult
  questions?: Parameters<typeof answerSummary>[0]
}) {
  const row = (word: string, tone: string, body: ReactNode) => <div className="flex gap-3 px-5">
    <span className="w-16 shrink-0 text-[#6B6458]">{clock(line.at)}</span>
    {part && <span className="w-20 shrink-0 truncate text-[#6B6458]" title={part}>{part}</span>}
    <span className={`w-16 shrink-0 truncate ${tone}`}>{word}</span>
    <span className="flex min-w-0 flex-1 gap-3 text-[#B9AE98]">{body}</span>
  </div>
  switch (line.type) {
    case 'started': return row('started', 'text-[#B9AE98]', <span className="truncate">{line.label}</span>)
    case 'step': return row('step', 'text-terminal-ink', <span className="truncate text-terminal-ink">{line.step}</span>)
    case 'note': return row('note', 'text-[#6B6458]', <span className="truncate">{line.message}</span>)
    case 'finished': return row(line.outcome, line.outcome === 'failed' ? 'text-[#E57D6E]' : 'text-[#8FB58A]', <span className="truncate">{line.error}</span>)
    case 'item': {
      const { item } = line
      const said = answer ? answerSummary(questions, answer) : item.detail || (item.produced != null ? `${number(item.produced)} ch` : seconds(item.millis))
      return row(item.tag, verdictTone[item.verdict], <>
        {answer
          ? <DocumentLink doc={answer} className="min-w-0 truncate text-terminal-ink hover:underline">{tail(item.address)}</DocumentLink>
          : <span className={`min-w-0 truncate ${succeeded(item.verdict) ? 'text-terminal-ink' : ''}`} title={item.address}>{item.nested ? '↳ ' : ''}{tail(item.address)}</span>}
        <span className="min-w-0 flex-1 truncate">{said}</span>
      </>)
    }
    default: return null
  }
}

/** One tally: a number you can read across the room, and the word for it. */
function Count({ value, label, tone = '' }: { value: number; label: string; tone?: string }) {
  return <span className="grid"><b className={`text-lg leading-6 font-semibold tabular-nums ${value ? tone : 'text-muted-foreground'}`}>{number(value)}</b><span className="text-xs text-muted-foreground">{label}</span></span>
}
