import React, { useEffect, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Link, createFileRoute, stripSearchParams, type SearchSchemaInput } from '@tanstack/react-router'
import { ArrowUp, ChevronLeft, Search, X } from 'lucide-react'
import type { CorpusFacets, CorpusFilters, Document, Question } from '../../api'
import { Candle, useElapsed, useShownInPlace } from '../../feedback'
import { characters, compact, number, plural, tail } from '../../format'
import { quotes } from '../../quotes'
import { SourceIcon } from '../../host-icon'
import { classificationBadges, classifierOptions } from '../../policy'
import { queries } from '../../queries'
import { DocumentLink, documentTransitionName, Empty, ErrorBox, Hint, IconButton, LIST_ROW, Pager, shortSha } from '../../ui'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Skeleton } from '@/components/ui/skeleton'

/** Nothing asked. Every param has this default, so a link may name none and the address carries only what differs. */
const cleared = { text: '', address: '', page: 1, source: '', usage: 'all', classifier: '', minScore: '0.5', maxScore: '' }

export const Route = createFileRoute('/_workspace/')({
  validateSearch: (search: Record<string, unknown> & SearchSchemaInput) => ({
    text: String(search.text || cleared.text), address: String(search.address || cleared.address),
    page: Math.max(1, Number(search.page || cleared.page)), source: String(search.source || cleared.source),
    usage: String(search.usage || cleared.usage), classifier: String(search.classifier || cleared.classifier),
    minScore: String(search.minScore || cleared.minScore), maxScore: String(search.maxScore || cleared.maxScore),
  }),
  search: { middlewares: [stripSearchParams(cleared)] },
  loaderDeps: ({ search }) => search,
  // A search can take half a minute, so the page never waits on one: the box stays, and
  // the results wait in place. Only the opening counts are worth holding the page for.
  loader: ({ context: { queryClient }, deps }) => {
    void queryClient.prefetchQuery(queries.questions())
    if (asking(deps)) void queryClient.prefetchQuery(queries.corpus(filtersOf(deps), deps.page))
    else return queryClient.ensureQueryData(everything)
  },
  pendingComponent: SearchSkeleton,
  component: SearchPage,
})

type Search = ReturnType<typeof Route.useSearch>
type Set = (next: Partial<Search>) => void

/** The page's search params as the corpus filter. One mapping, for the loader and the page. */
const filtersOf = (search: Search): CorpusFilters => ({ search: search.text, address: search.address, source: search.source, usage: search.usage, classifier: search.classifier, min_score: search.minScore, max_score: search.maxScore })
/** Whether anything has been asked. Until then the page is a question, not a list. */
const asking = (search: Search) => Boolean(search.text || search.address || search.source || search.classifier || search.usage !== 'all')
/** The whole corpus in one row: its counts and facets, for the opening page and the filters. */
const everything = queries.corpus({}, 1, 1)
const sourcesIn = (value: string) => value.split(',').map(source => source.trim()).filter(Boolean)

/** One colour per kind of filter, so a chip says what it narrows by. */
const tone = {
  classifier: { on: 'bg-flame-soft text-flame-ink shadow-[inset_0_0_0_1px_var(--flame-line)]', dot: 'bg-flame', bar: 'bg-flame', faint: 'bg-flame-faint', label: 'text-flame-ink' },
  source: { on: 'bg-slate-soft text-slate shadow-[inset_0_0_0_1px_var(--slate-line)]', dot: 'bg-slate', bar: 'bg-slate', faint: 'bg-slate-line', label: 'text-slate' },
  usage: { on: 'bg-moss-soft text-moss shadow-[inset_0_0_0_1px_var(--moss-line)]', dot: 'bg-moss', bar: 'bg-moss', faint: 'bg-moss-line', label: 'text-moss' },
  words: { on: 'bg-parchment text-foreground shadow-[inset_0_0_0_1px_var(--rule)]', dot: 'bg-foreground', bar: 'bg-foreground', faint: 'bg-rule', label: 'text-foreground' },
} as const
type Tone = keyof typeof tone

