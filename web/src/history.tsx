import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { getRouteApi, Link } from '@tanstack/react-router'
import { Check, ChevronLeft, ChevronRight, CircleCheck, CircleDashed, CircleX, Copy, RotateCcw, Search } from 'lucide-react'
import { api, type RunReport } from './api'
import { AttemptRow, attemptElapsed, attemptReason, attemptScope, attemptStory, attemptTrigger, outcomes, stageFailure, stageLines, stageName } from './attempts'
import { SourceIcon } from './host-icon'
import { queries } from './queries'
import { useJobs, useOpenJob } from './jobs'
import { activeJobs } from './job-state'
import { number, plural, seconds, sourcesPhrase } from './format'
import { Copyable, Empty, ErrorBox, IconButton, LIST_ROW, PageHeader, Pager, Pulse, SectionHead, Segmented, Spinner, When } from './ui'
import { Skeleton } from '@/components/ui/skeleton'
import { Input } from '@/components/ui/input'

const route = getRouteApi('/_workspace/_admin/history')

const OUTCOMES: Array<[string, string]> = [['', 'All'], ['ok', 'Finished'], ['failed', 'Not finished'], ['skipped', 'Skipped']]

/** History before the journal arrives: the real header, and a line a collection. */
/** What the page is for, said behind the mark beside its title. */
const HINT = 'Every time collection ran, by hand or on a schedule, and what it changed. Classifier runs are under Runs.'

export function HistorySkeleton() {
  return <div aria-busy>
    <PageHeader title="History" detail=" " hint={HINT}>
      <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto"><Skeleton className="h-8 w-72 max-w-full rounded-lg" /><Skeleton className="h-9 basis-full sm:w-48 sm:basis-auto" /></div>
    </PageHeader>
    <section className="grid grid-cols-1">
      {Array.from({ length: 12 }, (_, i) => <div key={i} className="grid grid-cols-[16px_minmax(0,1fr)_auto] items-center gap-x-3 py-2.5 text-[13px] sm:grid-cols-[16px_150px_minmax(0,1fr)_auto]">
        <Skeleton className="size-4 rounded-full" />
        <span><Skeleton mask="Nov 26, 7:24 AM" /></span>
        <span className="max-sm:hidden"><Skeleton mask={i % 3 ? 'tampa-budget-fy2025 · Added 74 documents' : 'clearwater-meetings · Added 63,425 documents · 417 gone'} /></span>
        <span className="text-xs"><Skeleton mask="Manual" /></span>
      </div>)}
    </section>
  </div>
}

export function CollectionHistory() {
  const search = route.useSearch()
  const navigate = route.useNavigate()
  const { data, error, isPlaceholderData } = useQuery(queries.collectionHistory(search))
  const open = useOpenJob()
  const live = activeJobs(useJobs()).find(job => job.kind === 'run')
  const filter = (next: Partial<typeof search>) => navigate({ search: { ...search, ...next, page: 1 } })
  const pages = data ? Math.max(1, Math.ceil(data.total / data.page_size)) : 1
  if (search.run) return <Attempt id={search.run} busy={Boolean(data?.running)} />
  return <>
    <PageHeader title="History" detail={data ? plural(data.total, 'collection') : undefined} hint={HINT}>
      {/* A typed filter applies on Enter, a picked one at once. */}
      <form className="flex w-full flex-wrap items-center gap-2 sm:w-auto" onSubmit={event => { event.preventDefault(); filter({ source: String(new FormData(event.currentTarget).get('source') || '').trim() }) }}>
        <Segmented small label="How it ended" value={OUTCOMES.some(([value]) => value === search.outcome) ? search.outcome : ''} onChange={outcome => filter({ outcome })} options={OUTCOMES} />
        <label className="relative min-w-0 basis-full sm:w-48 sm:basis-auto">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input name="source" aria-label="Only this source" defaultValue={search.source} key={`source-${search.source}`} placeholder="A source" className="pl-8" />
        </label>
      </form>
    </PageHeader>
    <div className="grid grid-cols-1 gap-5">
      {data?.running && <button type="button" disabled={!live} onClick={() => live && open(live.id)} className="flex min-w-0 items-center gap-2.5 rounded-xl bg-flame-wash px-4 py-3 text-left text-sm enabled:hover:bg-flame-soft">
        <span className="text-flame"><Pulse /></span>
        <span className="min-w-0 flex-1 truncate" title={data.running.sources?.join(', ')}><b className="font-medium text-flame-ink">Collecting {data.running.sources?.length ? sourcesPhrase(data.running.sources) : 'every source'}</b><span className="text-muted-foreground"> · started <When at={data.running.started_at} /></span></span>
        <ChevronRight className="size-4 text-flame-ink" />
      </button>}
      {error && <ErrorBox error={error} />}
      <section className={`grid ${isPlaceholderData ? 'opacity-60' : ''}`}>
        {!data && !error && <div className="flex items-center gap-2 py-6 text-sm text-muted-foreground"><Spinner /> Reading the journal…</div>}
        {data?.attempts.map(attempt => <AttemptRow key={attempt.run_id} attempt={attempt} scope />)}
        {data && !data.attempts.length && <Empty>Nothing matches. Clear a filter to see every collection.</Empty>}
        {data && pages > 1 && <Pager page={data.page} pages={pages} onPage={page => navigate({ search: { ...search, page } })} />}
      </section>
    </div>
  </>
}

