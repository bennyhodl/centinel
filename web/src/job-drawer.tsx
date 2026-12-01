import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { Link } from '@tanstack/react-router'
import { useMutation, useQuery } from '@tanstack/react-query'
import { Square } from 'lucide-react'
import { api, type JobEvent, type JobItem, type JobPart, type JobState, type RunResult } from './api'
import { activeParts, jobTitle, partOver, partStage, succeeded } from './job-state'
import { clock, number, seconds, tail } from './format'
import { SourceIcon } from './host-icon'
import { answerSummary } from './policy'
import { queries } from './queries'
import { Bar, useJobs } from './jobs'
import { DocumentLink, IconButton, Spinner } from './ui'
import { Button } from '@/components/ui/button'
import { Sheet, SheetContent, SheetDescription, SheetTitle } from '@/components/ui/sheet'

type Counted = Pick<JobState, 'done' | 'total' | 'outcome'>

const count = (job: Counted) => job.total ? `${number(job.done ?? 0)}/${number(job.total)}` : ''
const apart = (job: JobState) => !job.step && !job.outcome && activeParts(job).length > 0
const verdictTone: Record<JobItem['verdict'], string> = { ok: 'text-[#8FB58A]', warn: 'text-[#E8A65A]', missing: 'text-[#E8A65A]', fail: 'text-[#E57D6E]' }

/**
 * One job as it happens, line by line, on the clock of the process running it: the stage it is in, the
 * item in hand, how far through its work list, and every page or document it finished,
 * failures in their own colour. A classifier run also reads its answers from the run, so
 * a scored line says what Jev decided.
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

  return <Sheet open onOpenChange={open => !open && onClose()}>
    {/* The drawer takes the focus, not its first button: a ring on the first source read as that source being picked. */}
    <SheetContent side="right" onOpenAutoFocus={event => { event.preventDefault(); (event.currentTarget as HTMLElement).focus() }} className="flex w-full flex-col gap-0 p-0 outline-none sm:max-w-[560px]">
      <div className="grid gap-3.5 border-b px-6 pt-6 pb-5">
        <span className={`inline-flex items-center gap-2 text-[11px] font-semibold uppercase tracking-[0.08em] ${running ? 'text-flame-ink' : job.outcome === 'failed' ? 'text-destructive' : 'text-muted-foreground'}`}>
          {running && <span className="size-2 rounded-full bg-flame shadow-[0_0_0_4px_var(--flame-halo)]" />}
          {running ? 'Working' : job.outcome} · {job ? seconds((job.finished_at ?? Date.now()) - job.started_at) : ''}
        </span>
        <SheetTitle className="font-serif text-[30px] leading-8 font-normal">{job ? jobTitle(job) : 'Job'}</SheetTitle>
        <SheetDescription className="font-mono text-xs">{id}{job && ` · ${job.label}`}</SheetDescription>
        {job && !apart(job) && <Bar job={job} />}
        <div className="flex flex-wrap gap-6">
          {job?.total != null && <Count value={`${number(job.done ?? 0)} / ${number(job.total)}`} label={job.message || 'done'} />}
          {totals
            ? <>
              <Count value={number(totals.kept)} label="kept" />
              <Count value={number(totals.tagged)} label="tagged" tone="text-moss" />
              <Count value={number(totals.review)} label="review" tone="text-flame-ink" />
              <Count value={number(totals.excluded)} label="exclude" />
              <Count value={number(totals.errors)} label="errors" tone="text-destructive" />
            </>
            : <>
              <Count value={number(job?.ok ?? 0)} label="ok" tone="text-moss" />
              <Count value={number(job?.failed ?? 0)} label="failed" tone="text-destructive" />
            </>}
        </div>
        {job?.current && <div className="grid gap-0.5 text-xs"><span className="text-muted-foreground">In hand</span><span className="truncate font-mono" title={job.current}>{job.current}</span></div>}
        {job?.error && <p className="text-[13px] text-destructive">{job.error}</p>}
        {parts.length > 0 && <ul className="-mx-2 grid max-h-56 gap-0.5 overflow-y-auto" aria-label="Sources in this run">
          {parts.map(part => <li key={part.name}><PartRow part={part} selected={only === part.name} onSelect={() => setOnly(only === part.name ? undefined : part.name)} /></li>)}
        </ul>}
      </div>
      <div className="flex min-h-0 flex-1 flex-col bg-terminal py-3 font-mono text-xs leading-[22px]">
        <div className="flex justify-between px-5 pb-2 font-sans text-[11px] text-[#B9AE98]"><span>Live log · {!running ? 'finished' : following ? 'following' : 'paused, scroll down to follow'}{only && <> · {only} only <button type="button" className="underline underline-offset-2 hover:text-terminal-ink" onClick={() => setOnly(undefined)}>show all</button></>}</span><span>{job?.step}</span></div>
        <div ref={log} onScroll={event => { const { scrollHeight, scrollTop, clientHeight } = event.currentTarget; setFollowing(scrollHeight - scrollTop - clientHeight < 24) }} className="min-h-0 flex-1 overflow-y-auto">
          {lines.map(line => <LogLine key={line.seq} line={line} part={parts.length > 1 && !only ? line.part : undefined} answer={line.type === 'item' ? answers.get(line.item.address) : undefined} questions={questions} />)}
          {!lines.length && <div className="px-5 text-[#B9AE98]">{!job ? 'This job is not running on this store.' : only ? `Nothing from ${only} in the latest lines.` : 'Waiting for the first event…'}</div>}
        </div>
      </div>
      <div className="flex items-center gap-3 border-t px-6 py-4">
        <span className="flex-1 text-[13px] text-muted-foreground">{run ? `${run.model} · ${number(run.questions.length)} questions` : job?.kind}</span>
        {running && job?.stoppable && <StopJobButton key={job.id} id={job.id} />}
        {classify && <Link to="/runs" search={{ run: id, page: 1, outcome: '' }} onClick={onClose} className="inline-flex h-[34px] items-center rounded-lg px-3.5 text-[13px] font-medium shadow-[inset_0_0_0_1px_var(--input)]">Open run</Link>}
      </div>
    </SheetContent>
  </Sheet>
}