function SearchPage() {
  const search = Route.useSearch()
  const navigate = Route.useNavigate()
  const set: Set = next => navigate({ search: previous => ({ ...previous, ...next }) })
  const open = asking(search)
  const query = useQuery(open ? queries.corpus(filtersOf(search), search.page) : everything)
  const whole = useQuery(everything)
  const questions = useQuery(queries.questions())
  const saved = questions.data?.questions || []
  // Before a search, filters wait in the box and go with the words. After, they refine the results at once.
  const [staged, setStaged] = useState<Search>(cleared)
  const stage: Set = next => setStaged((previous: Search) => ({ ...previous, ...next }))
  const filtersFor = (current: Search, change: Set) => <FilterBar search={current} set={change} classifiers={classifierOptions(saved)} sources={whole.data?.sources || []} facets={query.data?.facets} />

  if (!open) return <div className="flex min-h-[calc(var(--panel-h)-var(--page-y)*2)] flex-col items-center">
    <div className="flex w-full flex-1 flex-col items-center justify-center gap-6 pb-[8vh]">
      <h1 className="text-center font-serif text-[34px] leading-10 tracking-[-0.01em] sm:text-[48px] sm:leading-[52px]">What should we look for?</h1>
      <SearchBox key="opening" initial="" large ready={asking(staged)} onSearch={text => set({ ...staged, text, page: 1 })}>{filtersFor(staged, stage)}</SearchBox>
      {/* What there is to search, in a line. How it breaks down by kind is behind the mark. */}
      <p className="flex h-6 items-center gap-1 text-[13px] text-muted-foreground">
        {whole.data && <>{plural(whole.data.total, 'document')} from {plural(whole.data.sources.length, 'source')}
          <Hint><dl className="grid grid-cols-[1fr_auto] gap-x-6 gap-y-1">{kindsOf(whole.data.facets?.kinds, whole.data.total).map(([label, count]) => <React.Fragment key={label}><dt className="first-letter:uppercase">{label}</dt><dd className="text-right font-mono text-xs text-foreground">{number(count)}</dd></React.Fragment>)}</dl></Hint>
        </>}
      </p>
      {whole.error && <ErrorBox error={whole.error} />}
    </div>
    <Quote />
  </div>

  const data = query.data
  // Fetching with the last results still up, or with none yet: either way, a search is under way.
  const searching = query.isFetching && (query.isPlaceholderData || !data)
  const pages = Math.max(1, Math.ceil((data?.total || 0) / (data?.page_size || 25)))
  return <>
    <div className="flex items-start gap-1">
      <IconButton label="New search" variant="ghost" className="mt-1 -ml-2 text-muted-foreground" onClick={() => navigate({ search: cleared })}><ChevronLeft /></IconButton>
      <SearchBox key={search.text} initial={search.text} ready busy={searching} onSearch={text => set({ text, page: 1 })}
        aside={<>
          {searching ? <Searching /> : data ? <span title={characters(data.total_chars)}>{plural(data.total, 'document')}</span> : null}
          {!searching && sourcesIn(search.source).length === 1 && <Link to="/classifiers" search={{ source: sourcesIn(search.source)[0] }} className="text-foreground underline underline-offset-2">Classify this source</Link>}
        </>}>{filtersFor(search, set)}</SearchBox>
    </div>
    <section aria-busy={searching} className={`mt-5 grid grid-cols-1 transition-opacity duration-(--motion-indicator) sm:pl-8 ${searching && data ? 'pointer-events-none opacity-45' : ''}`}>
      {query.error ? <ErrorBox error={query.error} /> : !data ? Array.from({ length: 8 }, (_, i) => <ResultRow key={i} questions={[]} />) : data.documents.map(doc => <ResultRow key={`${doc.source}:${doc.resource}:${doc.derived_sha}`} doc={doc} questions={saved} />)}
      {data && !searching && !data.documents.length && <Empty>No documents match. Loosen a filter or try other words.</Empty>}
      {data && data.total > 0 && <Pager page={search.page} pages={pages} onPage={page => set({ page })} />}
    </section>
  </>
}

