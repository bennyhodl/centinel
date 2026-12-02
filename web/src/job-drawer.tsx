import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { Link } from '@tanstack/react-router'
import { useMutation, useQuery } from '@tanstack/react-query'
import { Square } from 'lucide-react'
import { api, type JobEvent, type JobItem, type JobPart, type JobState, type RunResult } from './api'
import { activeParts, jobScope, jobTitle, partOver, partStage, succeeded } from './job-state'
import { clock, number, percent, seconds, tail } from './format'
import { SourceIcon } from './host-icon'
import { answerSummary } from './policy'
import { queries } from './queries'
import { Bar, useJobs } from './jobs'
import { DocumentLink, IconButton, Spinner } from './ui'
import { Button } from '@/components/ui/button'
import { Sheet, SheetContent, SheetDescription, SheetTitle } from '@/components/ui/sheet'

type Counted = Pick<JobState, 'done' | 'total'>

const count = (job: Counted) => job.total ? `${number(job.done ?? 0)} / ${number(job.total)}` : ''
const apart = (job: JobState) => !job.step && !job.outcome && activeParts(job).length > 0
const verdictTone: Record<JobItem['verdict'], string> = { ok: 'text-[#8FB58A]', warn: 'text-[#E8A65A]', missing: 'text-[#E8A65A]', fail: 'text-[#E57D6E]' }

/**
 * One job as it happens, on the clock of the process running it. The head says what it is
 * and how far along; the log under it takes the rest of the drawer, line by line, failures
 * in their own colour. A run over several sources lists the ones under way, and the rest
 * on request. A classifier run also reads its answers from the run, so a scored line says
 * what Jev decided.
 */
export default function JobDrawer({ id, onClose }: { id: string; onClose: () => void }) {
  const job = useJobs().find(candidate => candidate.id === id)
  const classify = job?.kind === 'classify'
  const detail = useQuery({ ...queries.run(id, { page: 1, page_size: 1 }, 2000), enabled: classify })
  const run = classify ? detail.data : undefined
  const totals = run?.view?.documents
  const questions = run ? (run.effective_questions?.length ? run.effective_questions : run.questions) : []
  const answers = new Map((run?.view?.recent || []).map(result => [result.resource, result]))
  const running = !job || !job.outcome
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
  const whole = job && !apart(job)

  return <Sheet open onOpenChange={open => !open && onClose()}>
    {/* The drawer takes the focus, not its first button: a ring on the first source read as that source being picked. */}
    <SheetContent side="right" onOpenAutoFocus={event => { event.preventDefault(); (event.currentTarget as HTMLElement).focus() }} className="flex w-full flex-col gap-0 p-0 outline-none sm:max-w-[540px]">
      <div className="grid gap-4 px-5 pt-5 pb-4">
        <div className="grid gap-1.5 pr-8">
          <span className={`inline-flex items-center gap-2 text-xs font-medium ${running ? 'text-flame-ink' : job.outcome === 'failed' ? 'text-destructive' : 'text-muted-foreground'}`}>
            {running && <span className="size-1.5 rounded-full bg-flame shadow-[0_0_0_3px_var(--flame-halo)]" />}
            <span className="first-letter:uppercase">{running ? 'Working' : job.outcome}</span>
            {job && <span className="font-normal text-muted-foreground">{seconds((job.finished_at ?? Date.now()) - job.started_at)}</span>}
          </span>
          <SheetTitle className="font-serif text-[26px] leading-8 font-normal">{job ? jobTitle(job) : 'Job'}</SheetTitle>
          <SheetDescription className="truncate text-[13px]" title={job?.label}>{job ? jobScope(job) : id}</SheetDescription>
        </div>
        {whole && <div className="grid gap-1.5">
          <Bar job={job} />
          <div className="flex items-baseline justify-between gap-3 text-xs text-muted-foreground">
            <span className="truncate">{job.total != null && <b className="font-mono font-medium text-foreground">{count(job)}</b>}{job.message && <> · {job.message}</>}</span>
            <span className="shrink-0 font-mono">{percent(job.done, job.total)}</span>
          </div>
        </div>}
        <div className="flex flex-wrap gap-x-5 gap-y-1 text-[13px]">
          {totals
            ? <>
              <Count value={totals.kept} label="kept" />
              <Count value={totals.tagged} label="tagged" tone="bg-moss" />
              <Count value={totals.review} label="to review" tone="bg-flame" />
              <Count value={totals.excluded} label="excluded" />
              <Count value={totals.errors} label="errors" tone="bg-destructive" />
            </>
            : <>
              <Count value={job?.ok ?? 0} label="ok" tone="bg-moss" />
              <Count value={job?.failed ?? 0} label="failed" tone="bg-destructive" />
            </>}
        </div>
        {job?.error && <p className="text-[13px] text-destructive">{job.error}</p>}
      </div>
      {parts.length > 1 && <Parts parts={parts} only={only} onOnly={setOnly} />}
      <div className="flex min-h-0 flex-1 flex-col bg-terminal pt-2.5 pb-3 font-mono text-xs leading-[22px]">
        <div className="flex justify-between gap-3 px-5 pb-1.5 font-sans text-[11px] text-[#B9AE98]">
          <span className="truncate">{!running ? 'Log' : following ? 'Live log' : 'Paused · scroll down to follow'}{only && <> · {only} <button type="button" className="underline underline-offset-2 hover:text-terminal-ink" onClick={() => setOnly(undefined)}>show all</button></>}</span>
          <span className="shrink-0">{job?.step}</span>
        </div>
        <div ref={log} onScroll={event => { const { scrollHeight, scrollTop, clientHeight } = event.currentTarget; setFollowing(scrollHeight - scrollTop - clientHeight < 24) }} className="min-h-0 flex-1 overflow-y-auto">
          {lines.map(line => <LogLine key={line.seq} line={line} part={parts.length > 1 && !only ? line.part : undefined} answer={line.type === 'item' ? answers.get(line.item.address) : undefined} questions={questions} />)}
          {!lines.length && <div className="px-5 text-[#B9AE98]">{!job ? 'This job is not running on this store.' : only ? `Nothing from ${only} in the latest lines.` : 'Waiting for the first event…'}</div>}
        </div>
      </div>
      <div className="flex items-center gap-2 border-t px-5 py-3">
        <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-muted-foreground" title={id}>{run ? `${run.model} · ${number(run.questions.length)} questions` : id}</span>
        {classify && <Button asChild size="sm" variant="outline"><Link to="/runs" search={{ run: id, page: 1, outcome: '' }} onClick={onClose}>Open run</Link></Button>}
        {running && job?.stoppable && <StopJobButton key={job.id} id={job.id} />}
      </div>
    </SheetContent>
  </Sheet>
}

