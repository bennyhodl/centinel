import React, { useEffect, useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { getRouteApi, useNavigate } from '@tanstack/react-router'
import { Check, ChevronRight, FlaskConical, Play, Plus, SlidersHorizontal, Trash2, X } from 'lucide-react'
import { Panel, ReactFlowProvider } from '@xyflow/react'
import { QuestionFlow, type TreeQuestion } from './tree'
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Field, FieldDescription, FieldGroup, FieldLabel } from '@/components/ui/field'
import { api, DEFAULT_MODEL, type ChoiceOption, type CorpusFilters, type Document, type Preset, type Question, type QuestionAction, type RunDetailQuery } from './api'
import { queries } from './queries'
import { SourceIcon } from './host-icon'
import { Picker, SourcePicker } from './picker'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { compact, money, number, plural, seconds, tail } from './format'
import { LiveRun, useRunDetail } from './live'
import { classifierOptions, decisionLabels, decisionOf, estimateRun, isChoice, missingOther, outcomesOf, questionProblem, questionSnapshot, reachOf, tagsOf } from './policy'
import { ResultsSection } from './results'
import { priceOf } from './spend-logic'
import { ErrorBox, Hint, IconButton, Segmented, Spinner } from './ui'

/** The Jev model a run starts with. The one price list prices it. */
const usageOptions: Array<[string, string]> = [['all', 'All usage'], ['included', 'Included'], ['excluded', 'Excluded'], ['pending', 'Pending']]
const actionOptions: Array<[QuestionAction, string]> = [['exclude', 'Exclude'], ['tag', 'Tag'], ['keep', 'Score only']]

