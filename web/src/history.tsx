import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { getRouteApi } from '@tanstack/react-router'
import { ChevronLeft, ChevronRight, RotateCcw, Search } from 'lucide-react'
import { api } from './api'
import { AttemptRow, attemptElapsed, attemptScope, attemptStory, attemptTrigger, outcomes } from './attempts'
import { queries } from './queries'
import { useJobs, useOpenJob } from './jobs'
import { activeJobs } from './job-state'
import { number, plural, sourcesPhrase } from './format'
import { Empty, ErrorBox, IconButton, PageHeader, Pager, Pulse, Segmented, Spinner, When } from './ui'
import { Input } from '@/components/ui/input'

const route = getRouteApi('/_workspace/_admin/history')

const OUTCOMES: Array<[string, string]> = [['', 'All'], ['ok', 'Finished'], ['failed', 'Not finished'], ['skipped', 'Skipped']]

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
    <PageHeader title="History" detail={data ? plural(data.total, 'collection') : undefined} hint="Every time collection ran, by hand or on a schedule, and what it changed. Classifier runs are under Runs.">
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
  return <>
    <PageHeader eyebrow={back} title={attemptScope(attempt)} detail={<span className="inline-flex flex-wrap items-center gap-x-2"><span className="inline-flex items-center gap-1.5 font-medium text-foreground"><Icon className={`size-4 ${tone}`} />{words}</span><When at={attempt.started_at} /><span>· took {attemptElapsed(attempt)} · {attemptTrigger(attempt)}</span></span>}>
      <IconButton label={busy ? 'Another collection is running. Wait for it to finish.' : 'Collect the same sources again, with today\'s settings'} variant="outline" disabled={busy || rerun.isPending} onClick={() => rerun.mutate()}>{rerun.isPending ? <Spinner /> : <RotateCcw />}</IconButton>
    </PageHeader>
    <div className="grid max-w-3xl grid-cols-1 gap-8">
      {rerun.error && <ErrorBox error={rerun.error} />}
      <p className="text-[15px] leading-6">{[gained, lost].filter(Boolean).join('. ')}.{attempt.detail && gained !== attempt.detail && <span className="text-muted-foreground"> {attempt.detail}</span>}</p>
      {tallies.length > 0 && <div className="flex flex-wrap gap-x-10 gap-y-4">
        {tallies.map(([label, count]) => <span key={label} className="grid"><b className="text-2xl leading-8 font-semibold tracking-[-0.02em] tabular-nums">{number(count)}</b><span className="text-xs text-muted-foreground">{TALLY[label] ?? label}</span></span>)}
      </div>}
      <dl className="grid grid-cols-[88px_minmax(0,1fr)] gap-y-2 text-[13px] [&_dd]:wrap-anywhere [&_dt]:text-muted-foreground">
        <dt>Started</dt><dd>{new Date(attempt.started_at).toLocaleString()}</dd>
        <dt>Finished</dt><dd>{new Date(attempt.finished_at).toLocaleString()}</dd>
        {attempt.due_at && <><dt>Was due</dt><dd>{new Date(attempt.due_at).toLocaleString()}</dd></>}
        <dt>Run id</dt><dd className="font-mono text-xs leading-5">{attempt.run_id}</dd>
      </dl>
      {(attempt.sources?.length ?? 0) > 2 && <details className="group"><summary className="flex cursor-pointer list-none items-center gap-2 text-[13px] text-muted-foreground hover:text-foreground"><ChevronRight className="size-3.5 transition-transform group-open:rotate-90" />Which {attemptScope(attempt)}</summary><p className="mt-2 pl-[22px] text-[13px] leading-6">{attempt.sources!.join(', ')}</p></details>}
      {attempt.report != null && <details className="group"><summary className="flex cursor-pointer list-none items-center gap-2 text-[13px] text-muted-foreground hover:text-foreground"><ChevronRight className="size-3.5 transition-transform group-open:rotate-90" />The full report</summary><pre className="mt-3 max-h-[32rem] overflow-auto rounded-xl bg-terminal p-4 font-mono text-xs text-terminal-ink">{JSON.stringify(attempt.report, null, 2)}</pre></details>}
    </div>
  </>
}

/** What each count of an attempt means, in words. None of the losses mean a stored document was deleted. */
const TALLY: Record<string, string> = {
  documents: 'documents added', derived: 'texts read', chunks: 'passages indexed',
  vanished: 'no longer listed', gone: 'gone (404 or 410)', blocked: 'requests blocked', errored: 'requests failed',
}
