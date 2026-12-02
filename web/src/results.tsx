import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import React, { useState } from 'react'
import { ArrowDown, ArrowUp, ArrowUpDown, ChevronDown, ExternalLink, X } from 'lucide-react'
import type { Question, ResultOutcome, Run, RunDetailQuery, RunResult } from './api'
import { compact, number, seconds, tail } from './format'
import { SourceIcon } from './host-icon'
import { decisionOf, isChoice, optionScores, policyShort, sortKeys, tagsOf } from './policy'
import { segments } from './live'
import { DecisionBadge, DocumentLink, Empty, IconButton, Pager, ScoreBar, SEGMENT } from './ui'

/** The colour the run's bar gives a decision, so the filter under it is also its legend. */
const colourOf = (outcome: ResultOutcome) => segments.find(segment => segment.outcome === outcome)?.colour

/** How the results can be narrowed, the one that wants a person first. */
const outcomeTabs: Array<{ value: ResultOutcome; label: string; colour?: string; count: (run: Run) => number }> = [
  { value: '', label: 'All', count: run => run.view?.scored ?? 0 },
  { value: 'review', label: 'To review', colour: colourOf('review'), count: run => run.view?.documents.review ?? 0 },
  { value: 'keep', label: 'Kept', colour: colourOf('keep'), count: run => run.view?.documents.kept ?? 0 },
  { value: 'tag', label: 'Tagged', colour: 'bg-moss', count: run => run.view?.documents.tagged ?? 0 },
  { value: 'exclude', label: 'Excluded', colour: colourOf('exclude'), count: run => run.view?.documents.excluded ?? 0 },
  { value: 'not_asked', label: 'Not asked', colour: colourOf('not_asked'), count: run => run.view?.documents.not_asked ?? 0 },
  { value: 'error', label: 'Errors', colour: colourOf('error'), count: run => run.view?.documents.errors ?? 0 },
]

/**
 * One page of a run's results. The server filters and sorts, so a run over the whole
 * corpus never comes to the browser at once. Every column header sorts, and the option a
 * choice landed on sorts by that option's probability when pressed. A row opens to show
 * every probability.
 */