/** The count line while a search runs: a flame, and the seconds, so a slow one still reads as work. */
function Searching() {
  const seconds = useElapsed(true)
  useShownInPlace()
  return <><Candle /><span className="text-flame-ink">Searching every document{seconds >= 1 ? ` · ${seconds}s` : '…'}</span>{seconds >= 8 && <span>Long searches across the whole archive can take a minute.</span>}</>
}

/** What a count of each kind reads as. */
const kindLabels: Record<string, string> = { pdf: 'PDFs', web_page: 'web pages', spreadsheet: 'spreadsheets', document: 'office documents', video: 'video transcripts', feed: 'feed entries', calendar: 'calendar events', text: 'text files', other: 'other' }

/** The corpus by kind, largest first. A server without the count still gives the total. */
const kindsOf = (kinds: Record<string, number> | undefined, total: number): Array<[string, number]> => kinds
  ? Object.entries(kinds).filter(([, count]) => count > 0).sort((a, b) => b[1] - a[1]).map(([kind, count]) => [kindLabels[kind] || kind, count])
  : [['documents', total]]

/**
 * One of the Founders at the foot of the opening page, a different one each visit. Chosen
 * after mount: the shell is rendered once at build time, and a pick made there would
 * disagree with the browser's.
 */
function Quote() {
  const [quote, setQuote] = useState<(typeof quotes)[number]>()
  useEffect(() => setQuote(quotes[Math.floor(Math.random() * quotes.length)]), [])
  return <figure className="grid min-h-16 max-w-xl content-end gap-1 text-center max-[700px]:hidden">
    {quote && <>
      <blockquote className="font-serif text-[15px] leading-5 italic text-muted-foreground">“{quote.text}”</blockquote>
      <figcaption className="text-[11px] text-muted-foreground/70">{quote.who}, {quote.where}</figcaption>
    </>}
  </figure>
}

/**
 * The question box. On the opening page it is one large surface: what to look for on top,
 * the filters and the send button along its foot. Above the results it is one line, with
 * the filters under it and, beside them, how much was found.
 */
function SearchBox({ initial, large, ready, busy, onSearch, aside, children }: { initial: string; large?: boolean; ready?: boolean; busy?: boolean; onSearch: (text: string) => void; aside?: React.ReactNode; children: React.ReactNode }) {
  const [draft, setDraft] = useState(initial)
  const send = <button type="submit" disabled={!draft.trim() && !ready} aria-label={busy ? 'Searching' : 'Search'} className={`relative ml-auto grid shrink-0 place-items-center rounded-full bg-foreground text-parchment transition-opacity duration-(--motion-micro) disabled:opacity-25 ${large ? 'size-9' : 'size-7'}`}>
    {busy ? <><span aria-hidden className="absolute -inset-1 animate-spin rounded-full border-2 border-transparent border-t-flame motion-reduce:animate-none" /><Candle /></> : <ArrowUp className={large ? 'size-[18px]' : 'size-4'} />}
  </button>
  const input = <input autoFocus={large} value={draft} onChange={event => setDraft(event.target.value)} placeholder="A phrase, a name, a project" aria-label="Search the corpus"
    className={`min-w-0 flex-1 bg-transparent outline-none placeholder:text-muted-foreground ${large ? 'h-16 px-5 text-[17px]' : 'h-full text-[15px]'}`} />
  return <form className={`w-full min-w-0 ${large ? 'max-w-[720px]' : 'flex-1'}`} onSubmit={event => { event.preventDefault(); if (draft.trim() || ready) onSearch(draft.trim()) }}>
    {large
      ? <div className="grid rounded-[20px] border border-input bg-background shadow-[0_1px_2px_rgba(26,23,18,0.04),0_10px_30px_rgba(26,23,18,0.06)] focus-within:border-stone">
        {input}
        <div className="flex min-w-0 items-center gap-2 px-3 pb-3">{children}{send}</div>
      </div>
      : <>
        <div className="flex h-11 items-center gap-2 rounded-full bg-muted pr-2 pl-4 focus-within:shadow-[inset_0_0_0_1px_var(--stone)]"><Search className="size-4 shrink-0 text-muted-foreground" />{input}{send}</div>
        <div className="mt-2 flex min-h-8 min-w-0 flex-wrap items-center gap-x-3 gap-y-1 pl-1.5">{children}<span className="ml-auto flex items-center gap-3 text-[13px] text-muted-foreground max-sm:ml-1.5 max-sm:basis-full">{aside}</span></div>
      </>}
  </form>
}

