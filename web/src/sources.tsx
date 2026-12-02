import { useMemo, useState, type ReactNode } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate } from '@tanstack/react-router'
import { ChevronRight, CircleCheck, CirclePlay, Download, Ellipsis, ListChecks, Microscope, Pause, Play, Plus, ScrollText, Search, Settings, Trash2, Undo2, X } from 'lucide-react'
import { api, type JobPart, type JobState, type LaneHolder, type ListedSource, type NewSource, type SourceDetail, type SourceStage } from './api'
import { AttemptRow } from './attempts'
import { AddSource } from './add-source'
import { SourceSettings } from './source-settings'
import { InvestigateDialog, useInvestigate } from './investigate'
import { queries } from './queries'
import { Bar, useJobs, useOpenJob } from './jobs'
import { StopJobButton as StopButton } from './job'
import { activeJobs, activeParts, jobScope, jobTitle, partStage } from './job-state'
import { moment, number, percent, plural, sourcesPhrase, tail } from './format'
import { SourceIcon } from './host-icon'
import { behind, needsYou, runAction, standing, type Mark, type Standing } from './source-state'
import { BackToSources, Empty, ErrorBox, IconButton, LIST_ROW, PageHeader, Pulse, SectionHead, Spinner, When } from './ui'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/skeleton'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'

/** The run that holds the lane, whichever process started it: it can be watched and stopped. */
const useLaneJob = () => activeJobs(useJobs()).find(job => job.kind === 'run')

/** Keeps the list and every source's page current after something changed them. */
function useRefresh() {
  const client = useQueryClient()
  return () => { client.invalidateQueries({ queryKey: ['source'] }); client.invalidateQueries({ queryKey: ['sources'] }) }
}

// ── the list ───────────────────────────────────────────────────────────────

/** The two acquisition stages. A run that skips both fetches nothing and finishes what is stored. */
const ACQUIRE = ['discover', 'collect']

