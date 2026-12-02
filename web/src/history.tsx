import React from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { getRouteApi } from '@tanstack/react-router'
import { ChevronRight, RotateCcw } from 'lucide-react'
import { api, type RunAttempt } from './api'
import { queries } from './queries'
import { useJobs, useOpenJob } from './jobs'
import { activeJobs } from './job-state'
import { number, plural, seconds, sourcesPhrase, when } from './format'
import { Empty, ErrorBox, Hint, PageHeader, Pager, Pulse, Spinner } from './ui'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Sheet, SheetContent, SheetDescription, SheetTitle } from '@/components/ui/sheet'

const route = getRouteApi('/_workspace/_admin/history')

export function CollectionHistory() {
  const search = route.useSearch()
  const navigate = route.useNavigate()
  const { data, error, isPlaceholderData } = useQuery(queries.collectionHistory(search))
  const open = useOpenJob()
  const live = activeJobs(useJobs()).find(job => job.kind === 'run')
  const filter = (next: Partial<typeof search>) => navigate({ search: { ...search, ...next, page: 1 } })
  const pages = data ? Math.max(1, Math.ceil(data.total / data.page_size)) : 1
  return <>
    <PageHeader title="Collection history" detail={data ? plural(data.total, 'attempt') : undefined} hint="Every collection attempt, manual or scheduled. Classifier runs are listed separately under Runs.">
      {/* A typed filter applies on Enter, a picked one at once. The last box opens one attempt by its run id. */}
      <form className="grid w-full grid-cols-2 gap-2 sm:flex sm:w-auto" onSubmit={event => {
        event.preventDefault()
        const values = new FormData(event.currentTarget)
        const run = String(values.get('run') || '').trim()
        if (run) navigate({ search: { ...search, run } })
        else filter({ source: String(values.get('source') || '').trim(), schedule: String(values.get('schedule') || '').trim() })
      }}>
        <Input name="source" aria-label="Source" defaultValue={search.source} key={`source-${search.source}`} placeholder="Source" className="sm:w-36" />
        <Input name="schedule" aria-label="Schedule" defaultValue={search.schedule} key={`schedule-${search.schedule}`} placeholder="Schedule" className="sm:w-36" />
        <select aria-label="Outcome" value={search.outcome} onChange={event => filter({ outcome: event.target.value })} className="h-9 min-w-0 rounded-md border border-input bg-background px-2.5 text-sm shadow-xs">
          <option value="">Any outcome</option><option value="ok">OK</option><option value="failed">Not OK</option><option value="partial">Partial</option><option value="interrupted">Interrupted</option><option value="skipped">Skipped</option>
        </select>
        <Input name="run" aria-label="Open an attempt by run id or prefix" placeholder="Run id" className="font-mono text-[13px] sm:w-32" />
        <button type="submit" className="sr-only">Apply</button>
      </form>
    </PageHeader>
    <div className="grid grid-cols-1 gap-6">
      {data?.running && <button type="button" disabled={!live} onClick={() => live && open(live.id)} className="flex min-w-0 items-center gap-2.5 rounded-lg border bg-card px-3.5 py-3 text-left text-sm enabled:hover:bg-hover">
        <span className="text-flame"><Pulse /></span>
        <span className="min-w-0 flex-1 truncate" title={data.running.sources?.join(', ')}><b className="font-medium text-flame-ink">Collecting {data.running.sources?.length ? sourcesPhrase(data.running.sources) : 'every enabled source'}</b><span className="text-muted-foreground"> · since {when(data.running.started_at)}</span></span>
      </button>}
      {error && <ErrorBox error={error} />}
      <section className={isPlaceholderData ? 'opacity-60' : ''}>
        <div className={`${ROW} h-9 py-0 text-xs font-medium text-muted-foreground max-md:hidden`}>
          <span>Started</span><span>Scope</span><span>Outcome</span><span>Added</span><span>Lost</span><span className="justify-self-end">Elapsed</span>
        </div>
        {!data && !error && <div className="flex items-center gap-2 border-t py-6 text-sm text-muted-foreground"><Spinner /> Reading the journal…</div>}
        {data?.attempts.map(attempt => <AttemptRow key={attempt.run_id} attempt={attempt} onOpen={() => navigate({ search: { ...search, run: attempt.run_id } })} />)}
        {data && !data.attempts.length && <Empty>No collection attempts match these filters.</Empty>}
        {data && pages > 1 && <Pager page={data.page} pages={pages} onPage={page => navigate({ search: { ...search, page } })} />}
      </section>
    </div>
    {search.run && <AttemptDetail id={search.run} onClose={() => navigate({ search: { ...search, run: '' } })} busy={Boolean(data?.running)} />}
  </>
}