/** The filters along the foot of the box: each opens its own panel and wears its own colour once set. */
function FilterBar({ search, set, classifiers, sources, facets }: { search: Search; set: Set; classifiers: Array<[string, string]>; sources: string[]; facets?: CorpusFacets }) {
  const chosen = sourcesIn(search.source)
  const classifier = classifiers.find(([key]) => key === search.classifier)?.[1] || search.classifier
  const any = Boolean(search.classifier || chosen.length || search.usage !== 'all' || search.address)
  return <div className="flex min-w-0 flex-1 flex-nowrap items-center gap-1 overflow-x-auto [scrollbar-width:none]">
    <Filter kind="classifier" label="Classifiers" value={search.classifier ? `${classifier} ${search.minScore || '0'}–${search.maxScore || '1'}` : ''} onClear={() => set({ classifier: '', page: 1 })}>
      <ClassifierPanel search={search} set={set} classifiers={classifiers} facets={facets} />
    </Filter>
    <Filter kind="source" label="Sources" value={chosen.length ? `${chosen[0]}${chosen.length > 1 ? ` +${chosen.length - 1}` : ''}` : ''} onClear={() => set({ source: '', page: 1 })}>
      <SourcePanel chosen={chosen} set={set} sources={sources} counts={facets?.sources} />
    </Filter>
    <Filter kind="usage" label="Usage" value={search.usage !== 'all' ? search.usage : ''} onClear={() => set({ usage: 'all', page: 1 })}>
      <UsagePanel usage={search.usage} set={set} counts={facets?.usage} />
    </Filter>
    <Filter kind="words" label="Address" value={search.address} onClear={() => set({ address: '', page: 1 })}>
      <AddressPanel address={search.address} set={set} />
    </Filter>
    {any && <button type="button" onClick={() => set({ classifier: '', source: '', usage: 'all', address: '', page: 1 })} className="ml-1 h-8 shrink-0 px-2 text-[13px] text-muted-foreground hover:text-foreground">Clear</button>}
  </div>
}

function Filter({ kind, label, value, onClear, children }: { kind: Tone; label: string; value: string; onClear: () => void; children: React.ReactNode }) {
  return <Popover>
    <span className={`inline-flex h-7 min-w-0 items-center rounded-full text-[13px] transition-colors duration-(--motion-micro) ${value.length > 14 ? 'shrink' : 'shrink-0'} ${value ? tone[kind].on : 'text-muted-foreground hover:bg-muted hover:text-foreground'}`}>
      <PopoverTrigger type="button" className={`inline-flex h-full min-w-0 items-center gap-1.5 rounded-full outline-none focus-visible:ring-2 focus-visible:ring-flame/40 ${value ? 'pr-1.5 pl-2.5' : 'px-2.5'}`}>
        {value ? <><span className={`size-1.5 shrink-0 rounded-full ${tone[kind].dot}`} /><b className="min-w-0 truncate font-medium" title={value}>{value}</b></> : <span>{label}</span>}
      </PopoverTrigger>
      {value && <button type="button" aria-label={`Clear ${label}`} onClick={onClear} className="shrink-0 pr-2.5 opacity-60 hover:opacity-100"><X className="size-3.5" /></button>}
    </span>
    <PopoverContent align="start" sideOffset={10} collisionPadding={12} className="w-80 max-w-[calc(100vw-1.5rem)] p-3">{children}</PopoverContent>
  </Popover>
}

function PanelTitle({ kind, children }: { kind: Tone; children: React.ReactNode }) {
  return <span className="mb-1 inline-flex items-center gap-2 px-1 text-xs font-medium text-muted-foreground"><span className={`size-1.5 rounded-full ${tone[kind].dot}`} />{children}</span>
}