/** One collection in full, on a page of its own: how it ended, what it changed, its report, and running the same sources again. */
function Attempt({ id, busy }: { id: string; busy: boolean }) {
  const { data, error } = useQuery(queries.collectionAttempt(id))
  const open = useOpenJob()
  const client = useQueryClient()
  const rerun = useMutation({ mutationFn: () => api.rerunCollection(data!.attempt.run_id), onSuccess: ({ run_id }) => {
    open(run_id)
    client.invalidateQueries({ queryKey: ['collection-history'] })
    client.invalidateQueries({ queryKey: ['sources'] })
  } })
  const attempt = data?.attempt
  const back = <button type="button" onClick={() => history.back()} className="inline-flex items-center gap-1 hover:text-foreground"><ChevronLeft className="size-3.5" />Back</button>
  if (error) return <><PageHeader eyebrow={back} title="Collection" /><ErrorBox error={error} /></>
  if (!attempt) return <><PageHeader eyebrow={back} title="Collection" /><div className="flex items-center gap-2 text-sm text-muted-foreground"><Spinner /> Reading it…</div></>
  const { words, Icon, tone } = outcomes[attempt.outcome]
  const { gained, lost } = attemptStory(attempt)
  const tallies: Array<[string, number]> = [...Object.entries(attempt.added), ...Object.entries(attempt.subtracted)].filter(([, count]) => count > 0)
  const report = attempt.report
  const lines = report ? stageLines(report) : []
  // The stages that were tried and failed, by name: the opening sentence says so, and each says why on its own line below.
  const failed = lines.filter(line => line.status === 'failed').map(line => stageName(line.stage))
  // In a run over several sources, the ones it fetched from: a source it left out has nothing to say.
  const fetched = report && report.sources.length > 1 ? report.sources.map(source => ({ source, did: source.stages.filter(stage => stage.status !== 'skipped') })).filter(row => row.did.length > 0) : []
  return <>
    <PageHeader eyebrow={back} title={attemptScope(attempt)} detail={<span className="inline-flex flex-wrap items-center gap-x-2"><span className="inline-flex items-center gap-1.5 font-medium text-foreground"><Icon className={`size-4 ${tone}`} />{words}</span><When at={attempt.started_at} /><span>· took {attemptElapsed(attempt)} · {attemptTrigger(attempt)}</span></span>}>
      <div className="flex items-center gap-2">
        {report && <CopyReport report={report} />}
        <IconButton label={busy ? 'Another collection is running. Wait for it to finish.' : 'Collect the same sources again, with today\'s settings'} variant="outline" disabled={busy || rerun.isPending} onClick={() => rerun.mutate()}>{rerun.isPending ? <Spinner /> : <RotateCcw />}</IconButton>
      </div>
    </PageHeader>
    <div className="grid max-w-3xl grid-cols-1 gap-9">
      {rerun.error && <ErrorBox error={rerun.error} />}
      <div className="grid gap-5">
        <p className="text-[15px] leading-6">{[gained, lost].filter(Boolean).join('. ')}.{attempt.detail && gained !== attemptReason(attempt.detail) && <span className="text-muted-foreground"> {attemptReason(attempt.detail)}</span>}{failed.length > 0 && <span className="text-destructive"> {failed.join(' and ')} failed.</span>}</p>
        {tallies.length > 0 && <div className="flex flex-wrap gap-x-10 gap-y-4 pt-1">
          {tallies.map(([label, count]) => <span key={label} className="grid"><b className="text-2xl leading-8 font-semibold tracking-[-0.02em] tabular-nums">{number(count)}</b><span className="text-xs text-muted-foreground">{TALLY[label] ?? label}</span></span>)}
        </div>}
      </div>

      {lines.length > 0 && <section className="grid grid-cols-1">
        <SectionHead>What it did</SectionHead>
        {lines.map(line => <div key={line.stage} className="grid grid-cols-[16px_minmax(0,1fr)_auto] items-start gap-x-3 gap-y-0.5 py-2.5 text-[13px] leading-5 sm:grid-cols-[16px_96px_minmax(0,1fr)_auto]">
          <span className="grid h-5 place-items-center">{line.status === 'ran' ? <CircleCheck className="size-4 text-moss" aria-label="Ran" /> : line.status === 'failed' ? <CircleX className="size-4 text-destructive" aria-label="Failed" /> : <CircleDashed className="size-4 text-stone" aria-label="Left out" />}</span>
          <span className={line.status === 'skipped' ? 'text-muted-foreground' : 'font-medium'}>{stageName(line.stage)}</span>
          <span className={`grid min-w-0 gap-0.5 wrap-anywhere max-sm:col-span-2 max-sm:col-start-2 ${line.status === 'skipped' ? 'text-muted-foreground' : ''}`}>{line.error ? <Why error={line.error} /> : <span className={line.status === 'failed' ? 'text-destructive' : ''}>{line.says}</span>}</span>
          <span className="text-xs leading-5 tabular-nums text-muted-foreground max-sm:col-start-3 max-sm:row-start-1">{line.seconds >= 1 ? seconds(line.seconds * 1000) : ''}</span>
        </div>)}
      </section>}

      {fetched.length > 0 && <section className="grid grid-cols-1">
        <SectionHead aside={fetched.length < report!.sources.length ? `${number(fetched.length)} of ${plural(report!.sources.length, 'source')}` : undefined}>By source</SectionHead>
        {fetched.map(({ source, did }) => {
          const last = did.at(-1)!
          return <div key={source.source} className={`relative grid grid-cols-[18px_minmax(0,1fr)_auto] items-center gap-x-3 py-2.5 text-[13px] sm:grid-cols-[18px_200px_minmax(0,1fr)_auto] ${LIST_ROW}`}>
            <SourceIcon source={source.source} size={18} />
            <Link to="/sources/$id" params={{ id: source.source }} className="truncate font-medium after:absolute after:inset-0">{source.source}</Link>
            <span className="grid min-w-0 gap-0.5 max-sm:col-span-2 max-sm:col-start-2">{last.error ? <Why error={last.error} /> : <span className="truncate text-muted-foreground" title={last.summary}>{last.summary}</span>}</span>
            <span className="text-xs tabular-nums text-muted-foreground max-sm:col-start-3 max-sm:row-start-1">{seconds(source.elapsed_secs * 1000)}</span>
          </div>
        })}
      </section>}

      <section className="grid grid-cols-1">
        <SectionHead>Details</SectionHead>
        <dl className="grid grid-cols-[88px_minmax(0,1fr)] gap-y-2 text-[13px] leading-5 [&_dd]:wrap-anywhere [&_dt]:text-muted-foreground">
          <dt>Started</dt><dd>{new Date(attempt.started_at).toLocaleString()}</dd>
          <dt>Finished</dt><dd>{new Date(attempt.finished_at).toLocaleString()}</dd>
          {attempt.due_at && <><dt>Was due</dt><dd>{new Date(attempt.due_at).toLocaleString()}</dd></>}
          {(attempt.sources?.length ?? 0) > 2 && <><dt>Sources</dt><dd><details className="group"><summary className="flex w-fit cursor-pointer list-none items-center gap-1.5 hover:text-foreground">{attemptScope(attempt)}<ChevronRight className="size-3.5 text-muted-foreground transition-transform group-open:rotate-90" /></summary><p className="pt-1.5 leading-6 text-muted-foreground">{attempt.sources!.join(', ')}</p></details></dd></>}
          {report?.config && <><dt>Config</dt><dd className="font-mono text-xs leading-5">{report.config}</dd></>}
          <dt>Run</dt><dd className="font-mono text-xs leading-5">{attempt.run_id}</dd>
        </dl>
      </section>
    </div>
  </>
}