/** One attempt and the header share these columns. A narrow screen sets the same facts as two lines. */
const ROW = 'grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1 border-b py-3 text-[13px] md:grid-cols-[132px_minmax(0,1fr)_104px_minmax(0,1.3fr)_minmax(0,1.3fr)_84px] md:px-2'

const outcomeDot: Record<RunAttempt['outcome'], string> = { ok: 'bg-moss', partial: 'bg-flame', failed: 'bg-destructive', skipped: 'bg-stone', interrupted: 'bg-flame' }

/** Only what moved: `3,536 documents · 12 chunks`. A dash when nothing did. */
const moved = (values: Record<string, number>) => Object.entries(values).filter(([, count]) => count > 0).map(([label, count]) => `${number(count)} ${label}`).join(' · ') || '—'

/** One attempt in a line: when, over what, how it ended and what it changed. The row opens the attempt. */
function AttemptRow({ attempt, onOpen }: { attempt: RunAttempt; onOpen: () => void }) {
  return <button type="button" onClick={onOpen} className={`${ROW} w-full text-left hover:bg-hover`}>
    <span className="font-medium tabular-nums max-md:order-1">{when(attempt.started_at)}</span>
    <span className="grid min-w-0 max-md:order-3 max-md:col-span-2"><span className="truncate" title={attempt.sources?.join(', ')}>{scope(attempt)}</span><span className="truncate text-xs text-muted-foreground">{trigger(attempt)}</span></span>
    <span className="inline-flex items-center gap-2 max-md:order-2"><span className={`size-1.5 rounded-full ${outcomeDot[attempt.outcome]}`} />{attempt.outcome}</span>
    <span className="truncate text-muted-foreground max-md:hidden">{moved(attempt.added)}</span>
    <span className="truncate text-muted-foreground max-md:hidden">{moved(attempt.subtracted)}</span>
    <span className="justify-self-end tabular-nums text-muted-foreground max-md:hidden">{elapsed(attempt)}</span>
  </button>
}

