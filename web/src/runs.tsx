import React, { useEffect, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { getRouteApi } from '@tanstack/react-router'
import { ChevronLeft, CircleAlert, CircleCheck, RotateCcw } from 'lucide-react'
import { type OutcomeTotals, type ResultOutcome, type Run, type RunDetailQuery, type RunSummary } from './api'
import { queries, startView } from './queries'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { money, number, plural, seconds, tail } from './format'
import { again, continuable, LiveRun, useRunDetail } from './live'
import { ResultsSection } from './results'
import { DocumentLink, Empty, ErrorBox, LIST_ROW, PageHeader, Pager, Spinner, When } from './ui'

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
      {runs.filter(run => run.status !== 'running').map(run => <HistoryRow key={run.id} summary={run} onOpen={outcome => navigate({ search: { run: run.id, page: search.page, outcome } })} />)}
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
function HistoryRow({ summary, onOpen }: { summary: RunSummary; onOpen: (outcome: ResultOutcome) => void }) {
  const totals = summary.outcomes
  const failed = summary.status === 'failed' || summary.status === 'interrupted' || summary.status === 'stopped'
  const review = totals?.review || 0
  const decided = totals ? FELL.reduce((sum, [key]) => sum + (totals[key] || 0), 0) : 0
  const errors = totals?.errors || 0
  const open = () => onOpen(review ? 'review' : '')
  return <div role="button" tabIndex={0} onClick={open} onKeyDown={event => event.key === 'Enter' && open()} title={`${summary.id} · ${summary.model}`} className={`${ROW} cursor-pointer`}>
    {failed || (errors > 0 && errors === decided) ? <CircleAlert className="size-4 text-destructive" aria-label={failed ? 'Stopped' : 'Every document failed'} /> : <CircleCheck className="size-4 text-moss" aria-label="Finished" />}
    <span className="min-w-0 truncate text-sm"><b className="font-medium">{plural(summary.document_count, 'document')}</b>{summary.asked && <span className="text-muted-foreground"> · {summary.asked}</span>}</span>
    <span className="flex h-1.5 overflow-hidden rounded-full bg-track max-md:hidden" title={totals ? FELL.map(([key]) => `${number(totals[key] || 0)} ${key}`).join(' · ') : undefined}>
      {totals && decided > 0 && FELL.map(([key, colour]) => totals[key] ? <i key={key} className={colour} style={{ width: `${(totals[key] || 0) / decided * 100}%` }} /> : null)}
    </span>
    <span className={`truncate text-[13px] max-md:col-start-2 ${failed || (!review && errors) ? 'text-destructive' : review ? 'font-medium text-flame-ink' : 'text-muted-foreground'}`}>
      {failed ? (continuable(summary) ? 'Stopped · can continue' : `Stopped${summary.error ? ` · ${summary.error}` : ''}`) : review ? `${number(review)} to review` : errors ? plural(errors, 'error') : totals ? 'Nothing to review' : ''}
    </span>
    <When at={summary.created_at} className="text-right text-xs text-muted-foreground max-md:col-start-3 max-md:row-start-1" />
  </div>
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
  return <section className="min-w-0">
    <LiveRun id={run.id} initialRun={run} embedded onOutcome={outcome => setView({ ...view, outcome, page: 1 })}
      actions={<Button variant="outline" disabled={running || repeat.isPending || !inputTotal} onClick={() => repeat.mutate()}><RotateCcw />{repeat.isPending ? 'Starting…' : 'Run again'}</Button>} />
    {repeat.error && <ErrorBox error={repeat.error} />}
    <Tabs defaultValue="results"><TabsList><TabsTrigger value="results">Results</TabsTrigger><TabsTrigger value="questions">Questions</TabsTrigger><TabsTrigger value="inputs">Inputs · {number(inputTotal)}</TabsTrigger><TabsTrigger value="settings">Settings</TabsTrigger></TabsList>
      <TabsContent value="results"><ResultsSection run={run} questions={questions} view={view} setView={setView} loading={loading} /></TabsContent>
      <TabsContent value="questions"><div className="grid gap-3 [&>div]:rounded-md [&>div]:border [&>div]:p-3 [&_h4]:mb-2 [&_h4]:font-mono [&_h4]:text-sm [&_small]:text-muted-foreground [&_p]:text-sm [&_ul]:mt-2 [&_ul]:list-disc [&_ul]:pl-4 [&_li]:text-sm [&_em]:text-xs [&_em]:not-italic [&_em]:text-muted-foreground">{questions.map(question => <div key={question.id}><h4>{question.id} <small>v{question.version} · {question.kind === 'choice' ? 'choice' : 'yes / no'}</small></h4><p>{question.instructions}</p>{question.options?.length ? <ul>{question.options.map(option => <li key={option.id}><b>{option.id}</b> <em>{option.action}</em> {option.description}</li>)}</ul> : null}</div>)}</div></TabsContent>
      <TabsContent value="inputs">{run.scope && <p className="m-2 text-xs text-muted-foreground">A scoped run keeps no list: it covered {run.scope.document ? 'one document' : run.scope.source ? `every document in ${run.scope.source}` : 'the whole corpus'} as the index stood, {number(inputTotal)} at the start.</p>}<div className="grid [&_a]:grid [&_a]:grid-cols-[34px_minmax(0,1fr)] [&_a]:gap-2 [&_a]:p-2 [&_small]:block [&_small]:truncate [&_small]:text-xs [&_small]:text-muted-foreground [&_b]:block [&_b]:truncate [&_b]:text-sm">{(run.inputs || []).map((doc, index) => <DocumentLink doc={doc} key={`${doc.source}:${doc.resource}:${doc.derived_sha}`}><span>{String(index + 1).padStart(2, '0')}</span><div><b>{tail(doc.resource)}</b><small>{doc.source} · {doc.derived_sha}</small></div></DocumentLink>)}</div>{inputTotal > run.inputs.length && <p className="m-2 text-xs text-muted-foreground">The first {number(run.inputs.length)} of {number(inputTotal)} inputs. The run keeps all of them, and “Run again” uses all of them.</p>}</TabsContent>
      <TabsContent value="settings"><dl className="grid grid-cols-[160px_minmax(0,1fr)] text-sm [&_dt]:p-2 [&_dt]:text-muted-foreground [&_dd]:p-2 [&_dd]:wrap-anywhere"><dt>Model</dt><dd>{run.model}</dd><dt>Input tokens</dt><dd>{number(run.input_tokens)}</dd><dt>Cost</dt><dd>{money(run.cost_usd)}</dd><dt>Duration</dt><dd>{seconds(run.duration_ms)}</dd><dt>Throughput</dt><dd>{run.throughput_docs_sec == null ? 'Unknown' : `${run.throughput_docs_sec.toFixed(2)} documents a second`}</dd>{Object.entries(run.settings || {}).map(([key, value]) => <React.Fragment key={key}><dt>{key.replaceAll('_', ' ')}</dt><dd className="font-mono">{typeof value === 'string' ? value || 'Any' : JSON.stringify(value)}</dd></React.Fragment>)}</dl></TabsContent>
    </Tabs>
  </section>
}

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
