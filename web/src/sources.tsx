import { useMemo, useState, type ReactNode } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate } from '@tanstack/react-router'
import { ChevronRight, CircleCheck, CircleDashed, CirclePlay, Download, Ellipsis, ListChecks, Microscope, Pause, Play, Plus, ScrollText, Search, Settings, Trash2, Undo2, X } from 'lucide-react'
import { api, type JobPart, type JobState, type LaneHolder, type ListedSource, type NewSource, type SourceDetail, type SourceStage } from './api'
import { AttemptRow } from './attempts'
import { AddSource } from './add-source'
import { SourceSettings } from './source-settings'
import { InvestigateDialog, useInvestigate } from './investigate'
import { queries } from './queries'
import { Bar, RunBand, useJobs, useOpenJob } from './jobs'
import { StopJobButton as StopButton } from './job'
import { activeJobs, inParts, jobProgress, jobTitle, partOver, partStage, partStarted, stageOf, stageWord } from './job-state'
import { moment, number, plural, sourcesPhrase, tail } from './format'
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
    // While a run walks its sources one by one, each row it covers knows its own part of it.
    const parts = new Map(job && inParts(job) ? job.parts!.map(part => [part.name, part]) : [])
    const rows = all.filter(source => !source.removed).map(source => {
      const here = standing(source, job)
      const part = here.mark === 'working' ? parts.get(source.id) : undefined
      const lane: Lane = !part || partStarted(part) ? here.mark : partOver(part) ? 'collected' : 'queued'
      return { source, standing: here, part, lane }
    })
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
    const rows = shown.filter(row => row.lane === group.lane)
    if (group.note) return { ...group, rows, common: group.note }
    // Sources a run has in hand each say their own stage and count.
    if (rows.some(row => row.part)) return { ...group, rows, common: '' }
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
      {job ? <ListRun job={job} /> : lane && <LaneBanner holder={lane} />}
      {[error, run.error, each.error].map((error, i) => error && <ErrorBox key={i} error={error} />)}
      <div className="grid grid-cols-1 gap-6">
        {groups.map(group => <section key={group.lane} className="grid grid-cols-1">
          <div className="group/head flex h-8 items-center gap-2.5 text-[13px]">
            <StandingMark mark={group.lane} />
            <h2 className="font-medium">{group.label}</h2>
            <span className="text-muted-foreground tabular-nums">{number(group.rows.length)}</span>
            {group.common && <span className="min-w-0 truncate text-muted-foreground max-sm:hidden">· {group.common}</span>}
            <button type="button" onClick={() => setSelected(new Set([...selected, ...group.rows.map(({ source }) => source.id)]))} className="text-xs text-muted-foreground opacity-0 hover:text-foreground focus-visible:opacity-100 group-hover/head:opacity-100 max-md:opacity-100">Select all</button>
            {/* What waits on the operator is one press from being run, without ticking each. */}
            {(group.lane === 'waiting' || group.lane === 'blocked') && <span className="ml-auto"><IconButton size="icon-sm" variant="ghost" label={held ?? (group.rows.length === 1 ? `Run ${group.rows[0].source.id}` : `Run these ${number(group.rows.length)} together`)} disabled={busy} onClick={() => run.mutate({ sources: group.rows.map(({ source }) => source.id) })}><Play /></IconButton></span>}
          </div>
          {group.rows.map(({ source, standing, part }) => <SourceRow key={source.id} source={source} standing={standing} part={part} says={!group.note && standing.words !== group.common && standing.words !== group.label} selected={selected.has(source.id)} onSelect={on => pick(source.id, on)} />)}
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

/**
 * Where a row sits in the list: its standing, and for a source a run has yet to reach or
 * has already collected, that. A run over eighty sources is three short lists, not eighty
 * rows that each say they are working.
 */
type Lane = Mark | 'queued' | 'collected'

/** The list is grouped by where each source stands: what is moving first, then what wants something. `note` is said once for the whole group. */
const GROUPS: Array<{ lane: Lane; label: string; note?: string }> = [
  { lane: 'working', label: 'Working' },
  { lane: 'queued', label: 'Queued', note: 'Next in this run' },
  { lane: 'collected', label: 'Collected', note: 'Read, indexed and embedded once the rest are in' },
  { lane: 'blocked', label: 'Stuck' },
  { lane: 'waiting', label: 'Needs you' },
  { lane: 'done', label: 'Up to date' },
  { lane: 'paused', label: 'Paused' },
]

export function SourcesSkeleton() {
  return <>
    <PageHeader title="Sources" detail=" ">
      <div className="flex w-full items-center gap-2 sm:w-auto"><Skeleton className="h-9 min-w-0 flex-1 rounded-md sm:w-60 sm:flex-none" /><Button variant="outline" size="icon" disabled><Microscope /></Button><Button variant="outline" size="icon" disabled><Plus /></Button><Button variant="outline" size="icon" disabled><Download /></Button><Button size="icon" disabled><Play /></Button></div>
    </PageHeader>
    <div aria-busy className="grid grid-cols-1">
      <div className="flex h-8 items-center gap-2.5 text-[13px]"><Skeleton className="size-4 rounded-full" /><Skeleton mask="Needs you 70" /></div>
      {Array.from({ length: 14 }, (_, i) => <div key={i} className="flex h-11 items-center gap-3">
        <Skeleton className="size-[18px] rounded-[5px]" />
        <span className="text-sm font-medium"><Skeleton mask={['clearwater-meetings', 'belleair', 'hillsborough-transportation', 'gulfport'][i % 4]} /></span>
        <span className="text-[13px] max-md:hidden"><Skeleton mask={['www.myclearwater.com', 'hcfl.gov', 'planhillsborough.org'][i % 3]} /></span>
        <span className="flex-1" />
        <span className="w-20 text-right text-[13px]"><Skeleton mask="19,330" /></span>
        <span className="w-36 text-right text-xs max-sm:hidden"><Skeleton mask="8:43 AM" /></span>
      </div>)}
    </div>
  </>
}

/**
 * One source in a line: its name and address, what sets its standing apart from its
 * group's, how many documents it holds and when it was last collected. The row is a link to the
 * source's page; its tick sits above the link, so ticking it does not navigate.
 */
function SourceRow({ source, standing, part, says, selected, onSelect }: { source: ListedSource; standing: Standing; /** Its part of the run walking it, when that run walks several. */ part?: JobPart; /** Whether its standing says more than its group's head already does. */ says: boolean; selected: boolean; onSelect: (on: boolean) => void }) {
  // A source the run has in hand shows how far through it is where its totals would be.
  const live = part && partStarted(part) ? part : undefined
  return <div className={`group relative flex h-11 items-center gap-3 ${LIST_ROW} ${selected ? 'bg-muted' : ''}`}>
    <span className="relative grid size-[18px] shrink-0 place-items-center">
      <SourceIcon source={source.id} size={18} className={`transition-opacity group-hover:opacity-0 max-md:group-hover:opacity-100 ${selected ? 'opacity-0' : ''}`} />
      <input type="checkbox" checked={selected} aria-label={`Select ${source.id}`} onChange={event => onSelect(event.target.checked)} className={`absolute z-10 size-3.5 accent-foreground opacity-0 group-hover:opacity-100 focus-visible:opacity-100 max-md:hidden ${selected ? 'opacity-100' : ''}`} />
    </span>
    <Link to="/sources/$id" params={{ id: source.id }} className={`max-w-[60%] shrink-0 truncate text-sm font-medium after:absolute after:inset-0 ${source.enabled ? '' : 'text-muted-foreground'}`}>{source.id}</Link>
    <span className="min-w-0 truncate text-[13px] text-muted-foreground max-md:hidden">{hostOf(source.target)}</span>
    <span className="flex-1" />
    {live
      ? <>
        <span className="shrink-0 text-xs text-flame-ink">{partStage(live)}</span>
        <span className="w-28 shrink-0 max-sm:hidden"><Bar job={live} thin /></span>
        <span className="w-28 shrink-0 text-right text-xs tabular-nums text-muted-foreground max-sm:w-auto">{live.total ? `${number(live.done ?? 0)} / ${number(live.total)}` : ''}</span>
      </>
      : <>
        {says && <span className={`min-w-0 shrink truncate text-xs max-lg:hidden ${standing.mark === 'working' ? 'text-flame-ink' : standing.mark === 'blocked' ? 'text-destructive' : 'text-muted-foreground'}`} title={standing.words}>{standing.words}{standing.count ? ` · ${standing.count}` : ''}</span>}
        <span className="w-20 shrink-0 text-right text-[13px] tabular-nums">{source.stages.collected ? number(source.stages.collected) : <span className="text-muted-foreground">—</span>}</span>
        <span className="w-36 shrink-0 text-right text-xs text-muted-foreground max-sm:hidden">{source.last_run ? <When at={source.last_run.started_at} /> : 'never'}</span>
      </>}
  </div>
}

/** The mark a source's standing wears: a turning ring while it works, a check when it is done, a dot when it waits, is stuck or is paused. */
function StandingMark({ mark }: { mark: Lane }) {
  return {
    working: <span className="grid size-4 shrink-0 place-items-center text-flame"><Spinner /></span>,
    queued: <CircleDashed className="size-4 shrink-0 text-muted-foreground" aria-hidden />,
    collected: <CircleCheck className="size-4 shrink-0 text-muted-foreground" aria-hidden />,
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

/**
 * The run under way, above the list: what it is doing and how far along, as one band. A
 * run walking several sources is counted in sources; the stages it does for all of them
 * at once count their own work. Which source is at which point is the list's to say.
 */
function ListRun({ job }: { job: JobState }) {
  const parts = job.parts ?? []
  const detail = inParts(job)
    ? `${number(parts.filter(partOver).length)} of ${number(parts.length)} done`
    : job.total ? `${number(job.done ?? 0)} of ${number(job.total)}` : undefined
  return <RunBand job={job} title={jobTitle(job)} detail={detail} current={inParts(job) ? undefined : job.current ? tail(job.current) : job.message} />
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
            ? <SourceRun job={job} part={job.parts?.find(part => part.name === id)} />
            : <span className="text-sm"><StandingLine standing={here.mark === 'paused' ? { mark: 'paused', words: 'Paused: a run over every source skips it. Run starts it anyway.' } : here} /></span>}
        {lane && here.mark !== 'working' && <LaneBanner holder={lane} />}
        {[run.error, stage.error, enable.error, remove.error, investigate.error].map((error, i) => error && <ErrorBox key={i} error={error} />)}
      </div>

      <Pipeline source={source} busy={busy} held={held} live={here.mark === 'working' && job ? liveStage(job, job.parts?.find(part => part.name === id)) : undefined} pending={stage.isPending ? stage.variables.stage : undefined} onStart={which => stage.mutate({ stage: which })} />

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
      <div className="grid grid-cols-2 gap-x-8 gap-y-7 lg:grid-cols-4">{STAGE_NAMES.map(label => <div key={label} className="grid content-start gap-1.5"><Skeleton className="h-1 rounded-full" /><span className="mt-1.5 text-xs text-muted-foreground">{label}</span><b className="text-2xl leading-8"><Skeleton mask="20,123" /></b><span className="text-[13px] leading-5"><Skeleton mask="searchable by keyword" /></span></div>)}</div>
      <section className="grid"><SectionHead>Recent collections</SectionHead>{Array.from({ length: 5 }, (_, i) => <div key={i} className="grid grid-cols-[16px_minmax(0,1fr)_auto] items-center gap-x-3 py-2.5 text-[13px] sm:grid-cols-[16px_150px_minmax(0,1fr)_auto]">
        <Skeleton className="size-4 rounded-full" />
        <span><Skeleton mask="Nov 22, 1:00 AM" /></span>
        <span className="max-sm:hidden"><Skeleton mask={i % 2 ? 'Nothing new' : 'Added 3,536 documents · 166 gone · 36 errors'} /></span>
        <span className="text-xs"><Skeleton mask="Manual" /></span>
      </div>)}</section>
    </div>
  </>
}

const STAGE_NAMES = ['Collected', 'Read', 'Indexed', 'Embedded'] as const
type StageName = typeof STAGE_NAMES[number]

/**
 * Where a source stands, as the four stages a document goes through, left to right. Each
 * is a number, a bar for how much of the stage before it got this far, and one line for
 * what is missing. The stage with work left carries the button that does it, and only
 * that one: a stage ahead of it has nothing to do until it runs.
 */
function Pipeline({ source, busy, held, live, pending, onStart }: { source: ListedSource; busy: boolean; held?: string; /** The stage a run is working on right now. */ live?: StageName; pending?: SourceStage; onStart: (stage: SourceStage) => void }) {
  const { stages } = source
  const left = behind(stages)
  const { live: fetched = 0, gone = 0, blocked = 0, error = 0 } = source.liveness
  const notLive = gone + blocked + error
  const uncollected = Math.max(0, source.resources - fetched - notLive)
  const next: SourceStage | undefined = left.read ? 'extract' : left.indexed ? 'index' : left.embedded || (stages.embedded === undefined && stages.indexed) ? 'embed' : undefined
  const start = (stage: SourceStage, label: string) => next === stage && !source.removed && <Tooltip>
    <TooltipTrigger asChild><span className="mt-1 inline-flex w-fit"><Button size="sm" variant="outline" disabled={busy} onClick={() => onStart(stage)}>{pending === stage ? <Spinner /> : <Play />}{label}</Button></span></TooltipTrigger>
    {held && <TooltipContent>{held}</TooltipContent>}
  </Tooltip>
  const waiting = (n: number) => n ? `${number(n)} waiting` : ''
  return <div className="grid grid-cols-2 gap-x-8 gap-y-7 lg:grid-cols-4">
    <Stage live={live === 'Collected'} label="Collected" value={fetched} of={source.resources} share={source.resources ? (fetched + notLive) / source.resources : 0}
      note={[gone && `${number(gone)} gone`, blocked && `${number(blocked)} blocked`, error && `${number(error)} failing`, uncollected && `${number(uncollected)} to collect`].filter(Boolean).join(' · ') || (source.resources ? 'every address is live' : 'nothing yet')}
      warn={Boolean(uncollected || blocked || error)} />
    <Stage live={live === 'Read'} label="Read" value={stages.read} share={stages.collected ? (stages.read + stages.unreadable) / stages.collected : 0}
      note={[waiting(left.read), stages.unreadable && `${number(stages.unreadable)} could not be read`].filter(Boolean).join(' · ') || (stages.read ? 'all of it' : '')}
      warn={Boolean(left.read)} action={start('extract', 'Read the rest')} />
    <Stage live={live === 'Indexed'} label="Indexed" value={stages.indexed} share={stages.read ? stages.indexed / stages.read : 0}
      note={waiting(left.indexed) || (stages.indexed ? 'searchable by keyword' : '')} warn={Boolean(left.indexed)} action={start('index', 'Index the rest')} />
    <Stage live={live === 'Embedded'} label="Embedded" value={stages.embedded ?? 0} share={stages.indexed ? (stages.embedded ?? 0) / stages.indexed : 0}
      note={stages.embedded === undefined ? 'nothing in this archive is embedded yet' : waiting(left.embedded) || (stages.embedded ? 'searchable by meaning' : '')}
      warn={Boolean(left.embedded)} action={start('embed', stages.embedded ? 'Embed the rest' : 'Embed')} />
  </div>
}

/** One stage: how far it got as a bar, the number that got there, and what is missing in a line. */
function Stage({ label, value, of, share, note, warn, live, action }: { label: StageName; value: number; of?: number; share: number; note: string; warn: boolean; /** A run is on this stage now. */ live?: boolean; action?: ReactNode }) {
  return <div className="grid content-start gap-1.5">
    <span className="block h-1 rounded-full bg-track"><i className={`block h-full rounded-full ${warn || live ? 'bg-flame' : 'bg-foreground'}`} style={{ width: `${Math.min(1, share) * 100}%` }} /></span>
    <span className={`mt-1.5 flex items-center gap-1.5 text-xs ${live ? 'font-medium text-flame-ink' : 'text-muted-foreground'}`}>{live && <Pulse />}{label}</span>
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

/** What the run has of this source right now: its own part while the run walks sources one by one, else the run itself. */
const runAt = (job: JobState, part?: JobPart) => part && !job.step ? part : job

/** Which of the page's four stages a run is in for this source, if it is in one. Discovery is the start of collecting. */
function liveStage(job: JobState, part?: JobPart): StageName | undefined {
  const at = runAt(job, part)
  if (!at.step || (part && at === part && partOver(part))) return undefined
  return ({ discover: 'Collected', collect: 'Collected', extract: 'Read', transcribe: 'Read', index: 'Indexed', embed: 'Embedded' } as Record<string, StageName>)[stageOf(at.step)]
}

/**
 * This source's run as it happens, where its standing would be: the same band the list
 * wears, counting this source's own part of the run. Once its part is over and the run is
 * still walking others, the band says so and shows how far the run is.
 */
function SourceRun({ job, part }: { job: JobState; part?: JobPart }) {
  const at = runAt(job, part)
  if (part && at === part && partOver(part)) return <RunBand job={job} title="Collected" detail="Waiting on the rest of the run" />
  return <RunBand job={job} title={at.step ? stageWord(at.step) : 'Working'} detail={at.total ? `${number(at.done ?? 0)} of ${number(at.total)}` : undefined}
    at={at === job ? jobProgress(job) : at.total ? { done: at.done ?? 0, total: at.total } : undefined} current={at.current ? tail(at.current) : at.message} />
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