export function Sources() {
  const { data, error } = useQuery(queries.sources())
  const job = useLaneJob()
  const open = useOpenJob()
  const refresh = useRefresh()
  const [adding, setAdding] = useState<NewSource | null>(null)
  const [investigating, setInvestigating] = useState(false)
  const [find, setFind] = useState('')
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set())
  const [removing, setRemoving] = useState(false)

  const { rows, removed, waiting, enabled, totalCollected } = useMemo(() => {
    const all = data?.sources ?? []
    const rows = all.filter(source => !source.removed).map(source => ({ source, standing: standing(source, job) }))
    const removed = all.filter(source => source.removed)
    const waiting = rows.filter(row => needsYou(row.standing))
    const enabled = rows.filter(({ source }) => source.enabled).map(({ source }) => source.id)
    const totalCollected = rows.reduce((sum, { source }) => sum + source.stages.collected, 0)
    return { rows, removed, waiting, enabled, totalCollected }
  }, [data?.sources, job])
  const words = find.trim().toLowerCase()
  const shown = rows.filter(({ source }) => !words || source.id.toLowerCase().includes(words) || source.target.toLowerCase().includes(words))
  // A selection is of sources still here; one removed or renamed elsewhere drops out of it.
  const picked = rows.filter(({ source }) => selected.has(source.id)).map(({ source }) => source)
  const lane = data?.running ?? null

  const pick = (id: string, on: boolean) => setSelected(current => { const next = new Set(current); if (on) next.add(id); else next.delete(id); return next })
  const clear = () => { setSelected(new Set()); setRemoving(false) }
  // The run's id is its job's id, so the page goes to it the moment it is accepted.
  const run = useMutation({
    mutationFn: ({ sources, skip }: { sources: string[]; skip?: string[] }) => api.runSources(sources, { skip }),
    onSuccess: ({ run_id }) => { open(run_id); clear(); refresh() },
  })
  const each = useMutation({
    mutationFn: (change: (id: string) => Promise<unknown>) => Promise.all(picked.map(source => change(source.id))),
    onSuccess: () => { clear(); refresh() },
  })
  const allPaused = picked.length > 0 && picked.every(source => !source.enabled)
  const busy = Boolean(lane) || run.isPending
  const held = lane ? 'Another run holds the lane. It can start when that one finishes.' : undefined

  // What most of a group has in common is said once, at its head. A row says only what sets it apart.
  const groups = GROUPS.map(group => {
    const rows = shown.filter(row => row.standing.mark === group.mark)
    const said = new Map<string, number>()
    for (const { standing } of rows) said.set(standing.words, (said.get(standing.words) ?? 0) + 1)
    const [common, count] = [...said].sort((a, b) => b[1] - a[1])[0] ?? ['', 0]
    return { ...group, rows, common: rows.length > 1 && count > rows.length / 2 && common !== group.label ? common : '' }
  }).filter(group => group.rows.length)

  return <>
    <PageHeader title="Sources" detail={data ? <>{plural(rows.length, 'source')} · {plural(totalCollected, 'document')}{waiting.length > 0 && <span className="text-flame-ink"> · {number(waiting.length)} {waiting.length === 1 ? 'needs' : 'need'} you</span>}</> : undefined}>
      <div className="flex w-full items-center gap-2 sm:w-auto">
        <label className="relative min-w-0 flex-1 sm:w-60 sm:flex-none">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input value={find} onChange={event => setFind(event.target.value)} placeholder="Find a source" aria-label="Find a source by name or address" className="pl-8" />
        </label>
        <IconButton label="Investigate an address" variant="outline" onClick={() => setInvestigating(true)}><Microscope /></IconButton>
        <IconButton label="Add a source" variant="outline" onClick={() => setAdding({ id: '', site: '' })}><Plus /></IconButton>
        <Tooltip><TooltipTrigger asChild><Button asChild variant="outline" size="icon" aria-label="Ingest URLs"><Link to="/ingest"><Download /></Link></Button></TooltipTrigger><TooltipContent>Ingest URLs into a source</TooltipContent></Tooltip>
        {/* The one button that starts everything is the one that stops it while it runs. */}
        {job?.stoppable
          ? <StopButton id={job.id} icon />
          : <IconButton label={held ?? 'Run every source'} disabled={busy || !enabled.length} onClick={() => run.mutate({ sources: enabled })}>{run.isPending ? <Spinner /> : <Play />}</IconButton>}
      </div>
    </PageHeader>
    <div className="grid grid-cols-1 gap-7">
      {job ? <WorkingNow job={job} /> : lane && <LaneBanner holder={lane} />}
      {[error, run.error, each.error].map((error, i) => error && <ErrorBox key={i} error={error} />)}
      <div className="grid grid-cols-1 gap-6">
        {groups.map(group => <section key={group.mark} className="grid grid-cols-1">
          <div className="group/head flex h-8 items-center gap-2.5 text-[13px]">
            <StandingMark mark={group.mark} />
            <h2 className="font-medium">{group.label}</h2>
            <span className="text-muted-foreground tabular-nums">{number(group.rows.length)}</span>
            {group.common && <span className="min-w-0 truncate text-muted-foreground max-sm:hidden">· {group.common}</span>}
            <button type="button" onClick={() => setSelected(new Set([...selected, ...group.rows.map(({ source }) => source.id)]))} className="text-xs text-muted-foreground opacity-0 hover:text-foreground focus-visible:opacity-100 group-hover/head:opacity-100 max-md:opacity-100">Select all</button>
          </div>
          {group.rows.map(({ source, standing }) => <SourceRow key={source.id} source={source} standing={standing} says={standing.words !== group.common && standing.words !== group.label} selected={selected.has(source.id)} onSelect={on => pick(source.id, on)} />)}
        </section>)}
        {data && !rows.length && <Empty>No sources yet. Investigate an address, then add it.</Empty>}
        {data && rows.length > 0 && !shown.length && <p className="py-6 text-sm text-muted-foreground">No source matches.</p>}
      </div>
      {removed.length > 0 && <Removed sources={removed} />}
    </div>
    {/* What can be done with the ticked sources rides at the foot of the window, out of the list's way. */}
    {picked.length > 0 && <div className="fixed inset-x-0 bottom-5 z-30 flex justify-center px-4">
      <div className="flex max-w-full items-center gap-1 rounded-xl bg-foreground py-1.5 pr-1.5 pl-4 text-[13px] text-background shadow-[0_10px_30px_rgba(26,23,18,0.3)] [&_button:not([data-variant=destructive])]:text-background [&_button:not([data-variant=destructive])]:hover:bg-background/15 [&_button:not([data-variant=destructive])]:hover:text-background">
        {removing
          ? <>
            <span className="min-w-0 pr-2">Remove {plural(picked.length, 'source')}? What {picked.length === 1 ? 'it' : 'they'} collected stays.</span>
            <Button size="sm" variant="destructive" disabled={each.isPending} onClick={() => each.mutate(id => api.setSourceRemoved(id, true))}>Remove</Button>
            <Button size="sm" variant="ghost" onClick={() => setRemoving(false)}>Keep</Button>
          </>
          : <>
            <b className="pr-2 font-medium tabular-nums">{number(picked.length)} selected</b>
            <IconButton size="icon-sm" variant="ghost" label={held ?? (picked.length === 1 ? 'Run it' : `Run these ${number(picked.length)} together`)} disabled={busy} onClick={() => run.mutate({ sources: picked.map(source => source.id) })}><Play /></IconButton>
            <IconButton size="icon-sm" variant="ghost" label={held ?? 'Finish processing: read, index and embed what is collected. Nothing is fetched.'} disabled={busy} onClick={() => run.mutate({ sources: picked.map(source => source.id), skip: ACQUIRE })}><ListChecks /></IconButton>
            <IconButton size="icon-sm" variant="ghost" label={allPaused ? 'Unpause' : 'Pause: a run over every source skips them'} disabled={each.isPending} onClick={() => each.mutate(id => api.setSourceEnabled(id, allPaused))}>{allPaused ? <CirclePlay /> : <Pause />}</IconButton>
            <IconButton size="icon-sm" variant="ghost" label="Remove: hide them and never run them again" onClick={() => setRemoving(true)}><Trash2 /></IconButton>
            <IconButton size="icon-sm" variant="ghost" label="Clear the selection" onClick={clear}><X /></IconButton>
          </>}
      </div>
    </div>}
    {adding && <AddSource initial={adding} onClose={() => setAdding(null)} />}
    {investigating && <InvestigateDialog onClose={() => setInvestigating(false)} />}
  </>
}