export function ResultsSection({ run, questions, view, setView, loading, aside }: {
  run: Run
  questions: Question[]
  view: RunDetailQuery
  setView: (view: RunDetailQuery) => void
  loading?: boolean
  /** What the page puts at the end of the filter's row. */
  aside?: React.ReactNode
}) {
  const [open, setOpen] = useState<Set<string>>(new Set())
  const total = run.view?.result_total ?? run.results.length
  const pages = Math.max(1, Math.ceil(total / view.page_size))
  const keys = sortKeys(questions)
  const sortBy = (key: string) => setView({
    ...view, page: 1, sort: key,
    direction: view.sort === key ? (effectiveDirection(view) === 'asc' ? 'desc' : 'asc') : defaultDirection(key),
  })
  const toggle = (key: string) => setOpen(current => {
    const next = new Set(current)
    if (next.has(key)) next.delete(key)
    else next.add(key)
    return next
  })
  // Narrowed to one decision, a row has no need to repeat it: the column is left to the tags, when any row has one.
  const decided = !view.outcome || run.results.some(result => tagsOf(result).length > 0)
  const columns = 2 + (decided ? 1 : 0) + questions.length

  // An order no column header names: one option of a choice. It says so, and how to leave it.
  const optionSort = view.sort.includes(':') ? keys.find(([key]) => key === view.sort)?.[1] ?? view.sort : ''

  return <section className="grid gap-3">
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
      <div className="-ml-1 flex min-w-0 flex-wrap items-center gap-0.5" role="tablist" aria-label="Filter by decision">
        {outcomeTabs.map(tab => !tab.value || tab.count(run) > 0 || view.outcome === tab.value ? <button type="button" role="tab" aria-selected={view.outcome === tab.value} key={tab.label} onClick={() => setView({ ...view, outcome: tab.value, page: 1 })}
          className={`${SEGMENT} gap-2 px-2.5 aria-selected:bg-muted aria-selected:shadow-none`}>
          {tab.colour && <i className={`size-2 shrink-0 rounded-[2px] ${tab.colour}`} />}{tab.label}<span className="tabular-nums text-muted-foreground">{number(tab.count(run))}</span>
        </button> : null)}
      </div>
      <span className="flex-1" />
      {optionSort && <span className="inline-flex h-7 items-center gap-1 rounded-full bg-flame-soft pr-1 pl-3 text-xs text-flame-ink">
        Sorted by {optionSort}
        <IconButton size="icon-xs" variant="ghost" label={effectiveDirection(view) === 'asc' ? 'Lowest first. Show highest first' : 'Highest first. Show lowest first'} onClick={() => setView({ ...view, direction: effectiveDirection(view) === 'asc' ? 'desc' : 'asc', page: 1 })}>{effectiveDirection(view) === 'asc' ? <ArrowUp /> : <ArrowDown />}</IconButton>
        <IconButton size="icon-xs" variant="ghost" label="Back to the order they were scored in" onClick={() => setView({ ...view, sort: '', direction: '', page: 1 })}><X /></IconButton>
      </span>}
      {aside}
    </div>

    <div className={`-mx-3 overflow-x-auto [&_table]:min-w-[640px] [&_th]:p-0 [&_tr]:border-b-0! ${loading ? 'opacity-65' : ''}`}>
      <Table>
        <TableHeader><TableRow className="hover:bg-transparent">
          <TableHead className="w-8" aria-label="Open" />
          <SortHeader label="Document" sortKey="resource" view={view} onSort={sortBy} />
          {decided && (view.outcome ? <TableHead className="px-2 text-xs font-normal text-muted-foreground">Tags</TableHead> : <SortHeader label="Decision" sortKey="decision" view={view} onSort={sortBy} />)}
          {questions.map(question => <SortHeader key={question.id} label={question.id} note={isChoice(question) ? ((question.options || []).some(option => option.action === 'exclude') ? 'winner · junk' : 'winner') : `≥ ${question.threshold.toFixed(2)}`} sortKey={question.id} view={view} onSort={sortBy} />)}
        </TableRow></TableHeader>
        <TableBody>
          {run.results.map(result => {
            const key = `${result.source}:${result.resource}:${result.derived_sha}`
            const decision = decisionOf(result)
            const isOpen = open.has(key)
            return <React.Fragment key={key}>
              <TableRow className={`cursor-pointer hover:bg-hover [&>td:first-child]:rounded-l-lg [&>td:last-child]:rounded-r-lg ${isOpen ? 'bg-hover' : ''}`} onClick={() => toggle(key)}>
                <TableCell className="w-8 pl-3 text-muted-foreground [&_svg]:size-4"><ChevronDown className={`transition-transform ${isOpen ? 'rotate-180' : ''}`} /></TableCell>
                <TableCell className="min-w-36 max-w-96 [&_b]:block [&_b]:truncate [&_b]:font-medium [&_small]:block [&_small]:truncate [&_small]:text-xs [&_small]:text-muted-foreground">
                  <b title={result.resource}>{tail(result.resource)}</b>
                  <small><SourceIcon source={result.source} size={12} className="mr-1 align-[-2px]" />{result.source}{result.sampled ? ` · sampled ${compact(result.sampled.sent_chars)} of ${compact(result.sampled.total_chars)} chars` : ''}{(result.attempts || 0) > 1 ? ` · ${result.attempts} requests` : ''}</small>
                </TableCell>
                {decided && <TableCell className="min-w-24"><span className="flex flex-wrap items-center gap-1">{!view.outcome && <DecisionBadge decision={decision} />}{tagsOf(result).map(tag => <span className="inline-flex rounded-full bg-moss-soft px-2 py-0.5 text-xs text-moss" key={tag}>{tag}</span>)}</span></TableCell>}
                {result.error
                  ? <TableCell className="max-w-96 truncate text-xs text-destructive" colSpan={questions.length}>{result.error}</TableCell>
                  : questions.map(question => <TableCell key={question.id}><AnswerCell question={question} result={result} onSort={sortBy} /></TableCell>)}
              </TableRow>
              {isOpen && <TableRow className="hover:bg-transparent [&_td]:px-3 [&_td]:pt-1 [&_td]:pb-4"><TableCell colSpan={columns}><ResultDetail result={result} questions={questions} /></TableCell></TableRow>}
            </React.Fragment>
          })}
        </TableBody>
      </Table>
      {!run.results.length && <Empty>{view.outcome ? 'No document has this decision.' : run.status === 'running' ? 'No answers yet.' : 'This run has no results.'}</Empty>}
    </div>

    {pages > 1 && <Pager page={view.page} pages={pages} onPage={page => setView({ ...view, page })} />}
  </section>
}

const defaultDirection = (key: string): 'asc' | 'desc' => key === 'resource' || key === 'decision' ? 'asc' : 'desc'
const effectiveDirection = (view: RunDetailQuery) => view.direction || defaultDirection(view.sort)

function SortHeader({ label, note, sortKey, view, onSort }: { label: string; note?: string; sortKey: string; view: RunDetailQuery; onSort: (key: string) => void }) {
  const active = view.sort === sortKey
  const direction = effectiveDirection(view)
  const Icon = !active ? ArrowUpDown : direction === 'asc' ? ArrowUp : ArrowDown
  return <TableHead aria-sort={active ? (direction === 'asc' ? 'ascending' : 'descending') : 'none'}>
    <button type="button" className={`group/sort flex w-full items-center gap-1.5 px-2 py-2 text-left text-xs font-normal text-muted-foreground hover:text-foreground [&_svg]:size-3 ${active ? 'font-medium text-foreground' : ''}`} onClick={() => onSort(sortKey)} title={`Sort by ${label}${note ? ` (${note})` : ''}`}>
      <span className="truncate">{label}</span><Icon className={active ? 'text-flame-ink' : 'opacity-0 group-hover/sort:opacity-100'} />
    </button>
  </TableHead>
}