function ClassifierPanel({ search, set, classifiers, facets }: { search: Search; set: Set; classifiers: Array<[string, string]>; facets?: CorpusFacets }) {
  const [minDraft, setMinDraft] = useState(search.minScore)
  const [maxDraft, setMaxDraft] = useState(search.maxScore)
  useEffect(() => { setMinDraft(search.minScore); setMaxDraft(search.maxScore) }, [search.classifier, search.minScore, search.maxScore])
  useEffect(() => {
    if (minDraft === search.minScore && maxDraft === search.maxScore) return
    const timer = setTimeout(() => set({ minScore: minDraft, maxScore: maxDraft, page: 1 }), 250)
    return () => clearTimeout(timer)
  }, [minDraft, maxDraft, search.minScore, search.maxScore, set])
  return <div className="grid grid-cols-1 gap-1">
    <PanelTitle kind="classifier">Classifiers · score range</PanelTitle>
    <div className="grid max-h-96 grid-cols-1 gap-1 overflow-y-auto">
      {classifiers.map(([key, label]) => {
        const bins = facets?.scores[key]
        const active = key === search.classifier
        const lo = Number(active ? minDraft : search.minScore) || 0, hi = (active ? maxDraft : search.maxScore) === '' ? 1 : Number(active ? maxDraft : search.maxScore)
        return <div key={key} className={`grid gap-2 rounded-lg px-2 py-2 ${active ? 'bg-flame-wash shadow-[inset_0_0_0_1px_var(--flame-line)]' : 'hover:bg-hover'}`}>
          <button type="button" className="flex items-baseline justify-between gap-2 text-left" onClick={() => set(active ? { classifier: '', page: 1 } : { classifier: key, page: 1 })}>
            <span className={`truncate text-sm ${active ? 'font-semibold' : ''}`}>{label}</span>
            <span className="shrink-0 font-mono text-xs text-muted-foreground">{active ? `${minDraft || '0'} – ${maxDraft || '1'}` : bins ? compact(bins.reduce((a, b) => a + b, 0)) : ''}</span>
          </button>
          {bins && <Histogram bins={bins} from={active ? lo : 0} to={active ? hi : 1} active={active} />}
          {active && <div className="flex gap-2">
            <Input aria-label="Lowest score" type="number" min="0" max="1" step="0.05" className="h-8 bg-background font-mono text-xs" value={minDraft} onChange={event => setMinDraft(event.target.value)} />
            <Input aria-label="Highest score" type="number" min="0" max="1" step="0.05" className="h-8 bg-background font-mono text-xs" placeholder="1" value={maxDraft} onChange={event => setMaxDraft(event.target.value)} />
          </div>}
        </div>
      })}
      {!classifiers.length && <p className="px-2 py-2 text-sm text-muted-foreground">No classifiers yet. Write one on Classify.</p>}
    </div>
  </div>
}

function SourcePanel({ chosen, set, sources, counts }: { chosen: string[]; set: Set; sources: string[]; counts?: Record<string, number> }) {
  const max = Math.max(1, ...Object.values(counts || {}))
  const toggle = (source: string) => set({ source: (chosen.includes(source) ? chosen.filter(s => s !== source) : [...chosen, source]).join(','), page: 1 })
  return <div className="grid grid-cols-1 gap-1">
    <PanelTitle kind="source">Sources · pick any</PanelTitle>
    <div className="grid max-h-96 grid-cols-1 overflow-y-auto">
      {sources.map(source => {
        const active = chosen.includes(source)
        const count = counts?.[source]
        return <button type="button" key={source} aria-pressed={active} onClick={() => toggle(source)} className={`grid gap-1 rounded-lg px-2 py-1.5 text-left ${active ? 'bg-slate-soft' : 'hover:bg-hover'}`}>
          <span className="flex items-center justify-between gap-2 text-sm">
            <span className="flex min-w-0 items-center gap-2"><span className={`grid size-3.5 shrink-0 place-items-center rounded-[4px] ${active ? 'bg-slate text-slate-soft' : 'shadow-[inset_0_0_0_1.5px_var(--slate-line)]'}`}>{active && <svg viewBox="0 0 24 24" className="size-2.5" fill="none" stroke="currentColor" strokeWidth="4"><path d="M5 12l5 5L20 7" /></svg>}</span><SourceIcon source={source} /><span className={`truncate ${active ? `font-semibold ${tone.source.label}` : ''}`}>{source}</span></span>
            {count != null && <span className="font-mono text-xs text-muted-foreground">{number(count)}</span>}
          </span>
          {count != null && <Meter value={count} max={max} kind="source" strong={active} />}
        </button>
      })}
    </div>
  </div>
}

