import { useEffect } from 'react'
import { useQuery, useQueryClient, type QueryKey } from '@tanstack/react-query'
import { Link, useNavigate } from '@tanstack/react-router'
import { jobEventsUrl, type JobEvent, type JobState } from './api'
import { activeJobs, foldJob, jobProgress, jobTitle } from './job-state'
import { percent } from './format'
import { Pulse } from './ui'
import { queries } from './queries'
import { SidebarMenu, SidebarMenuBadge, SidebarMenuButton, SidebarMenuItem } from '@/components/ui/sidebar'

/**
 * Keeps the `jobs` cache current from the server's job stream. Mounted once, in the shell:
 * the stream opens on a snapshot and then sends each change, so every page reading the
 * jobs re-renders as they move, with nothing polling. `EventSource` reconnects on its
 * own, and each reconnect opens on a fresh snapshot.
 */
export function useJobEvents(enabled = true) {
  const client = useQueryClient()
  useEffect(() => {
    if (!enabled) return
    const stream = new EventSource(jobEventsUrl)
    const key = queries.jobs().queryKey
    let pending: JobEvent[] = []
    let frame: number | null = null
    let timer: ReturnType<typeof setTimeout> | null = null
    let corpusTimer: ReturnType<typeof setInterval> | null = null

    const syncCorpusRefresh = (jobs: JobState[]) => {
      const hasClassify = activeJobs(jobs).some(job => job.kind === 'classify')
      if (hasClassify && !corpusTimer) {
        corpusTimer = setInterval(() => {
          if (activeJobs(client.getQueryData(key) ?? []).some(job => job.kind === 'classify')) {
            client.invalidateQueries({ queryKey: ['corpus'] })
          }
        }, CORPUS_REFRESH_MS)
      } else if (!hasClassify && corpusTimer) {
        clearInterval(corpusTimer)
        corpusTimer = null
      }
    }

    const flush = () => {
      if (frame !== null) { cancelAnimationFrame(frame); frame = null }
      if (timer !== null) { clearTimeout(timer); timer = null }
      if (!pending.length) return
      const batch = pending
      pending = []
      let next: JobState[] = []
      client.setQueryData(key, jobs => {
        let acc = jobs ?? []
        for (const event of batch) acc = foldJob(acc, event)
        next = acc
        return acc
      })
      syncCorpusRefresh(next)
      for (const event of batch) {
        if (event.type !== 'finished') continue
        const kind = next.find(job => job.id === event.job)?.kind
        client.invalidateQueries({ queryKey: ['counts'] })
        for (const queryKey of (kind && ended[kind]?.(event.job)) || []) client.invalidateQueries({ queryKey })
      }
    }

    const scheduleFlush = () => {
      if (frame !== null || timer !== null) return
      if (typeof document !== 'undefined' && document.visibilityState === 'visible' && typeof requestAnimationFrame === 'function') {
        frame = requestAnimationFrame(() => { frame = null; flush() })
      } else {
        timer = setTimeout(() => { timer = null; flush() }, 100)
      }
    }

    stream.addEventListener('snapshot', message => {
      pending = []
      if (frame !== null) { cancelAnimationFrame(frame); frame = null }
      if (timer !== null) { clearTimeout(timer); timer = null }
      const jobs = (JSON.parse(message.data) as { jobs: JobState[] }).jobs
      client.setQueryData(key, jobs)
      syncCorpusRefresh(jobs)
    })
    stream.addEventListener('job', message => {
      const event = JSON.parse(message.data) as JobEvent
      pending.push(event)
      if (event.type === 'started' || event.type === 'finished') flush()
      else scheduleFlush()
    })
    return () => {
      stream.close()
      if (frame !== null) cancelAnimationFrame(frame)
      if (timer !== null) clearTimeout(timer)
      if (corpusTimer !== null) clearInterval(corpusTimer)
    }
  }, [client, enabled])
}

/**
 * What a job changes by ending, by kind: the queries to read again. A classifier run has
 * changed the corpus; a collection run, finished or stopped, every source's state and the
 * links its pages carry; a crumbs rescan, the links.
 */
const ended: Record<string, (job: string) => QueryKey[]> = {
  classify: job => [['runs'], ['run', job], ['corpus']],
  run: () => [['collection-history'], ['schedules'], ['system-health'], ['sources'], ['source'], ['source-crumbs'], ['graph'], ['graph-host']],
  'vectors-verify': job => [['vector-report', job]],
  'vectors-repair': job => [['vector-report', job], ['system-health'], ['corpus']],
  'vectors-embed': () => [['system-health'], ['corpus']],
  ingest: () => [['sources'], ['source'], ['system-health']],
  crumbs: () => [['source-crumbs'], ['graph'], ['graph-host']],
  extract: () => [['source'], ['sources'], ['corpus'], ['read']],
  transcribe: () => [['source'], ['sources'], ['corpus'], ['read']],
  index: () => [['source'], ['sources'], ['corpus'], ['classify-plan']],
  embed: () => [['source'], ['sources'], ['corpus']],
}