function toneOf(result: RunResult, question: Question) {
  const outcome = result.outcomes?.[question.id]
  return outcome?.excluded ? 'exclude' : outcome?.review ? 'review' : outcome?.tags?.length ? 'tag' : ''
}

function AnswerCell({ question, result, onSort }: { question: Question; result: RunResult; onSort: (key: string) => void }) {
  const tone = toneOf(result, question)
  if (!isChoice(question)) {
    const score = result.answers[question.id]
    return score == null ? <span className="text-muted-foreground">—</span> : <ScoreBar value={score} threshold={question.threshold} review={question.review} tone={tone} />
  }
  const outcome = result.outcomes?.[question.id]
  const top = outcome?.top || result.choices?.[question.id]?.choice
  if (!top) return <span className="text-muted-foreground">—</span>
  const option = question.options?.find(candidate => candidate.id === top)
  const score = result.answers[`${question.id}:${top}`] ?? 0
  return <button type="button" title={`Sort by how likely ${top} is`} onClick={event => { event.stopPropagation(); onSort(`${question.id}:${top}`) }} className="inline-grid grid-cols-[auto_auto] gap-x-2 rounded-md bg-secondary px-2 py-1 text-left hover:bg-track [&_small]:col-span-full [&_small]:text-xs">
    <span className="max-w-32 truncate text-xs font-medium">{top}</span>
    <span className="text-xs tabular-nums text-muted-foreground">{score.toFixed(2)}</span>
    {outcome?.exclusion != null && option?.action !== 'exclude' && outcome.exclusion >= 0.05 && <small>junk {outcome.exclusion.toFixed(2)}</small>}
  </button>
}

function ResultDetail({ result, questions }: { result: RunResult; questions: Question[] }) {
  return <div className="grid gap-3 [&_footer]:flex [&_footer]:flex-wrap [&_footer]:items-center [&_footer]:gap-3 [&_footer]:text-xs [&_footer]:text-muted-foreground">
    {result.error && <p className="wrap-anywhere text-xs text-destructive">{result.error}</p>}
    {!result.error && <div className="grid grid-cols-[repeat(auto-fit,minmax(280px,1fr))] gap-3">{questions.map(question => {
      const outcome = result.outcomes?.[question.id]
      if (!outcome) return <div className="grid content-start gap-2 rounded-md border border-dashed p-3 text-xs text-muted-foreground [&_h4]:font-mono [&_h4]:font-semibold [&_h4]:text-foreground" key={question.id}>
        <h4>{question.id}</h4><p>Not asked: {question.when ? <>this document’s answer did not lead to <code>{question.when}</code>.</> : 'no answer.'}</p>
      </div>
      return <div className="grid content-start gap-2 rounded-md border bg-card p-3 [&_h4]:flex [&_h4]:flex-col [&_h4]:font-mono [&_h4]:text-xs [&_h4]:font-semibold [&_small]:font-normal [&_small]:text-muted-foreground [&_p]:text-xs" key={question.id}>
        <h4>{question.id}<small>{policyShort(question)}</small></h4>
        {isChoice(question)
          ? <ul className="grid gap-1 [&_li]:grid [&_li]:grid-cols-[140px_minmax(0,1fr)] [&_li]:items-center [&_li]:gap-2 [&_li]:text-xs">{optionScores(question, result).map(({ option, score }) => <li key={option.id} className={`${option.id === outcome?.top ? 'font-semibold' : ''}`}>
              <span className="truncate font-mono [&_em]:ml-1 [&_em]:text-xs [&_em]:not-italic [&_em]:text-muted-foreground">{option.id}<em>{option.action === 'keep' ? '' : option.action}</em></span>
              <ScoreBar value={score} threshold={option.action === 'keep' ? undefined : question.threshold} tone={option.id === outcome?.top ? toneOf(result, question) || 'won' : ''} />
            </li>)}</ul>
          : <ScoreBar value={result.answers[question.id] ?? 0} threshold={question.threshold} review={question.review} tone={toneOf(result, question)} />}
        {outcome?.exclusion != null && <p className="text-muted-foreground">Exclude options together: <b>{outcome.exclusion.toFixed(2)}</b></p>}
        {result.choices?.[question.id]?.confidence != null && <p className="text-muted-foreground">Jev confidence {result.choices[question.id].confidence!.toFixed(2)}</p>}
      </div>
    })}</div>}
    <footer>
      <span>{seconds(result.duration_ms)}</span>
      {result.attempts != null && <span>{number(result.attempts)} {result.attempts === 1 ? 'request' : 'requests'}</span>}
      {result.sampled && <span>Jev saw {compact(result.sampled.sent_chars)} of {compact(result.sampled.total_chars)} characters</span>}
      <span className="font-mono">{result.derived_sha.slice(0, 12)}</span>
      <DocumentLink doc={result} className="ml-auto inline-flex items-center gap-1 font-medium hover:underline [&_svg]:size-3">Open document<ExternalLink /></DocumentLink>
    </footer>
  </div>
}