const usageOptions: Array<[string, string]> = [['all', 'All'], ['included', 'Included'], ['excluded', 'Excluded'], ['pending', 'Pending']]

function UsagePanel({ usage, set, counts }: { usage: string; set: Set; counts?: Record<string, number> }) {
  const all = counts ? (counts.included || 0) + (counts.excluded || 0) : 0
  return <div className="grid grid-cols-1 gap-1">
    <PanelTitle kind="usage">Usage</PanelTitle>
    {usageOptions.map(([value, label]) => {
      const count = !counts ? undefined : value === 'all' ? all : counts[value]
      const active = usage === value
      return <button type="button" key={value} onClick={() => set({ usage: value, page: 1 })} className={`grid gap-1 rounded-lg px-2 py-1.5 text-left ${active ? 'bg-moss-soft' : 'hover:bg-hover'}`}>
        <span className="flex justify-between text-sm"><span className={active ? `font-semibold ${tone.usage.label}` : ''}>{label}</span>{count != null && <span className="font-mono text-xs text-muted-foreground">{number(count)}</span>}</span>
        {count != null && <Meter value={count} max={Math.max(1, all)} kind="usage" strong={active} />}
      </button>
    })}
  </div>
}

function AddressPanel({ address, set }: { address: string; set: Set }) {
  const [draft, setDraft] = useState(address)
  // Its own form, inside the search box's. React carries a submit up through the portal, so it stops here.
  return <form className="grid gap-2" onSubmit={event => { event.preventDefault(); event.stopPropagation(); set({ address: draft.trim(), page: 1 }) }}>
    <PanelTitle kind="words">Address or title contains</PanelTitle>
    <div className="flex gap-2"><Input autoFocus className="h-8 text-[13px]" value={draft} onChange={event => setDraft(event.target.value)} placeholder="tampa.gov/agenda" /><Button size="sm" type="submit">Apply</Button></div>
  </form>
}

