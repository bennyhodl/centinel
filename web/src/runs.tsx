import React, { useEffect, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { getRouteApi, Link } from '@tanstack/react-router'
import { ChevronLeft, CircleAlert, CircleCheck, RotateCcw } from 'lucide-react'
import { type OutcomeTotals, type Run, type RunDetailQuery, type RunSummary } from './api'
import { queries, startView } from './queries'
import { Skeleton } from '@/components/ui/skeleton'
import { money, number, plural, seconds, tail } from './format'
import { again, continuable, LiveRun, useRunDetail } from './live'
import { ResultsSection } from './results'
import { SourceIcon } from './host-icon'
import { DocumentLink, Empty, ErrorBox, IconButton, LIST_ROW, PageHeader, Pager, Segmented, shortSha, Spinner, When } from './ui'

const route = getRouteApi('/_workspace/_admin/runs')

export function Runs() {
  const search = route.useSearch()
  const navigate = route.useNavigate()
  const query = useQuery(queries.runs(search.page))
  const [view, setView] = useState<RunDetailQuery>(() => startView(search.outcome))
  useEffect(() => setView(startView(search.outcome)), [search.run, search.outcome])
  const detail = useRunDetail(search.run, view)
  const pages = Math.max(1, Math.ceil((query.data?.total || 0) / (query.data?.page_size || 25)))
  const open = (run: string) => navigate({ search: { run, page: search.page, outcome: '' } })

  if (search.run) return <>
    <button type="button" onClick={() => open('')} className="mb-4 inline-flex items-center gap-1 text-[13px] text-muted-foreground hover:text-foreground"><ChevronLeft className="size-3.5" />Runs</button>
    {detail.error ? <ErrorBox error={detail.error} /> : detail.data ? <RunDetail run={detail.data} view={view} setView={setView} loading={detail.isFetching} /> : <div className="flex items-center gap-2 py-6 text-sm text-muted-foreground"><Spinner /> Reading the run…</div>}
  </>

  const runs = query.data?.runs || []
  const running = runs.filter(run => run.status === 'running')
  const weekAgo = Date.now() - 7 * 86_400_000
  const thisWeek = runs.filter(run => Date.parse(run.created_at) >= weekAgo)
  const spent = thisWeek.reduce((sum, run) => sum + (run.cost_usd || 0), 0)
  return <>
    <PageHeader title="Runs" hint={HINT} detail={query.data ? <>{plural(thisWeek.length, 'run')} this week · {spent ? money(spent) : '$0'}{running.length > 0 && <span className="font-medium text-flame-ink"> · {running.length} scoring now</span>}</> : undefined} />
    {query.error && <ErrorBox error={query.error} />}
    {running.map(run => <LiveRun key={run.id} id={run.id} />)}
    <section className="grid">
      {runs.filter(run => run.status !== 'running').map(run => <HistoryRow key={run.id} summary={run} page={search.page} />)}
      {query.data && !runs.length && <Empty>No runs yet. Start one on the Classifiers page.</Empty>}
      {query.data && pages > 1 && <Pager page={search.page} pages={pages} onPage={page => navigate({ search: { run: '', page, outcome: '' } })} />}
    </section>
  </>
}

const HINT = 'Each run asks Jev your questions about a set of documents. What it decides is live in search as each answer lands.'

/** A run in the ledger: what it covered and asked, how its documents fell, what is left for a person, and when. */
const ROW = `grid grid-cols-[16px_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 py-2.5 md:grid-cols-[16px_minmax(0,1fr)_120px_150px_132px] ${LIST_ROW}`

/** How a run's documents fell, in the colours its page uses: kept in ink, waiting on a person in flame, excluded in stone, failed in red. */
const FELL: Array<[keyof OutcomeTotals, string]> = [['kept', 'bg-foreground'], ['review', 'bg-flame'], ['excluded', 'bg-stone'], ['errors', 'bg-destructive']]

/**
 * A finished run in a line. Every row opens the same way, on the run; a run with
 * documents waiting on a person says so, and opens on those. What can be done with a run
 * (continue it, run it again) is on its page.
 */
function HistoryRow({ summary, page }: { summary: RunSummary; /** The page of the list it sits on, kept in the address so Back returns there. */ page: number }) {
  const totals = summary.outcomes
  const failed = summary.status === 'failed' || summary.status === 'interrupted' || summary.status === 'stopped'
  const review = totals?.review || 0
  const decided = totals ? FELL.reduce((sum, [key]) => sum + (totals[key] || 0), 0) : 0
  const errors = totals?.errors || 0
  return <Link to="/runs" search={{ run: summary.id, page, outcome: review ? 'review' : '' }} title={`${summary.id} · ${summary.model}`} className={`${ROW} outline-none focus-visible:bg-hover`}>
    {failed || (errors > 0 && errors === decided) ? <CircleAlert className="size-4 text-destructive" aria-label={failed ? 'Stopped' : 'Every document failed'} /> : <CircleCheck className="size-4 text-moss" aria-label="Finished" />}
    <span className="min-w-0 truncate text-sm"><b className="font-medium">{plural(summary.document_count, 'document')}</b>{summary.asked && <span className="text-muted-foreground"> · {summary.asked}</span>}</span>
    <span className="flex h-1.5 overflow-hidden rounded-full bg-track max-md:hidden" title={totals ? FELL.map(([key]) => `${number(totals[key] || 0)} ${key}`).join(' · ') : undefined}>
      {totals && decided > 0 && FELL.map(([key, colour]) => totals[key] ? <i key={key} className={colour} style={{ width: `${(totals[key] || 0) / decided * 100}%` }} /> : null)}
    </span>
    <span className={`truncate text-[13px] max-md:col-start-2 ${failed || (!review && errors) ? 'text-destructive' : review ? 'font-medium text-flame-ink' : 'text-muted-foreground'}`}>
      {failed ? (continuable(summary) ? 'Stopped · can continue' : `Stopped${summary.error ? ` · ${summary.error}` : ''}`) : review ? `${number(review)} to review` : errors ? plural(errors, 'error') : totals ? 'Nothing to review' : ''}
    </span>
    <When at={summary.created_at} className="text-right text-xs text-muted-foreground max-md:col-start-3 max-md:row-start-1" />
  </Link>
}

function RunDetail({ run, view, setView, loading }: { run: Run; view: RunDetailQuery; setView: (view: RunDetailQuery) => void; loading: boolean }) {
  const client = useQueryClient()
  const navigate = route.useNavigate()
  const running = run.status === 'running'
  const repeat = useMutation({
    mutationFn: () => again(run),
    onSuccess: response => { client.invalidateQueries({ queryKey: ['runs'] }); navigate({ search: { run: response.id, page: 1, outcome: '' } }) },
  })
  const questions = run.effective_questions?.length ? run.effective_questions : run.questions
  const inputTotal = run.view?.input_total ?? run.inputs.length
  // The results are what the page is for. What was asked, what went in and how it ran are a press away.
  const [show, setShow] = useState<Showing>('results')
  const views = <Segmented small label="What to show of this run" value={show} onChange={setShow} options={[['results', 'Results'], ['questions', plural(questions.length, 'question')], ['inputs', 'Inputs'], ['details', 'Details']]} />
  return <section className="min-w-0">
    <LiveRun id={run.id} initialRun={run} embedded onOutcome={outcome => { setShow('results'); setView({ ...view, outcome, page: 1 }) }}
      actions={<IconButton variant="outline" label={repeat.isPending ? 'Starting…' : 'Run it again, over the same documents'} disabled={running || repeat.isPending || !inputTotal} onClick={() => repeat.mutate()}>{repeat.isPending ? <Spinner /> : <RotateCcw />}</IconButton>} />
    {repeat.error && <ErrorBox error={repeat.error} />}
    {show === 'results'
      ? <ResultsSection run={run} questions={questions} view={view} setView={setView} loading={loading} aside={views} />
      : <div className="grid grid-cols-1 gap-4">
        <div className="flex justify-end">{views}</div>
        {show === 'questions' && <div className="grid grid-cols-1 gap-7">{questions.map(question => <div key={question.id} className="grid gap-1.5">
          <h3 className="flex items-baseline gap-2 font-mono text-[13px] font-medium">{question.id}<span className="font-sans text-xs font-normal text-muted-foreground">v{question.version} · {question.kind === 'choice' ? 'one of a set' : 'yes or no'}{question.when ? ` · asked after ${question.when}` : ''}</span></h3>
          <p className="max-w-[70ch] text-sm leading-6">{question.instructions}</p>
          {question.options?.length ? <dl className="grid max-w-[80ch] grid-cols-1 gap-x-4 gap-y-1.5 pt-1 text-[13px] leading-5 sm:grid-cols-[minmax(0,12rem)_minmax(0,1fr)]">{question.options.map(option => <React.Fragment key={option.id}>
            <dt className="flex items-baseline gap-2 font-mono text-xs font-medium">{option.id}{option.action !== 'keep' && <span className={`font-sans font-normal ${option.action === 'exclude' ? 'text-destructive' : 'text-moss'}`}>{option.action === 'exclude' ? 'excludes' : 'tags'}</span>}</dt>
            <dd className="text-muted-foreground max-sm:pb-2">{option.description}</dd>
          </React.Fragment>)}</dl> : null}
        </div>)}</div>}
        {show === 'inputs' && <div className="grid grid-cols-1">
          {run.scope && <p className="pb-2 text-[13px] text-muted-foreground">A run over a scope keeps no list. It covered {run.scope.document ? 'one document' : run.scope.source ? `every document in ${run.scope.source}` : 'the whole corpus'} as the index stood: {number(inputTotal)} at the start.</p>}
          {(run.inputs || []).map(doc => <DocumentLink doc={doc} key={`${doc.source}:${doc.resource}:${doc.derived_sha}`} className={`flex h-11 min-w-0 items-center gap-3 ${LIST_ROW}`}>
            <SourceIcon source={doc.source} size={16} />
            <span className="min-w-0 shrink-0 truncate text-sm font-medium max-sm:max-w-[60%]">{tail(doc.resource)}</span>
            <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{doc.source}</span>
            <span className="shrink-0 font-mono text-xs text-muted-foreground max-sm:hidden">{shortSha(doc.derived_sha)}</span>
          </DocumentLink>)}
          {inputTotal > run.inputs.length && <p className="pt-2 text-[13px] text-muted-foreground">The first {number(run.inputs.length)} of {number(inputTotal)}. The run keeps all of them, and running it again uses all of them.</p>}
        </div>}
        {show === 'details' && <dl className="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)] gap-x-4 gap-y-2.5 text-[13px] sm:grid-cols-[180px_minmax(0,1fr)] [&_dd]:wrap-anywhere [&_dt]:text-muted-foreground">
          <dt>Model</dt><dd className="font-mono">{run.model}</dd>
          <dt>Input tokens</dt><dd className="tabular-nums">{number(run.input_tokens)}</dd>
          <dt>Cost</dt><dd className="tabular-nums">{money(run.cost_usd)}</dd>
          <dt>Took</dt><dd>{seconds(run.duration_ms)}</dd>
          <dt>Pace</dt><dd>{run.throughput_docs_sec == null ? 'Unknown' : `${run.throughput_docs_sec.toFixed(2)} documents a second`}</dd>
          <dt>Run</dt><dd className="font-mono">{run.id}</dd>
          {Object.entries(run.settings || {}).map(([key, value]) => <React.Fragment key={key}><dt className="first-letter:uppercase">{key.replaceAll('_', ' ')}</dt><dd className="font-mono">{typeof value === 'string' ? value || 'Any' : JSON.stringify(value)}</dd></React.Fragment>)}
        </dl>}
      </div>}
  </section>
}

type Showing = 'results' | 'questions' | 'inputs' | 'details'

/** The ledger before it arrives: the real header, each row masked. */
export function RunsSkeleton() {
  return <div aria-busy>
    <PageHeader title="Runs" hint={HINT} detail=" " />
    <section className="grid">
      {Array.from({ length: 5 }, (_, i) => <div key={i} className={ROW}>
        <Skeleton className="size-4 rounded-full" />
        <span className="truncate text-sm"><Skeleton mask="200 documents · poor_extraction · navigation_shell" /></span>
        <Skeleton className="h-1.5 rounded-full max-md:hidden" />
        <span className="text-[13px] max-md:col-start-2"><Skeleton mask="148 to review" /></span>
        <span className="text-right text-xs max-md:hidden"><Skeleton mask="Sep 17, 4:41 PM" /></span>
      </div>)}
    </section>
  </div>
}