/** The list is grouped by where each source stands, the ones that want something first. */
const GROUPS: Array<{ mark: Mark; label: string }> = [
  { mark: 'working', label: 'Working' },
  { mark: 'blocked', label: 'Stuck' },
  { mark: 'waiting', label: 'Needs you' },
  { mark: 'done', label: 'Up to date' },
  { mark: 'paused', label: 'Paused' },
]

export function SourcesSkeleton() {
  return <>
    <PageHeader title="Sources" detail=" ">
      <div className="flex w-full items-center gap-2 sm:w-auto"><Skeleton className="h-9 min-w-0 flex-1 rounded-md sm:w-60 sm:flex-none" /><Button variant="outline" size="icon" disabled><Microscope /></Button><Button variant="outline" size="icon" disabled><Plus /></Button><Button variant="outline" size="icon" disabled><Download /></Button><Button size="icon" disabled><Play /></Button></div>
    </PageHeader>
    <div aria-busy className="grid grid-cols-1">
      <div className="flex h-8 items-center text-[13px]"><Skeleton mask="Up to date 12" /></div>
      {Array.from({ length: 7 }, (_, i) => <div key={i} className="flex h-11 items-center gap-3">
        <Skeleton className="size-[18px] rounded-[4px]" />
        <span className="text-sm"><Skeleton mask="hillsborough-transportation" /></span>
        <span className="flex-1" />
        <span className="text-[13px]"><Skeleton mask="19,330" /></span>
      </div>)}
    </div>
  </>
}

/**
 * One source in a line: its name and address, what sets its standing apart from its
 * group's, how many documents it holds and when it was last collected. The row is a link to the
 * source's page; its tick sits above the link, so ticking it does not navigate.
 */
function SourceRow({ source, standing, says, selected, onSelect }: { source: ListedSource; standing: Standing; /** Whether its standing says more than its group's head already does. */ says: boolean; selected: boolean; onSelect: (on: boolean) => void }) {
  return <div className={`group relative flex h-11 items-center gap-3 ${LIST_ROW} ${selected ? 'bg-muted' : ''}`}>
    <span className="relative grid size-[18px] shrink-0 place-items-center">
      <SourceIcon source={source.id} size={18} className={`transition-opacity group-hover:opacity-0 max-md:group-hover:opacity-100 ${selected ? 'opacity-0' : ''}`} />
      <input type="checkbox" checked={selected} aria-label={`Select ${source.id}`} onChange={event => onSelect(event.target.checked)} className={`absolute z-10 size-3.5 accent-foreground opacity-0 group-hover:opacity-100 focus-visible:opacity-100 max-md:hidden ${selected ? 'opacity-100' : ''}`} />
    </span>
    <Link to="/sources/$id" params={{ id: source.id }} className={`max-w-[60%] shrink-0 truncate text-sm font-medium after:absolute after:inset-0 ${source.enabled ? '' : 'text-muted-foreground'}`}>{source.id}</Link>
    <span className="min-w-0 truncate text-[13px] text-muted-foreground max-md:hidden">{hostOf(source.target)}</span>
    <span className="flex-1" />
    {says && <span className={`min-w-0 shrink truncate text-xs max-lg:hidden ${standing.mark === 'working' ? 'text-flame-ink' : standing.mark === 'blocked' ? 'text-destructive' : 'text-muted-foreground'}`} title={standing.words}>{standing.words}</span>}
    <span className="w-20 shrink-0 text-right text-[13px] tabular-nums">{source.stages.collected ? number(source.stages.collected) : <span className="text-muted-foreground">—</span>}</span>
    <span className="w-36 shrink-0 text-right text-xs text-muted-foreground max-sm:hidden">{source.last_run ? <When at={source.last_run.started_at} /> : 'never'}</span>
  </div>
}