/** One result. Without a document it is the same row with every data slot masked, so the page and its skeleton share one layout. */
function ResultRow({ doc, questions }: { doc?: Document; questions: Question[] }) {
  const titleRef = useRef<HTMLElement>(null)
  if (!doc) return <div aria-busy className="flex items-start gap-6 py-2.5">
    <span className="grid min-w-0 flex-1 gap-1">
      <b className="text-sm leading-5 font-medium"><Skeleton mask="City Council Regular Session — Minutes" /></b>
      <span className="truncate text-xs"><Skeleton mask="tampa.gov · https://www.tampa.gov/agendas/2025/res.pdf · 14.2k chars" /></span>
    </span>
    <span className="hidden w-56 justify-end gap-1.5 pt-0.5 md:flex"><Skeleton className="h-5 w-20 rounded-full" /><Skeleton className="h-5 w-24 rounded-full" /></span>
  </div>
  const badges = classificationBadges(doc.classifications, questions).slice(0, 3)
  const armTransition = () => { if (titleRef.current) titleRef.current.style.viewTransitionName = documentTransitionName(doc) }
  const disarmTransition = () => { if (titleRef.current) titleRef.current.style.viewTransitionName = '' }
  return <div className={`group relative flex items-start gap-6 py-2.5 ${LIST_ROW} ${doc.excluded ? 'opacity-55' : ''}`} onPointerDown={armTransition} onMouseLeave={disarmTransition}>
    <DocumentLink doc={doc} className="grid min-w-0 flex-1 gap-1 after:absolute after:inset-0">
      <b ref={titleRef} className="w-fit text-sm leading-5 font-medium wrap-anywhere">{doc.title || tail(doc.resource)}</b>
      <span className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
        <span className="inline-flex shrink-0 items-center gap-1.5 text-foreground/80"><SourceIcon source={doc.source} size={14} />{doc.source}</span>
        <span className="truncate" title={`${doc.resource} · ${characters(doc.chars)} · blob ${shortSha(doc.blob_sha)}`}>{doc.resource.replace(/^https?:\/\//, '')}</span>
        {doc.excluded && <span className="shrink-0 rounded px-1.5 py-px font-medium text-destructive shadow-[inset_0_0_0_1px_var(--destructive-line)]">excluded</span>}
      </span>
    </DocumentLink>
    {badges.length > 0 && <span className="hidden max-w-56 shrink-0 flex-wrap justify-end gap-1.5 pt-0.5 md:flex">
      {badges.map(badge => <span key={badge.key} className={`rounded px-2 py-0.5 text-xs font-medium ${badge.tone === 'muted' ? 'text-muted-foreground shadow-[inset_0_0_0_1px_var(--rule)]' : tone.classifier.on}`}>{badge.text}</span>)}
    </span>}
  </div>
}

function Meter({ value, max, kind, strong }: { value: number; max: number; kind: Tone; strong: boolean }) {
  return <span className="block h-1 rounded-full bg-track"><i className={`block h-full rounded-full ${strong ? tone[kind].bar : tone[kind].faint}`} style={{ width: `${Math.max(value ? 2 : 0, value / max * 100)}%` }} /></span>
}

/** How a classifier's scores spread over the matching documents, a bar per tenth, with the chosen band lit. */
function Histogram({ bins, from, to, active }: { bins: number[]; from: number; to: number; active: boolean }) {
  const top = Math.max(1, ...bins)
  return <span className="flex h-7 items-end gap-[2px]" aria-hidden>
    {bins.map((count, tenth) => {
      const inside = tenth / 10 + 0.05 >= from && tenth / 10 + 0.05 <= to
      return <i key={tenth} title={`${(tenth / 10).toFixed(1)}–${((tenth + 1) / 10).toFixed(1)}: ${count}`} className={`flex-1 rounded-t-[2px] ${active && inside ? tone.classifier.bar : active ? 'bg-rule' : tone.classifier.faint}`} style={{ height: `${Math.max(count ? 8 : 3, count / top * 100)}%` }} />
    })}
  </span>
}

/**
 * Search before its data arrives, in the shape the address opens: the question and its
 * box when nothing has been asked, else the box and a page of results with every row masked.
 */
function SearchSkeleton() {
  const search = Route.useSearch()
  if (!asking(search)) return <div aria-busy className="flex min-h-[calc(var(--panel-h)-var(--page-y)*2)] flex-col items-center">
    <div className="flex w-full flex-1 flex-col items-center justify-center gap-6 pb-[8vh]">
      <h1 className="text-center font-serif text-[34px] leading-10 tracking-[-0.01em] sm:text-[48px] sm:leading-[52px]">What should we look for?</h1>
      <div className="h-[110px] w-full max-w-[720px] rounded-[20px] border border-input bg-background shadow-[0_1px_2px_rgba(26,23,18,0.04),0_10px_30px_rgba(26,23,18,0.06)]" />
      <p className="flex h-6 items-center text-[13px]"><Skeleton mask="271,601 documents from 66 sources" /></p>
    </div>
  </div>
  return <div aria-busy>
    <div className="flex h-11 items-center gap-2 rounded-full bg-muted pr-2 pl-4 sm:ml-8"><Search className="size-4 shrink-0 text-muted-foreground" /><span className="text-[15px]">{search.text}</span></div>
    <section className="mt-14 grid sm:pl-8">
      {Array.from({ length: 8 }, (_, i) => <ResultRow key={i} questions={[]} />)}
    </section>
  </div>
}