/** One attempt in full, in a drawer over the list: what it covered, what it changed, its report, and running the same scope again. */
function AttemptDetail({ id, onClose, busy }: { id: string; onClose: () => void; busy: boolean }) {
  const { data, error } = useQuery(queries.collectionAttempt(id))
  const open = useOpenJob()
  const client = useQueryClient()
  const rerun = useMutation({ mutationFn: () => api.rerunCollection(data!.attempt.run_id), onSuccess: ({ run_id }) => {
    open(run_id)
    client.invalidateQueries({ queryKey: ['collection-history'] })
    client.invalidateQueries({ queryKey: ['sources'] })
  } })
  const attempt = data?.attempt
  return <Sheet open onOpenChange={next => !next && onClose()}>
    <SheetContent side="right" onOpenAutoFocus={event => { event.preventDefault(); (event.currentTarget as HTMLElement).focus() }} className="flex w-full flex-col gap-0 p-0 outline-none sm:max-w-[520px]">
      <div className="grid gap-1.5 border-b px-5 pt-5 pb-4 pr-12">
        <span className="inline-flex items-center gap-2 text-xs font-medium text-muted-foreground">{attempt && <><span className={`size-1.5 rounded-full ${outcomeDot[attempt.outcome]}`} /><span className="first-letter:uppercase">{attempt.outcome}</span><span className="font-normal">{elapsed(attempt)}</span></>}</span>
        <SheetTitle className="text-xl leading-8 font-semibold tabular-nums">{attempt ? when(attempt.started_at) : 'Collection attempt'}</SheetTitle>
        <SheetDescription className="truncate text-[13px]" title={attempt?.sources?.join(', ')}>{attempt ? `${scope(attempt)} · ${trigger(attempt)}` : id}</SheetDescription>
      </div>
      <div className="grid min-h-0 flex-1 content-start gap-6 overflow-y-auto px-5 py-5">
        {error && <ErrorBox error={error} />}
        {!attempt && !error && <div className="flex items-center gap-2 text-sm text-muted-foreground"><Spinner /> Reading the attempt…</div>}
        {attempt && <>
          {attempt.detail && <p className="text-sm whitespace-pre-wrap wrap-anywhere">{attempt.detail}</p>}
          <div className="grid grid-cols-2 gap-6">
            <Counts title="Added" values={attempt.added} />
            <Counts title="Lost" values={attempt.subtracted} hint="Vanished means no longer listed. Gone means HTTP 404 or 410. Blocked and errored describe requests. None of these mean a stored document was deleted." />
          </div>
          <dl className="grid grid-cols-[88px_minmax(0,1fr)] gap-y-1.5 text-[13px] [&_dd]:wrap-anywhere [&_dt]:text-muted-foreground">
            <dt>Run id</dt><dd className="font-mono text-xs leading-5">{attempt.run_id}</dd>
            <dt>Started</dt><dd>{attempt.started_at}</dd>
            <dt>Finished</dt><dd>{attempt.finished_at}</dd>
            {attempt.due_at && <><dt>Due</dt><dd>{attempt.due_at}</dd></>}
          </dl>
          {attempt.report != null && <details className="group"><summary className="flex cursor-pointer list-none items-center gap-2 text-[13px] text-muted-foreground hover:text-foreground"><ChevronRight className="size-3.5 transition-transform group-open:rotate-90" />Full report</summary><pre className="mt-3 max-h-96 overflow-auto rounded-md bg-terminal p-3 font-mono text-xs text-terminal-ink">{JSON.stringify(attempt.report, null, 2)}</pre></details>}
        </>}
      </div>
      {attempt && <div className="grid gap-2 border-t px-5 py-3">
        {rerun.error && <ErrorBox error={rerun.error} />}
        <div className="flex items-center gap-2">
          <span className="min-w-0 flex-1 text-xs text-muted-foreground">{busy ? 'Another collection is running. Wait for it to finish.' : 'Runs the same sources with today\'s settings.'}</span>
          <Button size="sm" variant="outline" disabled={busy || rerun.isPending} onClick={() => rerun.mutate()}>{rerun.isPending ? <Spinner /> : <RotateCcw />}Run again</Button>
        </div>
      </div>}
    </SheetContent>
  </Sheet>
}

const scope = (attempt: RunAttempt) => attempt.sources?.length ? sourcesPhrase(attempt.sources) : 'Every enabled source'
const trigger = (attempt: RunAttempt) => attempt.trigger === 'manual' ? 'Manual' : `${attempt.trigger === 'catch_up' ? 'Catch-up' : 'Scheduled'} · ${attempt.schedule ?? 'unknown schedule'}`
const elapsed = (attempt: RunAttempt) => seconds(Date.parse(attempt.finished_at) - Date.parse(attempt.started_at))

/** A set of counts under a title, the ones that moved in ink and the rest quiet. */
function Counts({ title, values, hint }: { title: string; values: Record<string, number>; hint?: string }) {
  return <div className="grid content-start gap-1.5">
    <h3 className="flex items-center gap-1 text-xs font-medium text-muted-foreground">{title}{hint && <Hint>{hint}</Hint>}</h3>
    <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-2.5 gap-y-1 text-[13px]">{Object.entries(values).map(([label, count]) => <React.Fragment key={label}><dd className={`text-right font-medium tabular-nums ${count ? '' : 'text-muted-foreground/60'}`}>{number(count)}</dd><dt className={count ? '' : 'text-muted-foreground/60'}>{label}</dt></React.Fragment>)}</dl>
  </div>
}