/** The mark a source's standing wears: a turning ring while it works, a check when it is done, a dot when it waits, is stuck or is paused. */
function StandingMark({ mark }: { mark: Mark }) {
  return {
    working: <span className="grid size-4 shrink-0 place-items-center text-flame"><Spinner /></span>,
    done: <CircleCheck className="size-4 shrink-0 text-moss" aria-hidden />,
    waiting: <span className="grid size-4 shrink-0 place-items-center"><span className="size-2 rounded-full bg-flame" /></span>,
    blocked: <span className="grid size-4 shrink-0 place-items-center"><span className="size-2 rounded-full bg-destructive" /></span>,
    paused: <span className="grid size-4 shrink-0 place-items-center"><span className="size-2 rounded-full bg-stone" /></span>,
  }[mark]
}

/** A source's mark and the few words beside it. */
function StandingLine({ standing }: { standing: Standing }) {
  const tone = standing.mark === 'working' ? 'text-flame-ink' : standing.mark === 'done' || standing.mark === 'paused' ? 'text-muted-foreground' : ''
  return <span className="flex min-w-0 items-center gap-2">
    <StandingMark mark={standing.mark} />
    <span className={`truncate ${tone}`} title={standing.words}>{standing.words}</span>
    {standing.count && <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{standing.count}</span>}
  </span>
}