type LocalQuestion = TreeQuestion
const newKey = () => globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random()}`
const withKeys = (questions: Question[], previous: LocalQuestion[] = []) => questions.map(question => {
  const before = previous.find(item => item.id === question.id)
  return { ...question, localKey: before?.localKey || newKey(), skip: before?.skip }
})
const stripKey = ({ localKey: _localKey, skip: _skip, ...question }: LocalQuestion): Question => question

const blankNoul = (count: number): Question => ({ id: `question_${count + 1}`, kind: 'noul', instructions: '', version: 0, threshold: 0.9, review: 0.5, action: 'tag' })
const blankChoice = (count: number): Question => ({
  id: `choice_${count + 1}`, kind: 'choice', instructions: '', version: 0, threshold: 0.9, review: 0.5, action: 'tag',
  options: [{ id: 'first_kind', description: '', action: 'tag' }, { id: 'other', description: 'None of the other options fits.', action: 'keep' }],
})


/** A panel that floats on the canvas. */
const CARD = 'rounded-xl bg-background/95 shadow-[0_0_0_1px_var(--rule),0_4px_14px_rgba(26,23,18,0.06)]'

export function Classify() {
  const client = useQueryClient()
  const navigate = useNavigate()
  // A saved run is followed on its own page in Runs.
  const openRun = (id: string) => void navigate({ to: '/runs', search: { run: id, page: 1, outcome: '' } })
  const saved = useQuery(queries.questions())
  // The shipped defaults come from the server, which is also what seeded the saved set,
  // so the page never carries a second copy of the questions.
  const shipped = useQuery(queries.presets())
  const [questions, setQuestions] = useState<LocalQuestion[]>([])
  const [savedQuestions, setSavedQuestions] = useState<Question[] | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [scope, setScope] = useState<'all' | 'sample'>('sample')
  const [sample, setSample] = useState(25)
  const [model, setModel] = useState(DEFAULT_MODEL)
  const [date, setDate] = useState(new Date().toISOString().slice(0, 10))
  const [filters, setFilters] = useState<CorpusFilters>({ search: '', address: '', source: '', usage: 'included', classifier: '', min_score: '0.5', max_score: '' })
  const [output, setOutput] = useState<'record' | 'preview'>('record')
  const [concurrency, setConcurrency] = useState(8)
  const [active, setActive] = useState<{ id: string; preview: boolean } | null>(null)
  // The one button: every indexed document in the corpus or one source, excluded ones too,
  // through the checked questions. The server resolves the scope as the run goes, so there
  // is no count to cap and nothing is paged back to the browser.
  const preset = getRouteApi('/_workspace/_admin/classifiers').useSearch()
  const [classifySource, setClassifySource] = useState(preset.source || '')

  useEffect(() => {
    if (!loaded && saved.data) {
      // The server seeds a new store with the defaults, so an empty saved set is one the
      // operator emptied on purpose; the Add menu offers the presets back.
      setQuestions(withKeys(saved.data.questions))
      setSavedQuestions(saved.data.questions)
      setLoaded(true)
    }
  }, [loaded, saved.data])

  const [editKey, setEditKey] = useState('')
  const [dialog, setDialog] = useState<'' | 'test' | 'run' | 'add'>('')
  const [debouncedFilters, setDebouncedFilters] = useState(filters)
  const [debouncedModel, setDebouncedModel] = useState(model)
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedFilters(filters), 250)
    return () => clearTimeout(timer)
  }, [filters])
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedModel(model), 250)
    return () => clearTimeout(timer)
  }, [model])

  const sourceHosts = useQuery(queries.sourceHosts())
  const available = useQuery({ ...queries.corpus(debouncedFilters, 1, 1), enabled: dialog === 'run' })
  // The scope the canvas stands for: how many documents it holds, and where the ones asked so far landed.
  const standing = useQuery(queries.corpus({ source: classifySource }, 1, 1))
  const sourceNames = useMemo(() => {
    const fromAvailable = available.data?.sources
    if (fromAvailable?.length) return fromAvailable
    return Object.keys(sourceHosts.data ?? {}).sort()
  }, [available.data?.sources, sourceHosts.data])
  const wire = questions.map(stripKey)
  const checked = questions.filter(question => !question.skip)
  const dirty = savedQuestions == null || questionSnapshot(wire) !== questionSnapshot(savedQuestions)
  const problems = questions.map(question => [question.id, questionProblem(question)] as const).filter(([, problem]) => problem)
  const savedById = new Map((savedQuestions || []).map(question => [question.id, question]))
  const isDirty = (question: LocalQuestion) => {
    const before = savedById.get(question.id)
    return !before || questionSnapshot([stripKey(question)]) !== questionSnapshot([before])
  }

  const applySaved = (response: { questions: Question[] }) => {
    setQuestions(current => withKeys(response.questions, current))
    setSavedQuestions(response.questions)
    client.setQueryData(['questions'], response)
    client.invalidateQueries({ queryKey: ['counts'] })
  }
  const save = useMutation({ mutationFn: () => api.saveQuestions(wire), onSuccess: applySaved })

  const total = available.data?.total || 0
  const count = scope === 'all' ? total : Math.min(sample, total)
  const recording = output === 'record'
  const prices = useQuery(queries.prices())
  const rate = priceOf(debouncedModel, prices.data?.prices ?? [])?.input ?? null
  const reach = (question: Question) => reachOf(question, wire, available.data?.facets?.scores)
  const estimate = total ? estimateRun((available.data?.total_chars || 0) * count / total, count, checked.map(stripKey), rate ?? 0, undefined, reach) : null
  // Priced by the server, over the saved questions among the checked ones; an unsaved
  // question is priced once the tree is saved, which the button does on the way.
  const chosenIds = checked.map(question => question.id).filter(id => savedById.has(id))
  const plan = useQuery({ ...queries.plan({ source: classifySource || undefined, questions: chosenIds, model: debouncedModel }), enabled: chosenIds.length > 0 })
  const classifyAll = useMutation({
    mutationFn: async () => {
      let asked = checked.map(stripKey)
      if (dirty) {
        const response = await api.saveQuestions(wire)
        applySaved(response)
        const ids = new Set(asked.map(question => question.id))
        asked = response.questions.filter(question => ids.has(question.id))
      }
      return api.run({ scope: { source: classifySource || undefined }, questions: asked, model, evaluation_date: date, settings: { concurrency } })
    },
    onSuccess: response => { setActive({ id: response.id, preview: false }); openRun(response.id) },
  })
  const run = useMutation({
    mutationFn: async () => {
      let asked = checked.map(stripKey)
      // A saved run needs saved questions. Saving here is one click fewer, and the
      // server still refuses anything it did not version.
      if (recording && dirty) {
        const response = await api.saveQuestions(wire)
        applySaved(response)
        const ids = new Set(asked.map(question => question.id))
        asked = response.questions.filter(question => ids.has(question.id))
      }
      return api.run({
        selection: {
          search: filters.search, address: filters.address, source: filters.source, usage: filters.usage, classifier: filters.classifier,
          ...(filters.classifier ? { min_score: Number(filters.min_score || 0) } : {}),
          ...(filters.classifier && filters.max_score ? { max_score: Number(filters.max_score) } : {}),
          count,
        },
        questions: asked, model, evaluation_date: date, record: recording,
        settings: { concurrency },
      })
    },
    onSuccess: response => {
      setActive({ id: response.id, preview: !recording })
      // A saved run is watched on its page; a preview stays here, beside its scores.
      if (recording) { setDialog(''); openRun(response.id) }
    },
  })
  // So the buttons know when the run ends.
  const activeRun = useRunDetail(active?.id || '', { page: 1, page_size: 1 }, 700)
  const busy = Boolean(active) && (!activeRun.data || activeRun.data.status === 'running')

  const edit = (localKey: string, patch: Partial<LocalQuestion>) => setQuestions(current => current.map(question => question.localKey === localKey ? { ...question, ...patch } : question))
  const blocked = problems.length > 0 || !count || !checked.length || !model.trim() || run.isPending || Boolean(busy)
  const everyQuestion = checked.length === questions.length
  const classifyBlocked = problems.length > 0 || !checked.length || !model.trim() || classifyAll.isPending || Boolean(busy) || !plan.data?.documents
  const label = run.isPending ? 'Starting…' : `${recording ? (dirty ? 'Save and classify' : 'Classify') : 'Preview'} ${plural(count, 'document')}`

  // Renaming a question keeps the follow-ups that hang off its answers.
  const editQuestion = (localKey: string, patch: Partial<LocalQuestion>) => setQuestions(current => {
    const before = current.find(question => question.localKey === localKey)
    const renamed = before && patch.id !== undefined && patch.id !== before.id ? before.id : null
    return current.map(question => {
      if (question.localKey === localKey) return { ...question, ...patch }
      if (renamed && question.when && (question.when === renamed || question.when.startsWith(`${renamed}:`))) return { ...question, when: `${patch.id}${question.when.slice(renamed.length)}` }
      return question
    })
  })
  const editing = questions.find(question => question.localKey === editKey)
  // Deleting a question keeps what hangs off it: its follow-ups move up to the answer it followed.
  const remove = (localKey: string) => {
    const gone = questions.find(question => question.localKey === localKey)
    if (!gone) return
    const tags = new Set(outcomesOf(gone).flatMap(branch => branch.tag ? [branch.tag] : []))
    setQuestions(questions.filter(question => question.localKey !== localKey).map(question => question.when && tags.has(question.when) ? { ...question, when: gone.when } : question))
    if (editKey === localKey) setEditKey('')
  }
  const follow = (tag: string) => {
    const fresh = withKeys([{ ...blankNoul(questions.length), id: uniqueId(questions, `${tag.replace(':', '_')}_follow_up`), when: tag }])
    setQuestions(current => [...current, ...fresh])
    setEditKey(fresh[0].localKey)
  }
  const add = (added: Question[]) => {
    const fresh = withKeys(added.filter(question => !questions.some(existing => existing.id === question.id)))
    setQuestions(current => [...current, ...fresh])
    setDialog('')
    if (fresh.length === 1) setEditKey(fresh[0].localKey)
  }
  const toggle = (localKey: string, runIt: boolean) => edit(localKey, { skip: !runIt })
  const test = useTest(checked.map(stripKey), model, date)
  const error = shipped.error || saved.error || save.error
  const documents = plan.data?.documents ?? standing.data?.total

  return <div className="relative h-full overflow-hidden">
    <ReactFlowProvider>
      <QuestionFlow questions={questions} isDirty={isDirty} answers={test.answers} scores={standing.data?.facets?.scores} documents={documents} scope={classifySource ? `in ${classifySource}` : 'in every source'}
        onEdit={setEditKey} onDelete={remove} onFollow={follow} onToggle={toggle} onAdd={() => setDialog('add')}>
        <Panel position="top-left" className={`!m-3 flex items-center gap-1 py-1.5 pr-1.5 pl-3.5 ${CARD}`}>
          <h1 className="text-[15px] leading-7 font-semibold tracking-[-0.01em]">Classifiers</h1>
          <Hint>Read it left to right. Every document is asked each question beside the entry; a follow-up is asked only of the documents that gave the answer it hangs off. Click a question to change it, and the + beside an answer to ask a follow-up there.</Hint>
          <IconButton size="icon-sm" variant="ghost" label="Add a question" onClick={() => setDialog('add')}><Plus /></IconButton>
        </Panel>
        <Panel position="top-right" className="!m-3 flex items-center gap-2">
          {dirty
            ? <Button size="sm" disabled={save.isPending || problems.length > 0} onClick={() => save.mutate()}>{save.isPending ? <Spinner /> : <Check />}Save</Button>
            : loaded && <span className="flex items-center gap-1.5 px-1 text-xs text-muted-foreground"><Check className="size-3.5" />Saved</span>}
          <Button size="sm" variant="outline" onClick={() => setDialog('test')} className="max-w-56 bg-background">
            {test.doc ? <span className="size-2 shrink-0 rounded-full bg-flame shadow-[0_0_0_3px_var(--flame-halo)]" /> : <FlaskConical />}
            {test.doc ? <span className="truncate">{test.doc.title || tail(test.doc.resource)}</span> : test.running ? 'Asking Jev…' : <span>Test<span className="max-md:hidden"> a document</span></span>}
          </Button>
        </Panel>
        {test.result && <Panel position="top-right" className={`!mt-14 !mr-3 grid w-72 max-w-[calc(100%-1.5rem)] gap-1 p-4 ${CARD}`}>
          <span className="text-xs text-muted-foreground">What happens to this document</span>
          <b className="text-[15px] leading-6 font-semibold">{test.result.error ? 'Jev could not answer' : `${decisionLabels[decisionOf(test.result)]}${tagsOf(test.result).length ? ` · ${tagsOf(test.result).join(', ')}` : ''}`}</b>
          <span className="text-xs text-muted-foreground">{test.result.error || `${seconds(test.result.duration_ms)} · a preview, nothing saved`}</span>
          <span className="mt-2 flex gap-2"><Button size="sm" variant="outline" disabled={test.running} onClick={test.again}>Ask again</Button><Button size="sm" variant="ghost" onClick={test.clear}>Clear</Button></span>
        </Panel>}
        {/* The run sits under the tree it runs: where, how much, and the one button that spends the money. */}
        <Panel position="bottom-center" className={`!mb-3 flex w-max max-w-[calc(100%-1.5rem)] flex-wrap items-center justify-center gap-x-3 gap-y-1.5 !bg-background p-1.5 pl-2 ${CARD}`}>
          <SourcePicker value={classifySource} all="Every source" onChange={setClassifySource} sources={sourceNames} className="h-8 max-w-44 bg-transparent hover:bg-hover" />
          <span className="text-[13px] text-muted-foreground">
            <span className="max-sm:hidden">{everyQuestion ? plural(questions.length, 'question') : `${number(checked.length)} of ${plural(questions.length, 'question')}`}{plan.data ? ` · ~${compact(plan.data.estimated_tokens)} tokens · ` : plan.isLoading ? ' · pricing…' : ''}</span>
            {plan.data?.estimated_cost_usd != null && <b className="font-medium text-foreground">{money(plan.data.estimated_cost_usd)}</b>}
          </span>
          <span className="flex items-center gap-1.5">
            <IconButton size="icon-sm" variant="ghost" label="Run on a sample, or on what a filter matches" onClick={() => setDialog('run')}>{busy ? <span className="size-2 rounded-full bg-flame" /> : <SlidersHorizontal />}</IconButton>
            {/* It spends money over the whole scope, so it says what it will do in words. */}
            <Button size="sm" disabled={classifyBlocked} onClick={() => classifyAll.mutate()}>{classifyAll.isPending || busy ? <Spinner /> : <Play />}{dirty ? 'Save and classify' : 'Classify'}{plan.data ? ` ${plural(plan.data.documents, 'document')}` : ''}</Button>
          </span>
          {/* What stopped it is said in the dock, under the button it stopped. */}
          {(error || plan.error || classifyAll.error) && <p role="alert" className="w-full max-w-xl px-2 pb-1 text-center text-xs leading-5 text-destructive">{(error || plan.error || classifyAll.error)!.message}</p>}
        </Panel>
      </QuestionFlow>
    </ReactFlowProvider>

    <Dialog open={dialog === 'add'} onOpenChange={open => !open && setDialog('')}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader><DialogTitle>Add a question</DialogTitle><DialogDescription>A set Centinel ships, or one of your own. It joins the tree asked of every document; move it under an answer from its own settings.</DialogDescription></DialogHeader>
        <DialogBody className="px-3"><AddList onAdd={add} count={questions.length} existing={questions.map(question => question.id)} presets={shipped.data?.presets || []} /></DialogBody>
      </DialogContent>
    </Dialog>

    <Dialog open={Boolean(editing)} onOpenChange={open => !open && setEditKey('')}>
      <DialogContent className="sm:max-w-xl">
        {editing && <>
          <DialogHeader><DialogTitle className="font-mono text-[15px]">{editing.id}</DialogTitle><DialogDescription>{editing.when ? `Asked only of documents that answered ${editing.when.replace(':', ' → ')}.` : 'Asked of every document.'}</DialogDescription></DialogHeader>
          <DialogBody><QuestionEditor question={editing} questions={questions} edit={patch => editQuestion(editing.localKey, patch)} /></DialogBody>
          <DialogFooter className="justify-between">
            <Button variant="ghost" size="sm" className="text-muted-foreground hover:text-destructive" onClick={() => remove(editing.localKey)}><Trash2 />Remove</Button>
            <span className="flex min-w-0 items-center gap-3">
              {questionProblem(editing) && <span className="min-w-0 text-xs text-destructive">{questionProblem(editing)}</span>}
              <Button size="sm" onClick={() => setEditKey('')}>Done</Button>
            </span>
          </DialogFooter>
        </>}
      </DialogContent>
    </Dialog>

    <Dialog open={dialog === 'test'} onOpenChange={open => !open && setDialog('')}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader><DialogTitle>Test a document</DialogTitle><DialogDescription>Jev answers the tree for one document and its path lights up. Nothing is saved.</DialogDescription></DialogHeader>
        <DialogBody className="px-3"><TestPanel test={test} onPicked={() => setDialog('')} /></DialogBody>
      </DialogContent>
    </Dialog>

    <Dialog open={dialog === 'run'} onOpenChange={open => !open && setDialog('')}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader><DialogTitle>Run on part of the corpus</DialogTitle><DialogDescription>The checked questions, asked of a sample or of what a filter matches. A follow-up is asked only where its answer leads.</DialogDescription></DialogHeader>
        <DialogBody>
          {active?.preview && <LiveRun key={active.id} id={active.id} preview onDismiss={() => setActive(null)} />}
          {active?.preview && <PreviewResults id={active.id} />}
          <FieldGroup>
            <Field>
              <FieldLabel>Documents</FieldLabel>
              <div className="flex flex-wrap items-center gap-2">
                <Segmented small label="Run scope" value={scope} onChange={setScope} options={[['sample', 'A sample of'], ['all', 'Everything that matches']]} />
                {scope === 'sample' && <Input aria-label="How many documents" inputMode="numeric" value={sample} onChange={event => setSample(Math.max(1, Number(event.target.value.replace(/\D/g, '')) || 1))} className="h-8 w-20 tabular-nums" />}
              </div>
            </Field>
            <div className="grid grid-cols-1 gap-5 sm:grid-cols-[auto_minmax(0,1fr)] sm:gap-8">
              <Field><FieldLabel>From</FieldLabel><SourcePicker value={filters.source} all="Every source" sources={sourceNames} onChange={source => setFilters(current => ({ ...current, source }))} className="w-fit max-w-full" /></Field>
              <Field><FieldLabel>Usage</FieldLabel><Segmented small label="Usage" value={filters.usage} onChange={usage => setFilters(current => ({ ...current, usage }))} options={usageOptions} /></Field>
            </div>
            <Fold title="More filters" aside={[filters.search && 'text', filters.address && 'address', filters.classifier && 'score'].filter(Boolean).join(', ')}>
              <Field><FieldLabel htmlFor="run-text">Text contains</FieldLabel><Input id="run-text" value={filters.search} onChange={event => setFilters(current => ({ ...current, search: event.target.value }))} placeholder="Words in the document" /></Field>
              <Field><FieldLabel htmlFor="run-address">Address contains</FieldLabel><Input id="run-address" value={filters.address} onChange={event => setFilters(current => ({ ...current, address: event.target.value }))} placeholder="agenda.pdf" /></Field>
              <Field>
                <FieldLabel>Only where a score is</FieldLabel>
                <div className="flex flex-wrap items-center gap-2">
                  <Picker label="Only where a score is" value={filters.classifier} onChange={classifier => setFilters(current => ({ ...current, classifier }))} placeholder="Any score" find="Find a classifier" choices={[{ value: '', label: 'Any score' }, ...classifierOptions(savedQuestions || []).map(([value, label]) => ({ value, label }))]} className="w-fit max-w-full" />
                  {filters.classifier && <>
                    <span className="text-[13px] text-muted-foreground">from</span><Input aria-label="Lowest score" inputMode="decimal" value={filters.min_score} onChange={event => setFilters(current => ({ ...current, min_score: event.target.value }))} className="h-9 w-16 tabular-nums" />
                    <span className="text-[13px] text-muted-foreground">to</span><Input aria-label="Highest score" inputMode="decimal" placeholder="1" value={filters.max_score} onChange={event => setFilters(current => ({ ...current, max_score: event.target.value }))} className="h-9 w-16 tabular-nums" />
                  </>}
                </div>
              </Field>
            </Fold>
            <Fold title="Model and output" aside={[recording ? '' : 'preview only', model !== DEFAULT_MODEL ? model : ''].filter(Boolean).join(', ')}>
              <Field><FieldLabel>Output</FieldLabel><Segmented small label="Run output" value={output} onChange={setOutput} options={[['record', 'Save a run'], ['preview', 'Preview only']]} /><FieldDescription>{recording ? 'A saved run changes what search returns as each answer lands.' : 'A preview is not saved and changes nothing.'}</FieldDescription></Field>
              <div className="grid grid-cols-[minmax(0,1fr)_5rem] gap-3">
                <Field><FieldLabel htmlFor="run-model">Model</FieldLabel><Input id="run-model" value={model} onChange={event => setModel(event.target.value)} className="font-mono text-[13px]" /></Field>
                <Field><FieldLabel htmlFor="run-flight">At once</FieldLabel><Input id="run-flight" inputMode="numeric" value={concurrency} onChange={event => setConcurrency(Math.min(32, Math.max(1, Number(event.target.value.replace(/\D/g, '')) || 1)))} className="tabular-nums" /></Field>
              </div>
              <Field><FieldLabel htmlFor="run-date">Evaluation date</FieldLabel><Input id="run-date" type="date" value={date} onChange={event => setDate(event.target.value)} className="w-fit" /></Field>
            </Fold>
            {problems.length > 0 && <p className="text-[13px] text-destructive">Fix {problems[0][0]}: {problems[0][1]}</p>}
            {!checked.length && <p className="text-[13px] text-destructive">Check at least one question.</p>}
            {busy && active && <p className="text-[13px] text-muted-foreground">A run is going. {active.preview ? 'It shows above.' : <button type="button" className="underline underline-offset-2" onClick={() => { setDialog(''); openRun(active.id) }}>Watch it</button>}</p>}
            {available.error && <ErrorBox error={available.error} />}{run.error && <ErrorBox error={run.error} />}
          </FieldGroup>
        </DialogBody>
        <DialogFooter className="flex-nowrap justify-between gap-4">
          <span className="grid min-w-0 text-xs leading-5 text-muted-foreground">
            <b className="truncate font-medium text-foreground">{plural(count, 'document')} of {number(total)} × {plural(checked.length, 'question')}</b>
            <span className="truncate">{estimate ? <>About {compact(estimate.tokens)} tokens{rate != null ? ` · ${money(estimate.cost)}` : ' · no price for this model'}</> : ' '}</span>
          </span>
          <Button disabled={blocked} onClick={() => run.mutate()}>{run.isPending ? <Spinner /> : <Play />}{label}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </div>
}

/** A part of a form that stays shut until asked for. What is set inside it shows beside its name while it is shut. */
function Fold({ title, aside, children }: { title: string; aside?: string; children: React.ReactNode }) {
  return <details className="group/fold">
    <summary className="flex cursor-pointer list-none items-center gap-2 text-[13px] font-medium text-muted-foreground hover:text-foreground">
      <ChevronRight className="size-3.5 transition-transform group-open/fold:rotate-90" />{title}{aside && <span className="font-normal group-open/fold:hidden">· {aside}</span>}
    </summary>
    <div className="grid gap-5 pt-4 pl-[22px]">{children}</div>
  </details>
}

function PreviewResults({ id }: { id: string }) {
  const [view, setView] = useState<RunDetailQuery>({ page: 1, page_size: 50, outcome: '', sort: 'decision', direction: '' })
  const detail = useRunDetail(id, view)
  if (!detail.data || detail.data.status === 'running') return null
  const questions = detail.data.effective_questions?.length ? detail.data.effective_questions : detail.data.questions
  return <section className="mb-6"><ResultsSection run={detail.data} questions={questions} view={view} setView={setView} loading={detail.isFetching} /></section>
}

/** What can be added: each set Centinel ships, then a blank question of either kind. */
function AddList({ onAdd, count, existing, presets }: { onAdd: (questions: Question[]) => void; count: number; existing: string[]; presets: Preset[] }) {
  const row = 'grid w-full gap-0.5 rounded-lg px-3 py-2.5 text-left outline-none hover:bg-hover focus-visible:bg-hover disabled:opacity-50 disabled:hover:bg-transparent'
  return <div className="grid">
    {presets.map(preset => {
      const added = preset.questions.every(question => existing.includes(question.id))
      return <button type="button" key={preset.id} disabled={added} onClick={() => onAdd(preset.questions)} className={row}>
        <span className="flex items-baseline gap-2 text-sm font-medium">{preset.label}<span className="text-xs font-normal text-muted-foreground">{added ? 'added' : plural(preset.questions.length, 'question')}</span></span>
        <span className="text-[13px] leading-5 text-muted-foreground">{preset.detail}</span>
      </button>
    })}
    <span className="px-3 pt-4 pb-1 text-xs text-muted-foreground">Your own</span>
    <button type="button" onClick={() => onAdd([blankNoul(count)])} className={row}><span className="text-sm font-medium">A yes or no question</span><span className="text-[13px] leading-5 text-muted-foreground">One probability. For something a document either has or has not.</span></button>
    <button type="button" onClick={() => onAdd([blankChoice(count)])} className={row}><span className="text-sm font-medium">A choice</span><span className="text-[13px] leading-5 text-muted-foreground">One option out of a set. For “what kind of document is this”.</span></button>
  </div>
}

/**
 * One question's settings, in the order they matter: what is asked, what kind of answer it
 * takes, what each answer does and from what score, then its name and where it sits in the
 * tree. Every change is to the draft; the canvas's Save writes it.
 */
function QuestionEditor({ question, questions, edit }: { question: LocalQuestion; questions: LocalQuestion[]; edit: (patch: Partial<LocalQuestion>) => void }) {
  const choice = isChoice(question)
  const options = question.options || []
  const setOption = (index: number, patch: Partial<ChoiceOption>) => edit({ options: options.map((option, at) => at === index ? { ...option, ...patch } : option) })
  const setKind = (kind: 'noul' | 'choice') => edit(kind === 'choice'
    ? { kind, options: options.length ? options : blankChoice(0).options }
    : { kind, options: [] })
  // A question may follow any answer but its own, and none of its own follow-ups'.
  const below = descendants(question, questions)
  const parents = questions.filter(other => other.localKey !== question.localKey && !below.has(other.localKey)).flatMap(other => outcomesOf(other).flatMap(outcome => outcome.tag ? [[outcome.tag, `${other.id} → ${outcome.label}`] as [string, string]] : []))
  return <FieldGroup>
    <Field>
      <FieldLabel htmlFor="question-text">Question</FieldLabel>
      <Textarea id="question-text" rows={2} value={question.instructions} placeholder={choice ? 'What is this text mainly?' : 'Does `text` …?'} onChange={event => edit({ instructions: event.target.value })} />
    </Field>
    <div className="flex flex-wrap gap-x-8 gap-y-5">
      <Field className="w-auto"><FieldLabel>Answered with</FieldLabel><Segmented small label="Question kind" value={question.kind || 'noul'} onChange={setKind} options={[['noul', 'Yes or no'], ['choice', 'One of a set']]} /></Field>
      {!choice && <Field className="w-auto"><FieldLabel>A yes</FieldLabel><Segmented small label="What a yes does" value={question.action} onChange={action => edit({ action })} options={actionOptions} /></Field>}
    </div>
    {choice && <Field>
      <FieldLabel>Options</FieldLabel>
      <div className="grid gap-2">
        {options.map((option, index) => <div className="grid gap-2 rounded-lg bg-muted/50 p-2" key={index}>
          <div className="flex flex-wrap items-center gap-2">
            <Input aria-label="Option name" value={option.id} onChange={event => setOption(index, { id: event.target.value })} className="h-8 min-w-32 flex-1 bg-background font-mono text-[13px]" />
            <Segmented small label={`What ${option.id} does`} value={option.action} onChange={action => setOption(index, { action })} options={actionOptions} />
            <IconButton size="icon-sm" variant="ghost" label={`Remove ${option.id}`} onClick={() => edit({ options: options.filter((_, at) => at !== index) })}><X /></IconButton>
          </div>
          <Textarea rows={2} aria-label={`What ${option.id} is`} value={option.description} placeholder="What it is, the words that show it, and what it is not." onChange={event => setOption(index, { description: event.target.value })} className="min-h-14 bg-background" />
        </div>)}
        <Button variant="ghost" size="sm" className="w-fit" onClick={() => edit({ options: [...options, { id: `option_${options.length + 1}`, description: '', action: 'keep' }] })}><Plus />Add an option</Button>
        {missingOther(question) && <FieldDescription>Add an <code className="font-mono">other</code> option. Without it, a document that fits nothing is forced into a wrong one.</FieldDescription>}
      </div>
    </Field>}
    <PolicyControl question={question} edit={edit} />
    <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
      <Field><FieldLabel htmlFor="question-id">Name</FieldLabel><Input id="question-id" value={question.id} onChange={event => edit({ id: event.target.value })} className="font-mono text-[13px]" /></Field>
      <Field><FieldLabel>Asked of</FieldLabel><Picker label="Asked of" value={question.when || ''} onChange={when => edit({ when: when || undefined })} placeholder="Every document" find="Find an answer" choices={[{ value: '', label: 'Every document' }, ...parents.map(([tag, label]) => ({ value: tag, label: `Only ${label}` }))]} className="w-fit max-w-full" /></Field>
    </div>
  </FieldGroup>
}

/** Threshold and review floor on one 0–1 scale, so the three zones read at a glance. */
function PolicyControl({ question, edit }: { question: Question; edit: (patch: Partial<Question>) => void }) {
  const threshold = question.threshold
  const review = question.review
  const pct = (value: number) => `${value * 100}%`
  const slider = 'h-1 w-full cursor-pointer accent-foreground'
  return <Field>
    <FieldLabel>Scores</FieldLabel>
    <div className="grid gap-3 rounded-lg bg-muted/50 p-3">
      <div className="grid gap-1.5" aria-hidden>
        <div className="flex h-2 overflow-hidden rounded-full bg-track">
          <i className="block" style={{ width: pct(review ?? threshold) }} />
          {review != null && <i className="block bg-flame/70" style={{ width: pct(threshold - review) }} />}
          <i className="block bg-foreground" style={{ width: pct(1 - threshold) }} />
        </div>
        <div className="flex text-[11px] text-muted-foreground">
          <span style={{ width: pct(review ?? threshold) }}>nothing happens</span>
          {review != null && <span className="truncate text-flame-ink" style={{ width: pct(threshold - review) }}>{threshold - review > 0.12 ? 'a person reviews' : ''}</span>}
          <span className="truncate text-foreground" style={{ width: pct(1 - threshold) }}>{1 - threshold > 0.07 ? 'acts' : ''}</span>
        </div>
      </div>
      <div className="grid gap-x-6 gap-y-3 sm:grid-cols-2">
        <label className="grid gap-1.5 text-[13px]"><span className="flex justify-between">Acts from<b className="font-medium tabular-nums">{threshold.toFixed(2)}</b></span><input className={slider} type="range" min=".5" max="1" step=".01" value={threshold} onChange={event => { const next = Number(event.target.value); edit({ threshold: next, review: review != null ? Math.min(review, next) : review }) }} /></label>
        <label className="grid gap-1.5 text-[13px]"><span className="flex justify-between">Reviewed from<b className="font-medium tabular-nums">{review != null ? review.toFixed(2) : 'never'}</b></span><input className={slider} type="range" min="0" max={threshold} step=".01" value={review ?? threshold} onChange={event => { const next = Number(event.target.value); edit({ review: next >= threshold ? null : next }) }} /></label>
      </div>
    </div>
    <FieldDescription>{isChoice(question) ? 'The exclude options are added together and compared with “acts from”. A tag option acts when it alone reaches it.' : 'A score from “acts from” up does what a yes does. One in the review band is held for a person.'}</FieldDescription>
  </Field>
}

function descendants(question: LocalQuestion, questions: LocalQuestion[]): Set<string> {
  const found = new Set<string>()
  const walk = (from: Question) => outcomesOf(from).forEach(branch => questions.filter(q => branch.tag && q.when === branch.tag && !found.has(q.localKey)).forEach(child => { found.add(child.localKey); walk(child) }))
  walk(question)
  return found
}

function uniqueId(questions: Question[], base: string) {
  const ids = new Set(questions.map(question => question.id))
  if (!ids.has(base)) return base
  let n = 2
  while (ids.has(`${base}_${n}`)) n++
  return `${base}_${n}`
}

type Test = ReturnType<typeof useTest>

/**
 * One document through the tree as a preview run: nothing is saved, and draft questions
 * are allowed. The server follows the tree the way a run does, so Jev is asked only the
 * checked questions the document reaches; the rest come back unanswered and stay dimmed.
 */
function useTest(questions: Question[], model: string, date: string) {
  const [doc, setDoc] = useState<Document | null>(null)
  const start = useMutation({
    mutationFn: (picked: Document) => api.run({ documents: [{ source: picked.source, resource: picked.resource, derived_sha: picked.derived_sha }], questions, model, evaluation_date: date, record: false, settings: { concurrency: 1 } }),
  })
  const detail = useRunDetail(start.data?.id || '', { page: 1, page_size: 1 }, 700)
  const result = detail.data?.status !== 'running' ? detail.data?.results?.[0] : undefined
  const pick = (picked: Document) => { setDoc(picked); start.mutate(picked) }
  const clear = () => { setDoc(null); start.reset() }
  return { doc, pick, clear, result, answers: result && !result.error ? result.answers : undefined, running: start.isPending || detail.data?.status === 'running', error: start.error || detail.error, again: () => doc && start.mutate(doc) }
}

function TestPanel({ test, onPicked }: { test: Test; onPicked: () => void }) {
  const [text, setText] = useState('')
  const [debouncedText, setDebouncedText] = useState('')
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedText(text.trim()), 250)
    return () => clearTimeout(timer)
  }, [text])
  const found = useQuery(queries.corpus({ address: debouncedText }, 1, 8))
  return <div className="grid gap-2">
    <div className="px-3"><Input autoFocus value={text} onChange={event => setText(event.target.value)} placeholder="Find a document by address or title" /></div>
    <div className="grid">
      {(found.data?.documents || []).map(doc => <button type="button" key={`${doc.source}:${doc.resource}`} onClick={() => { test.pick(doc); onPicked() }} className="flex min-w-0 items-center gap-3 rounded-lg px-3 py-2 text-left hover:bg-hover">
        <SourceIcon source={doc.source} size={16} />
        <span className="grid min-w-0 gap-0.5"><span className={`truncate text-sm ${test.doc?.resource === doc.resource ? 'font-semibold' : 'font-medium'}`}>{doc.title || tail(doc.resource)}</span><span className="truncate text-xs text-muted-foreground">{doc.source} · {tail(doc.resource)}</span></span>
      </button>)}
      {found.data && !found.data.documents.length && <p className="px-3 py-2 text-[13px] text-muted-foreground">No document matches.</p>}
    </div>
    {test.error && <div className="px-3"><ErrorBox error={test.error} /></div>}
  </div>
}

/** The canvas before the questions arrive: the same full-bleed frame, the entry and a question masked. */
export function ClassifySkeleton() {
  return <div aria-busy className="relative grid h-full place-items-center overflow-hidden bg-canvas bg-[radial-gradient(var(--dot)_1.4px,transparent_1.4px)] [background-size:18px_18px]">
    <span className={`absolute top-3 left-3 px-3.5 py-1.5 text-[15px] leading-7 font-semibold tracking-[-0.01em] ${CARD}`}>Classifiers</span>
    <div className="flex items-center gap-10 max-md:scale-75">
      <div className="grid w-[196px] gap-1.5 rounded-2xl bg-foreground px-4 py-3.5 text-background"><span className="text-xs opacity-70">Every document</span><b className="text-2xl leading-8">—</b></div>
      <div className="grid w-[380px] gap-3 rounded-xl bg-background p-4 shadow-[0_0_0_1px_var(--rule)]">
        <Skeleton mask="poor_extraction" className="font-mono text-xs" />
        <Skeleton mask="Is this page unusable because it is empty or garbled?" className="text-sm leading-5" />
        <Skeleton className="h-6" /><Skeleton className="h-6" />
      </div>
    </div>
  </div>
}