/** How often the corpus is re-read while a classifier scores. */
const CORPUS_REFRESH_MS = 5_000

/** Every job the server knows of: running first, in the order they started, then finished. */
export function useJobs() {
  return useQuery(queries.jobs()).data ?? []
}

/** Opens one job, from any page: a page that starts a job goes to it this way. */
export function useOpenJob() {
  const navigate = useNavigate()
  return (id: string) => void navigate({ to: '/jobs/$id', params: { id } })
}

/**
 * What is running right now, from any page: one line a job, a ring for how far along and
 * the share beside it. A click opens the job. The collapsed rail keeps the ring.
 */
export function WorkingNow() {
  const running = activeJobs(useJobs())
  if (!running.length) return null
  return <SidebarMenu className="gap-px">
    {running.map(job => {
      const share = shareOf(job)
      return <SidebarMenuItem key={job.id}>
        <SidebarMenuButton asChild tooltip={[jobTitle(job), share].filter(Boolean).join(' · ')} className="h-8 gap-2.5 pr-11 text-[13px] font-medium text-flame-ink hover:text-flame-ink">
          <Link to="/jobs/$id" params={{ id: job.id }}><Ring job={job} /><span className="truncate">{jobTitle(job)}</span></Link>
        </SidebarMenuButton>
        <SidebarMenuBadge className="top-1.5 text-[11px] font-medium tabular-nums text-flame-ink/80">{share}</SidebarMenuBadge>
      </SidebarMenuItem>
    })}
  </SidebarMenu>
}

/** How far along a job is, as a percentage. Nothing until it has something to count. */
const shareOf = (job: JobState) => { const at = jobProgress(job); return percent(at?.done, at?.total) }

/**
 * A job under way, as one band wherever it is met: what it is doing, how much of it is
 * done, the thing in hand, and a bar under them. The whole band is a link to the job. `at`
 * is the count it shows, which is one source's own on that source's page.
 */
export function RunBand({ job, title, detail, at = jobProgress(job), current }: { job: JobState; title: string; detail?: string; at?: { done: number; total: number }; /** What it has in hand right now: a file's name, a count in words. */ current?: string }) {
  return <Link to="/jobs/$id" params={{ id: job.id }} className="grid w-full min-w-0 gap-3 rounded-xl bg-flame-soft/55 px-4 pt-3.5 pb-4 text-left outline-none transition-colors duration-(--motion-micro) hover:bg-flame-soft/80 focus-visible:ring-2 focus-visible:ring-ring/50 dark:bg-flame-soft/70 dark:hover:bg-flame-soft">
    <span className="flex min-w-0 items-baseline gap-x-3">
      <span className="flex shrink-0 items-center gap-2.5 text-sm font-medium text-flame-ink"><Pulse />{title}</span>
      {detail && <span className="min-w-0 shrink-0 text-[13px] text-flame-ink/75 max-sm:hidden">{detail}</span>}
      <span className="min-w-0 flex-1 truncate text-right font-mono text-[11px] text-flame-ink/60">{current}</span>
      <span className="shrink-0 text-sm font-medium tabular-nums text-flame-ink">{percent(at?.done, at?.total)}</span>
    </span>
    <span className="block h-1 overflow-hidden rounded-full bg-flame/15"><i className="block h-full rounded-full bg-flame transition-[width] duration-(--motion-progress) ease-out" style={{ width: `${at ? Math.min(1, at.done / at.total) * 100 : 0}%` }} /></span>
    {detail && <span className="-mt-1 text-xs text-flame-ink/75 sm:hidden">{detail}</span>}
  </Link>
}

/** A job's progress as a ring around the live dot. */
function Ring({ job }: { job: JobState }) {
  const at = jobProgress(job)
  const done = at ? at.done / at.total : 0
  return <span className="relative grid size-4 shrink-0 place-items-center">
    <svg viewBox="0 0 16 16" className="absolute inset-0 -rotate-90">
      <circle cx="8" cy="8" r="7" fill="none" strokeWidth="2" className="stroke-flame-line" />
      <circle cx="8" cy="8" r="7" fill="none" strokeWidth="2" pathLength={1} strokeDasharray={`${done} 1`} className="stroke-flame transition-[stroke-dasharray] duration-(--motion-progress) ease-out" />
    </svg>
    <span className="size-1.5 animate-pulse rounded-full bg-flame motion-reduce:animate-none" />
  </span>
}

/** How far through its work list a job, or one part of it, is. */
export function Bar({ job, thin }: { job: Pick<JobState, 'done' | 'total' | 'outcome'>; thin?: boolean }) {
  const width = job.total ? (job.done ?? 0) / job.total * 100 : 0
  return <span className={`block rounded-full bg-track ${thin ? 'h-1' : 'h-1.5'}`}>
    <i className="block h-full rounded-full bg-foreground transition-[width] duration-(--motion-progress) ease-out" style={{ width: `${job.outcome ? 100 : width}%` }} />
  </span>
}