/**
 * The sources of a run over several. The ones under way are what a reader came for, so
 * they are what shows; the finished ones and the ones still waiting are a count until
 * asked for. Picking a source shows its lines of the log alone.
 */
function Parts({ parts, only, onOnly }: { parts: JobPart[]; only?: string; onOnly: (name?: string) => void }) {
  const active = parts.filter(part => part.step !== undefined && !partOver(part))
  const failed = parts.filter(part => part.failed > 0)
  const [show, setShow] = useState<'active' | 'failed' | 'all'>()
  // Until the reader chooses: the sources under way, and nothing once none is.
  const showing = show ?? (active.length ? 'active' : undefined)
  const listed = showing === 'active' ? active : showing === 'failed' ? failed : showing === 'all' ? parts : []
  const tab = (key: 'active' | 'failed' | 'all', label: string, n: number) => n > 0 && <button type="button" aria-pressed={showing === key} onClick={() => setShow(showing === key && key !== 'active' ? 'active' : key)}
    className={`inline-flex h-6 items-center gap-1.5 rounded-full px-2.5 text-xs ${showing === key ? 'bg-foreground text-background' : 'text-muted-foreground hover:bg-muted hover:text-foreground'}`}>{label}<span className="tabular-nums opacity-70">{number(n)}</span></button>
  return <div className="grid gap-1 border-t px-3 py-2.5">
    <div className="flex items-center gap-1 px-2">
      <span className="mr-auto text-xs font-medium text-muted-foreground">Sources</span>
      {tab('active', 'Active', active.length)}
      {tab('failed', 'With failures', failed.length)}
      {tab('all', 'All', parts.length)}
    </div>
    {listed.length > 0 && <ul className="grid max-h-52 gap-px overflow-y-auto" aria-label="Sources in this run">
      {listed.map(part => <li key={part.name}><PartRow part={part} selected={only === part.name} onSelect={() => onOnly(only === part.name ? undefined : part.name)} /></li>)}
    </ul>}
  </div>
}

/**
 * One source of a run over several: what it is doing, how far through, and how its items
 * went. A click shows its lines of the log alone.
 */
function PartRow({ part, selected, onSelect }: { part: JobPart; selected: boolean; onSelect: () => void }) {
  const over = partOver(part)
  const waiting = part.step === undefined
  return <button type="button" aria-pressed={selected} title={part.current} onClick={onSelect} className={`grid w-full gap-1.5 rounded-md px-2 py-1.5 text-left hover:bg-hover ${selected ? 'bg-muted' : ''}`}>
    <span className="flex items-center gap-2 text-[13px]">
      <SourceIcon source={part.name} size={16} />
      <span className={`min-w-0 flex-1 truncate font-medium ${over || waiting ? 'text-muted-foreground' : ''}`}>{part.name}</span>
      {part.failed > 0 && <span className="shrink-0 font-mono text-[11px] text-destructive">{number(part.failed)} failed</span>}
      <span className="shrink-0 font-mono text-[11px] text-muted-foreground">{count(part) || (part.ok ? number(part.ok) : '')}</span>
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

/** One tally of the head: a number and the word for it, with a dot when the word has a colour. */
function Count({ value, label, tone }: { value: number; label: string; tone?: string }) {
  return <span className="inline-flex items-center gap-1.5">
    {tone && <span className={`size-1.5 rounded-full ${value ? tone : 'bg-stone'}`} />}
    <b className="font-semibold tabular-nums">{number(value)}</b><span className="text-muted-foreground">{label}</span>
  </span>
}