/** An address without its scheme or trailing slash: `www.tampa.gov`, `www.youtube.com/@CityofTampa`. */
const hostOf = (target: string) => target.replace(/^https?:\/\//, '').replace(/\/$/, '')

/** How many sources the strip above the list draws a card for. */
const CARDS = 5

/**
 * The run under way. While it collects, a card a source: what each is doing, how far
 * through, and the address it has in hand. After collection the run reads, indexes and
 * embeds for every source at once, and that is one line. A click opens the run's page.
 */
function WorkingNow({ job }: { job: JobState }) {
  const open = useOpenJob()
  // The sources being collected right now, a handful at most: the run's own page has every one.
  const started = !job.step ? activeParts(job).filter(part => part.step !== undefined) : []
  const parts = started.slice(0, CARDS)
  return <section className="grid gap-2">
    <div className="flex items-center gap-2 text-xs">
      <span className="text-flame"><Pulse /></span>
      <span className="font-medium text-flame-ink">Working now</span>
      <span className="min-w-0 flex-1 truncate text-muted-foreground" title={job.label}>{jobScope(job)}</span>
    </div>
    {parts.length || started.length
      ? <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
        {parts.map(part => <button key={part.name} type="button" onClick={() => open(job.id)} className="grid min-w-0 content-start gap-2 rounded-lg border bg-card p-3 text-left hover:bg-hover">
          <span className="flex min-w-0 items-center gap-2 text-sm font-medium"><SourceIcon source={part.name} size={18} /><span className="truncate">{part.name}</span><span className="shrink-0 text-xs font-normal text-flame-ink">{partStage(part)}</span><span className="flex-1" /><span className="shrink-0 font-mono text-xs font-normal text-muted-foreground">{part.total ? `${number(part.done ?? 0)} / ${number(part.total)}` : ''}</span></span>
          <Bar job={part} thin />
          <span className="truncate font-mono text-[11px] text-muted-foreground">{part.current ? tail(part.current) : part.message ?? ' '}</span>
        </button>)}
        {started.length > parts.length && <button type="button" onClick={() => open(job.id)} className="grid place-items-center rounded-lg bg-muted/60 p-3 text-[13px] text-muted-foreground hover:bg-muted hover:text-foreground">and {plural(started.length - parts.length, 'more source')}</button>}
      </div>
      : <button type="button" onClick={() => open(job.id)} className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2 rounded-lg border bg-card px-3.5 py-3 text-left hover:bg-hover">
        <span className="text-sm font-medium">{jobTitle(job)}</span>
        <span className="min-w-24 flex-1"><Bar job={job} /></span>
        <span className="shrink-0 font-mono text-xs text-muted-foreground">{job.total ? `${number(job.done ?? 0)} / ${number(job.total)}` : job.message}</span>
        <span className="shrink-0 font-mono text-xs font-medium">{percent(job.done, job.total)}</span>
      </button>}
  </section>
}

/** What was removed: hidden from the list and never run, with everything collected kept. Each can be brought back. */
function Removed({ sources }: { sources: ListedSource[] }) {
  const refresh = useRefresh()
  const restore = useMutation({ mutationFn: (id: string) => api.setSourceRemoved(id, false), onSuccess: refresh })
  return <details className="group text-sm">
    <summary className="flex cursor-pointer list-none items-center gap-2 text-[13px] text-muted-foreground hover:text-foreground"><ChevronRight className="size-3.5 transition-transform group-open:rotate-90" />Removed<span className="tabular-nums">{sources.length}</span></summary>
    <p className="pt-2 pb-1 text-[13px] text-muted-foreground">Hidden and never run. Everything they collected is still in the archive and in search.</p>
    {sources.map(source => <div key={source.id} className="flex items-center gap-3 py-2">
      <SourceIcon source={source.id} size={18} />
      <span className="min-w-0 flex-1 truncate text-muted-foreground"><Link to="/sources/$id" params={{ id: source.id }} className="font-medium text-foreground hover:underline">{source.id}</Link> · {hostOf(source.target)} · {plural(source.stages.collected, 'document')}</span>
      <IconButton size="icon-sm" label={`Restore ${source.id}`} variant="outline" disabled={restore.isPending} onClick={() => restore.mutate(source.id)}><Undo2 /></IconButton>
    </div>)}
    {restore.error && <ErrorBox error={restore.error} />}
  </details>
}

/**
 * The run holding the store's one lane. A second run waits for it; a click while it holds
 * says so. Its job is on the board whichever process started it — the page, a schedule or
 * a `centinel run` in a terminal — under the run id, so it can be watched and stopped.
 */
function LaneBanner({ holder }: { holder: LaneHolder }) {
  const open = useOpenJob()
  const job = useJobs().find(job => !job.outcome && (holder.operation ? job.kind === holder.operation && job.label === holder.sources?.join(', ') : job.id === holder.started_at))
  return <div className="flex items-center gap-3 rounded-lg bg-flame-soft px-4 py-3 text-sm text-flame-ink shadow-[inset_0_0_0_1px_var(--flame-line)]">
    <span className="size-2 shrink-0 animate-pulse rounded-full bg-flame" />
    <span className="min-w-0 flex-1" title={holder.sources?.join(', ')}>{holder.operation ? `${holder.operation} is processing` : 'A run is collecting'} {holder.sources?.length ? sourcesPhrase(holder.sources) : 'every enabled source'}, started {moment(holder.started_at)}{holder.schedule ? ` by the ${holder.schedule} schedule` : ''}. Another waits for it to finish.</span>
    {job && <IconButton size="icon-sm" label="Open the log" variant="outline" onClick={() => open(job.id)}><ScrollText /></IconButton>}
    {job?.stoppable && <StopButton id={job.id} icon />}
  </div>
}

// ── one source ───────────────────────────────────────────────────────────────

export function SourcePage({ id }: { id: string }) {
  const { data, error } = useQuery(queries.source(id))
  if (error) return <><BackToSources /><ErrorBox error={error} /></>
  if (!data) return <SourceSkeleton id={id} />
  return <SourceView id={id} detail={data} />
}

function SourceView({ id, detail }: { id: string; detail: SourceDetail }) {
  const [settings, setSettings] = useState(false)
  const navigate = useNavigate()
  const open = useOpenJob()
  const refresh = useRefresh()
  const { source, summary, definition } = detail
  const job = useLaneJob()
  const here = standing(source, job)
  const lane = detail.running
  const held = lane ? 'Another run holds the lane. It can start when that one finishes.' : undefined
  // The run's id is its job's id, so the page goes to it the moment it is accepted.
  const run = useMutation({ mutationFn: (skip: string[]) => api.runSource(id, { skip }), onSuccess: ({ run_id }) => { open(run_id); refresh() } })
  const stage = useMutation({ mutationFn: ({ stage, again }: { stage: SourceStage; again?: boolean }) => api.startSourceStage(id, stage, again), onSuccess: ({ id: job }) => { open(job); refresh() } })
  const enable = useMutation({ mutationFn: (enabled: boolean) => api.setSourceEnabled(id, enabled), onSuccess: refresh })
  const remove = useMutation({ mutationFn: (removed: boolean) => api.setSourceRemoved(id, removed), onSuccess: (_, removed) => { refresh(); if (removed) void navigate({ to: '/sources' }) } })
  const investigate = useInvestigate()
  const busy = Boolean(lane) || run.isPending || stage.isPending

  return <>
    <BackToSources />
    <PageHeader title={id} detail={<span className="inline-flex items-center gap-2"><SourceIcon source={id} size={16} />{source.kind === 'channel' ? 'Channel' : 'Website'} · {hostOf(source.target)}</span>}>
      <div className="flex shrink-0 flex-wrap gap-2">
        {source.removed
          ? <IconButton label="Restore it, as it was" disabled={remove.isPending} onClick={() => remove.mutate(false)}><Undo2 /></IconButton>
          : here.mark === 'working'
            ? job?.stoppable ? <StopButton id={job.id} icon /> : null
            : <IconButton label={held ?? (runAction(source) === 'resume' ? 'Resume where it stopped' : 'Run it')} disabled={busy} onClick={() => run.mutate([])}>{run.isPending ? <Spinner /> : <Play />}</IconButton>}
        <IconButton label="Settings" variant="outline" onClick={() => setSettings(true)}><Settings /></IconButton>
        <DropdownMenu>
          <DropdownMenuTrigger asChild><Button variant="outline" size="icon" aria-label="More"><Ellipsis /></Button></DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem disabled={busy || source.removed} onSelect={() => run.mutate(['embed'])}>Run without embedding</DropdownMenuItem>
            <DropdownMenuItem disabled={busy} onSelect={() => stage.mutate({ stage: 'extract', again: true })}>Read everything again</DropdownMenuItem>
            {source.kind === 'channel' && <DropdownMenuItem disabled={busy} onSelect={() => stage.mutate({ stage: 'transcribe' })}>Transcribe recordings</DropdownMenuItem>}
            <DropdownMenuItem disabled={source.kind !== 'site' || investigate.isPending} onSelect={() => investigate.mutate(source.target)}>Investigate it again</DropdownMenuItem>
            <DropdownMenuSeparator />
            {!source.removed && <DropdownMenuItem disabled={enable.isPending} onSelect={() => enable.mutate(!source.enabled)}>{source.enabled ? 'Pause' : 'Unpause'}</DropdownMenuItem>}
            {!source.removed && <DropdownMenuItem variant="destructive" disabled={remove.isPending} onSelect={() => remove.mutate(true)}>Remove</DropdownMenuItem>}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </PageHeader>
    <div className="grid grid-cols-1 gap-8">
      <div className="grid gap-3">
        {source.removed
          ? <p className="text-sm text-muted-foreground">Removed: hidden from the list and never run. Everything it collected is still in the archive. Restore brings it back as it was.</p>
          : here.mark === 'working' && job
            ? <RunStrip job={job} part={job.parts?.find(part => part.name === id)} />
            : <span className="text-sm"><StandingLine standing={here.mark === 'paused' ? { mark: 'paused', words: 'Paused: a run over every source skips it. Run starts it anyway.' } : here} /></span>}
        {lane && here.mark !== 'working' && <LaneBanner holder={lane} />}
        {[run.error, stage.error, enable.error, remove.error, investigate.error].map((error, i) => error && <ErrorBox key={i} error={error} />)}
      </div>

      <Pipeline source={source} busy={busy} held={held} pending={stage.isPending ? stage.variables.stage : undefined} onStart={which => stage.mutate({ stage: which })} />

      <section className="grid">
        <SectionHead>Recent collections</SectionHead>
        {detail.runs.map(attempt => <AttemptRow key={attempt.run_id} attempt={attempt} />)}
        {!detail.runs.length && <p className="py-2 text-[13px] text-muted-foreground">It has not been collected yet.</p>}
      </section>

      <section className="grid">
        <More title="How it is collected" aside={definition.strategy ? `${definition.strategy}, pinned` : summary?.last_discovery?.method}>
          <Facts rows={[
            ['Address', source.target],
            ['Method', definition.strategy ? `${definition.strategy} (pinned)` : 'asked on every run'],
            ['Last discovery', summary?.last_discovery ? `${moment(summary.last_discovery.at)} · ${summary.last_discovery.method} · ${plural(summary.last_discovery.addresses, 'address', 'addresses')}` : 'never'],
            ['Collected', summary ? plural(summary.observations, 'observation') : '—'],
            ...(definition.rps ? [['Requests a second', String(definition.rps)] as [string, string]] : []),
            ...(definition.matches?.length ? [['Only addresses containing', definition.matches.join(', ')] as [string, string]] : []),
            ...(source.kind === 'channel' ? [
              ['Language', definition.lang ?? `default (${detail.settings_options.defaults.lang})`] as [string, string],
              ['Audio fallback', definition.audio_if_no_captions === false ? 'never' : 'when captions are missing'] as [string, string],
            ] : []),
          ]} />
        </More>
        {summary?.problems.length ? <More title={`${plural(summary.problems.length + (summary.problems_truncated ?? 0), 'address', 'addresses')} not live`}>
          {summary.problems.map(problem => <div key={problem.natural_key} className="grid gap-0.5 py-2">
            <span className="flex items-baseline gap-2"><Badge variant="outline">{problem.state}</Badge><span className="min-w-0 truncate font-mono text-[13px]">{problem.natural_key}</span></span>
            <span className="text-xs text-muted-foreground">{plural(problem.consecutive_failures, 'failure')} since {moment(problem.since)}{problem.detail ? ` · ${problem.detail}` : ''}</span>
          </div>)}
        </More> : null}
        <More title="Links that leave this site"><div className="py-1 text-[13px]"><CrumbsFact id={id} /></div></More>
      </section>
    </div>
    {settings && <SourceSettings definition={definition} options={detail.settings_options} onClose={() => setSettings(false)} />}
  </>
}

export function SourceSkeleton({ id }: { id?: string }) {
  return <>
    <BackToSources />
    <PageHeader title={id ?? '…'} detail="Website">
      <div className="flex shrink-0 gap-2"><Button size="icon" disabled><Play /></Button><Button variant="outline" size="icon" disabled><Settings /></Button><Button variant="outline" size="icon" disabled><Ellipsis /></Button></div>
    </PageHeader>
    <div aria-busy className="grid grid-cols-1 gap-9">
      <div className="grid grid-cols-2 gap-x-8 gap-y-7 lg:grid-cols-4">{STAGE_NAMES.map(label => <div key={label} className="grid content-start gap-1.5"><Skeleton className="h-1 rounded-full" /><span className="mt-1.5 text-xs text-muted-foreground">{label}</span><b className="text-2xl leading-8"><Skeleton mask="20,123" /></b></div>)}</div>
      <section className="grid"><SectionHead>Recent collections</SectionHead>{Array.from({ length: 3 }, (_, i) => <Skeleton key={i} className="my-2 h-6" />)}</section>
    </div>
  </>
}

const STAGE_NAMES = ['Collected', 'Read', 'Indexed', 'Embedded']

/**
 * Where a source stands, as the four stages a document goes through, left to right. Each
 * is a number, a bar for how much of the stage before it got this far, and one line for
 * what is missing. The stage with work left carries the button that does it, and only
 * that one: a stage ahead of it has nothing to do until it runs.
 */
function Pipeline({ source, busy, held, pending, onStart }: { source: ListedSource; busy: boolean; held?: string; pending?: SourceStage; onStart: (stage: SourceStage) => void }) {
  const { stages } = source
  const left = behind(stages)
  const { live = 0, gone = 0, blocked = 0, error = 0 } = source.liveness
  const notLive = gone + blocked + error
  const uncollected = Math.max(0, source.resources - live - notLive)
  const next: SourceStage | undefined = left.read ? 'extract' : left.indexed ? 'index' : left.embedded || (stages.embedded === undefined && stages.indexed) ? 'embed' : undefined
  const start = (stage: SourceStage, label: string) => next === stage && !source.removed && <Tooltip>
    <TooltipTrigger asChild><span className="mt-1 inline-flex w-fit"><Button size="sm" variant="outline" disabled={busy} onClick={() => onStart(stage)}>{pending === stage ? <Spinner /> : <Play />}{label}</Button></span></TooltipTrigger>
    {held && <TooltipContent>{held}</TooltipContent>}
  </Tooltip>
  const waiting = (n: number) => n ? `${number(n)} waiting` : ''
  return <div className="grid grid-cols-2 gap-x-8 gap-y-7 lg:grid-cols-4">
    <Stage label="Collected" value={live} of={source.resources} share={source.resources ? (live + notLive) / source.resources : 0}
      note={[gone && `${number(gone)} gone`, blocked && `${number(blocked)} blocked`, error && `${number(error)} failing`, uncollected && `${number(uncollected)} to collect`].filter(Boolean).join(' · ') || (source.resources ? 'every address is live' : 'nothing yet')}
      warn={Boolean(uncollected || blocked || error)} />
    <Stage label="Read" value={stages.read} share={stages.collected ? (stages.read + stages.unreadable) / stages.collected : 0}
      note={[waiting(left.read), stages.unreadable && `${number(stages.unreadable)} could not be read`].filter(Boolean).join(' · ') || (stages.read ? 'all of it' : '')}
      warn={Boolean(left.read)} action={start('extract', 'Read the rest')} />
    <Stage label="Indexed" value={stages.indexed} share={stages.read ? stages.indexed / stages.read : 0}
      note={waiting(left.indexed) || (stages.indexed ? 'searchable by keyword' : '')} warn={Boolean(left.indexed)} action={start('index', 'Index the rest')} />
    <Stage label="Embedded" value={stages.embedded ?? 0} share={stages.indexed ? (stages.embedded ?? 0) / stages.indexed : 0}
      note={stages.embedded === undefined ? 'nothing in this archive is embedded yet' : waiting(left.embedded) || (stages.embedded ? 'searchable by meaning' : '')}
      warn={Boolean(left.embedded)} action={start('embed', stages.embedded ? 'Embed the rest' : 'Embed')} />
  </div>
}

/** One stage: how far it got as a bar, the number that got there, and what is missing in a line. */
function Stage({ label, value, of, share, note, warn, action }: { label: string; value: number; of?: number; share: number; note: string; warn: boolean; action?: ReactNode }) {
  return <div className="grid content-start gap-1.5">
    <span className="block h-1 rounded-full bg-track"><i className={`block h-full rounded-full ${warn ? 'bg-flame' : 'bg-foreground'}`} style={{ width: `${Math.min(1, share) * 100}%` }} /></span>
    <span className="mt-1.5 text-xs text-muted-foreground">{label}</span>
    <span className="flex items-baseline gap-1.5"><b className="text-2xl leading-8 font-semibold tracking-[-0.02em] tabular-nums">{number(value)}</b>{of != null && of !== value && <span className="text-[13px] text-muted-foreground tabular-nums">of {number(of)}</span>}</span>
    <span className={`text-[13px] leading-5 ${warn ? 'text-flame-ink' : 'text-muted-foreground'}`}>{note}</span>
    {action}
  </div>
}

/** A part of the page that stays shut until asked for. Children mount only when opened. */
function More({ title, aside, children }: { title: string; aside?: string; children: ReactNode }) {
  const [open, setOpen] = useState(false)
  return <details className="group" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary className={`flex h-9 cursor-pointer list-none items-center gap-2 text-[13px] text-muted-foreground hover:text-foreground ${LIST_ROW}`}><ChevronRight className="size-3.5 transition-transform group-open:rotate-90" />{title}{aside && <span className="text-xs">· {aside}</span>}</summary>
    {open && <div className="pt-1 pb-4 pl-[22px]">{children}</div>}
  </details>
}

/** The stages a run goes through, in order, for the strip that follows one. */
const STAGES = ['discover', 'collect', 'extract', 'index', 'embed']

/**
 * This source's run as it happens, where its standing would be: the stage it is in of the
 * five, and how far through. In a run over several sources that is this source's part of
 * it until the stages the run does for all of them. A click opens the run's page, which
 * has the log.
 */
function RunStrip({ job, part }: { job: JobState; part?: JobPart }) {
  const open = useOpenJob()
  const at = part && !job.step ? part : job
  const stage = STAGES.indexOf((at.step ?? '').split(' · ').at(-1) ?? '')
  return <button type="button" onClick={() => open(job.id)} className="grid min-w-0 gap-2.5 rounded-lg border bg-card px-3.5 py-3 text-left hover:bg-hover">
    <span className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
      <span className="text-flame"><Pulse /></span>
      <b className="text-sm font-medium text-flame-ink">{jobTitle({ kind: job.kind, step: at.step })}</b>
      <span className="font-mono text-xs text-muted-foreground">{at.total != null ? `${number(at.done ?? 0)} / ${number(at.total)}` : at.message}</span>
      <span className="ml-auto flex gap-1 text-xs max-sm:hidden">
        {STAGES.map((name, i) => <span key={name} className={`rounded px-1.5 py-0.5 ${i === stage ? 'bg-flame-soft font-medium text-flame-ink' : i < stage ? 'text-foreground' : 'text-muted-foreground/70'}`}>{name}</span>)}
      </span>
      <span className="font-mono text-xs font-medium max-sm:ml-auto">{percent(at.done, at.total)}</span>
    </span>
    <Bar job={at} />
  </button>
}

/**
 * How many hosts this source links to, out of the ledger `collect` writes. A source collected
 * before the ledger existed has pages with no row; **Record** reads their blobs once, as a
 * job, and writes the rows down; the ledger is read again when it ends.
 */
function CrumbsFact({ id }: { id: string }) {
  const openJob = useOpenJob()
  const crumbs = useQuery(queries.sourceCrumbs(id))
  const rescan = useMutation({ mutationFn: () => api.rescanCrumbs(id), onSuccess: ({ id }) => openJob(id) })
  const job = useJobs().find(candidate => candidate.id === rescan.data?.id)
  const recording = rescan.isPending || Boolean(job && !job.outcome)
  if (crumbs.error) return <span className="text-destructive">{crumbs.error.message}</span>
  if (!crumbs.data) return <Skeleton mask="12 hosts, from 1,005 pages" />
  const unrecorded = crumbs.data.unrecorded
  return <span className="flex flex-wrap items-center gap-3">
    <span>{plural(crumbs.data.crumbs.length, 'host')}, from {plural(crumbs.data.documents, 'page')}{unrecorded > 0 && ` · ${plural(unrecorded, 'page')} not yet read`}</span>
    {unrecorded > 0 && <Button size="sm" variant="outline" disabled={recording} title={rescan.error?.message} onClick={() => rescan.mutate()}>{recording && <Spinner />}{recording ? 'Recording' : 'Record'}</Button>}
  </span>
}

// ── shared ──────────────────────────────────────────────────────────────────

function Facts({ rows }: { rows: Array<[string, ReactNode]> }) {
  return <dl className="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)] gap-x-4 gap-y-2 text-[13px] sm:grid-cols-[180px_minmax(0,1fr)] [&_dd]:wrap-anywhere [&_dt]:text-muted-foreground">
    {rows.map(([label, value]) => <Fact key={label} label={label} value={value} />)}
  </dl>
}

function Fact({ label, value }: { label: string; value: ReactNode }) {
  return <><dt>{label}</dt><dd>{value}</dd></>
}