/**
 * One source of a run over several: what it is doing, how far through, how its items
 * went, and the address it has in hand. A click shows its lines of the log alone.
 */
function PartRow({ part, selected, onSelect }: { part: JobPart; selected: boolean; onSelect: () => void }) {
  const over = partOver(part)
  return <button type="button" aria-pressed={selected} onClick={onSelect} className={`grid w-full gap-1 rounded-md px-2 py-1.5 text-left hover:bg-hover ${selected ? 'bg-muted shadow-[inset_0_0_0_1px_var(--rule)]' : ''}`}>
    <span className="flex items-center gap-2 text-[13px]">
      <SourceIcon source={part.name} size={14} />
      <span className="min-w-0 flex-1 truncate font-medium">{part.name}</span>
      <span className={`shrink-0 text-xs ${over ? 'text-muted-foreground' : 'text-flame-ink'}`}>{partStage(part)}</span>
      <span className="w-20 shrink-0 text-right font-mono text-xs text-muted-foreground">{count(part) || `${number(part.ok)} ok`}</span>
      {part.failed > 0 && <span className="shrink-0 font-mono text-xs text-destructive">{number(part.failed)} failed</span>}
    </span>
    {!over && <Bar job={part} thin />}
    {part.current && <span className="truncate font-mono text-[11px] text-muted-foreground" title={part.current}>{tail(part.current)}</span>}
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

function Count({ value, label, tone = '' }: { value: string; label: string; tone?: string }) {
  return <span className="grid gap-0.5"><b className={`text-lg leading-[22px] font-semibold ${tone}`}>{value}</b><span className="max-w-40 truncate text-xs text-muted-foreground">{label}</span></span>
}