/** Why a stage failed: what the other side said, and under it what Centinel did about it. Plain lines; the mark beside the stage is what is red. Pressing it copies the whole error. */
function Why({ error }: { error: string }) {
  const { what, said } = stageFailure(error)
  // What is copied is the error as the journal holds it, the other side's whole answer included.
  return <Copyable text={error} className="-my-1">
    <span className="wrap-anywhere">{said ?? what}</span>
    {said && <span className="text-xs leading-5 wrap-anywhere text-muted-foreground">{what}</span>}
  </Copyable>
}

/** The whole report as the journal holds it, for an agent or a bug report: copied, not printed. */
function CopyReport({ report }: { report: RunReport }) {
  const [copied, setCopied] = useState(false)
  return <IconButton label={copied ? 'Copied' : 'Copy the full report as JSON'} variant="outline" onClick={() => void navigator.clipboard.writeText(JSON.stringify(report, null, 2)).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1600) })}>{copied ? <Check /> : <Copy />}</IconButton>
}

/** What each count of an attempt means, in words. None of the losses mean a stored document was deleted. */
const TALLY: Record<string, string> = {
  documents: 'documents added', derived: 'texts read', chunks: 'passages indexed',
  vanished: 'no longer listed', gone: 'gone (404 or 410)', blocked: 'requests blocked', errored: 'requests failed',
}
