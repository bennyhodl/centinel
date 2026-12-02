import type { ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { RefreshCw, Wrench } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { queries } from './queries'
import { bytes, clock, number, plural, sourcesPhrase, when } from './format'
import type { SystemHealth } from './api'
import { ErrorBox, Hint, IconButton, PageHeader, SectionHead, When } from './ui'
import { Skeleton } from '@/components/ui/skeleton'

/** What the page is for, said behind the mark beside its title. */
const HINT = 'Whether this host can collect, read and search: its binaries, its model servers, its storage and what is collecting. Checked again every minute, without making a model call.'

export function SystemHealthPage() {
  const query = useQuery(queries.systemHealth())
  const health = query.data
  const doctor = health?.doctor

  return <>
    <PageHeader title="Health" detail={health ? <>Checked <When at={health.checked_at} /></> : undefined} hint={HINT}>
      <div className="flex gap-2">
        <Tooltip><TooltipTrigger asChild><Button asChild variant="outline" size="icon" aria-label="Vector maintenance"><Link to="/maintenance" search={{}}><Wrench /></Link></Button></TooltipTrigger><TooltipContent>Vector maintenance</TooltipContent></Tooltip>
        <IconButton label={query.isFetching ? 'Checking' : 'Check again'} variant="outline" disabled={query.isFetching} onClick={() => void query.refetch()}><RefreshCw className={query.isFetching ? 'animate-spin motion-reduce:animate-none' : ''} /></IconButton>
      </div>
    </PageHeader>
    {query.error && <ErrorBox error={query.error} />}
    {!health || !doctor ? !query.error && <p className="text-sm text-muted-foreground" role="status">Reading diagnostics…</p> : <div className="grid grid-cols-1 gap-9">
      {/* The whole host in six answers. Everything under them is the reason for one. */}
      <div className="grid grid-cols-2 gap-2 md:grid-cols-3" aria-live="polite">
        <Vital label="Host" ready={doctor.ready} value={doctor.ready ? 'Ready' : 'Needs attention'} />
        <Vital label="Binaries" ready={doctor.binaries_ready && !stale(doctor)} warn={doctor.binaries_ready} value={!doctor.binaries_ready ? 'Required ones missing' : stale(doctor) ? `${plural(stale(doctor), 'warning')}` : 'All found'} />
        <Vital label="Model servers" ready={doctor.services_ready} value={`${doctor.services.filter(service => service.ready).length} of ${doctor.services.length} ready`} />
        <Vital label="Storage" ready={!health.corpus.missing_blobs} value={`${plural(health.corpus.total, 'document')} · ${memoryBytes(health.corpus.bytes)}`} />
        <Vital label="Collection" value={health.running ? `Running since ${when(health.running.started_at).slice(11)}` : 'Idle'} busy={Boolean(health.running)} />
        <Vital label="Scheduler" ready={health.scheduler.status === 'running'} warn value={health.scheduler.status === 'running' ? 'Running' : 'Off'} />
      </div>

      <section>
        <SectionHead aside={<Readiness ready={doctor.binaries_ready} good="Required binaries found" bad="Required binaries missing" />}>Binaries</SectionHead>
        {doctor.binaries.map(binary => <Check key={binary.name} name={<span className="font-mono">{binary.name}</span>} tag={binary.need} ready={Boolean(binary.path)} quiet={!binary.path && binary.need !== 'required'}
          line={binary.path ? binary.purpose : binary.need === 'planned' ? `Not installed; not used yet. ${binary.purpose}` : `Missing. Install ${binary.name} and make it available on the server's PATH.`}
          aside={binary.version} asideTitle={binary.path}>
          {binary.stale && <Problem>{binary.stale}</Problem>}
          {binary.fix && <p className="mt-1 font-mono text-xs wrap-anywhere">{binary.fix}</p>}
        </Check>)}
      </section>

      <section>
        <SectionHead aside={<Readiness ready={doctor.services_ready} />}>Model servers</SectionHead>
        {doctor.services.map(service => <Check key={service.capability} name={<span className="capitalize">{service.capability}</span>} tag={service.need} ready={service.ready} quiet={!service.ready && service.need !== 'required'}
          line={service.purpose} aside={service.model} asideTitle={service.base_url}>
          {service.problem && <Problem>{service.problem}</Problem>}
        </Check>)}
        {!doctor.services.length && <p className="py-4 text-sm text-muted-foreground">Model server status is unavailable. Check the configuration below.</p>}
        {doctor.vectors && <Check name="Stored vectors" ready={doctor.vectors.ready} line={<span className="font-mono text-xs">{doctor.vectors.path}</span>}>{doctor.vectors.problem && <Problem>{doctor.vectors.problem}</Problem>}</Check>}
        {doctor.gates.map(gate => <Check key={gate.gate} name={<span className="first-letter:uppercase">{gate.gate}</span>} ready={gate.ready}
          line={`${gate.ready ? 'Available' : 'Blocked'}: ${gate.blocks}${gate.missing?.length ? `. Missing: ${gate.missing.join(', ')}` : ''}${gate.ready && gate.degraded?.length ? `. Runs without ${gate.degraded.join(', ')}` : ''}`} />)}
      </section>

      <section>
        <SectionHead>Storage</SectionHead>
        <dl className="text-[13px]">
          <Detail label="Sources">{number(health.corpus.sources.length)}</Detail>
          <Detail label="Documents">{number(health.corpus.total)}</Detail>
          <Detail label="Blobs on disk">{memoryBytes(health.corpus.bytes)} <Hint>Counts shared blobs once. Leaves out historical blobs, extracted text and indexes. Total store size and free disk space are not measured.</Hint></Detail>
          <Detail label="Missing blobs">{number(health.corpus.missing_blobs)}</Detail>
        </dl>
        {health.corpus.missing_blobs > 0 && <Problem>The logs reference missing blobs. Disk usage excludes their bytes; inspect the store before collecting again.</Problem>}
      </section>

      <section>
        <SectionHead>Collection</SectionHead>
        <dl className="text-[13px]">
          <Detail label="Lane">{health.running ? <><p>Held since {when(health.running.started_at)}</p><p className="mt-0.5 text-xs text-muted-foreground" title={health.running.sources?.join(', ')}>{health.running.sources?.length ? sourcesPhrase(health.running.sources) : 'All enabled sources'} · {health.running.schedule ?? health.running.trigger} · PID {health.running.pid}</p></> : 'Idle'}</Detail>
          <Detail label="Scheduler"><p className="capitalize">{health.scheduler.status}</p><p className="mt-0.5 text-xs text-muted-foreground">{health.scheduler.detail}</p></Detail>
        </dl>
      </section>

      <section>
        <SectionHead>Configuration</SectionHead>
        <dl className="text-[13px]">
          <Detail label="Store"><code className="font-mono text-xs wrap-anywhere">{doctor.store_root}</code></Detail>
          <Detail label="Config file"><code className="font-mono text-xs wrap-anywhere">{doctor.config ?? 'Defaults in use'}</code></Detail>
          {doctor.memory && <Detail label="Memory budget">{memoryBytes(doctor.memory.budget)} <span className="text-xs text-muted-foreground">from {MEMORY_ORIGIN[doctor.memory.origin]} · {memoryBytes(doctor.memory.room)} after Lance's caches</span></Detail>}
        </dl>
        {doctor.memory?.warnings?.map(warning => <Problem key={warning}>{warning}</Problem>)}
        {doctor.config_searched?.length ? <p className="mt-2 text-xs text-muted-foreground wrap-anywhere">No config found. Searched {doctor.config_searched.join(', ')}.</p> : null}
        {doctor.config_error && <Problem>{doctor.config_error}</Problem>}
      </section>
    </div>}
  </>
}

/** How many binaries are found but past their date. */
const stale = (doctor: SystemHealth['doctor']) => doctor.binaries.filter(binary => binary.stale).length

/** Where the budget came from, as `centinel doctor` says it. */
const MEMORY_ORIGIN: Record<NonNullable<SystemHealth['doctor']['memory']>['origin'], string> = {
  flag: '--memory',
  config: '[resources] memory',
  machine: 'three quarters of the machine',
  cgroup: "three quarters of the cgroup's limit",
  assumed: "an assumption; this machine's memory could not be read",
}

/** A memory figure as `centinel doctor` prints it: the shared `bytes` stops at MB, and a budget is gigabytes. */
const memoryBytes = (n: number) => n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(1)} GiB` : bytes(n)

/** One answer about the host: what it is about, the answer, and a dot for whether that is good. */
/** Health before the diagnostics arrive: the six answers and the lines under them, masked. */
export function HealthSkeleton() {
  return <div aria-busy>
    <PageHeader title="Health" detail=" " hint={HINT}>
      <div className="flex gap-2"><Button variant="outline" size="icon" disabled><Wrench /></Button><Button variant="outline" size="icon" disabled><RefreshCw /></Button></div>
    </PageHeader>
    <div className="grid grid-cols-1 gap-9">
      <div className="grid grid-cols-2 gap-2 md:grid-cols-3">
        {['Host', 'Binaries', 'Model servers', 'Storage', 'Collection', 'Scheduler'].map(label => <div key={label} className="grid gap-1 rounded-xl bg-muted/60 px-4 py-3.5">
          <span className="text-xs text-muted-foreground">{label}</span>
          <span className="text-sm font-medium"><Skeleton mask="Needs attention" /></span>
        </div>)}
      </div>
      {['Binaries', 'Model servers'].map(title => <section key={title}>
        <SectionHead>{title}</SectionHead>
        {Array.from({ length: 4 }, (_, i) => <div key={i} className="grid grid-cols-[minmax(0,1fr)] items-start gap-x-4 py-2 text-[13px] sm:grid-cols-[168px_minmax(0,1fr)_minmax(0,220px)]">
          <span className="flex h-5 items-center"><Skeleton mask="pdftotext" /></span>
          <span className="max-sm:hidden"><Skeleton mask="decodes audio to 16 kHz WAV for the transcription server" /></span>
          <span className="text-xs max-sm:hidden sm:text-right"><Skeleton mask="version 26.01.0" /></span>
        </div>)}
      </section>)}
    </div>
  </div>
}

function Vital({ label, value, ready, warn, busy }: { label: string; value: string; ready?: boolean; /** Not ready is a caution, not a fault. */ warn?: boolean; busy?: boolean }) {
  const dot = busy ? 'bg-flame' : ready === undefined ? 'bg-stone' : ready ? 'bg-moss' : warn ? 'bg-flame' : 'bg-destructive'
  return <div className="grid gap-1 rounded-xl bg-muted/60 px-4 py-3.5">
    <span className="text-xs text-muted-foreground">{label}</span>
    <span className="flex items-center gap-2 text-sm font-medium"><span className={`size-1.5 shrink-0 rounded-full ${dot}`} /><span className="truncate">{value}</span></span>
  </div>
}

/** One thing the host needs, in a line: a dot for whether it is there, its name, what it is for, and its version or model at the end. What is wrong with it goes under. */
function Check({ name, tag, ready, quiet, line, aside, asideTitle, children }: { name: ReactNode; tag?: string; ready: boolean; /** Missing, and allowed to be. */ quiet?: boolean; line: ReactNode; aside?: string; asideTitle?: string; children?: ReactNode }) {
  return <div className="grid grid-cols-[minmax(0,1fr)] items-start gap-x-4 gap-y-0.5 py-2 text-[13px] sm:grid-cols-[168px_minmax(0,1fr)_minmax(0,220px)]">
    <span className="flex h-5 min-w-0 items-center gap-2"><span className={`size-1.5 shrink-0 rounded-full ${ready ? 'bg-moss' : quiet ? 'bg-stone' : 'bg-destructive'}`} /><span className="truncate font-medium">{name}</span>{tag && tag !== 'required' && <span className="text-xs text-muted-foreground">{tag}</span>}</span>
    <span className="min-w-0 text-muted-foreground max-sm:pl-3.5">{line}{children}</span>
    {aside && <span className="truncate font-mono text-xs text-muted-foreground max-sm:pl-3.5 sm:text-right" title={asideTitle ? `${aside}\n${asideTitle}` : aside}>{aside}</span>}
  </div>
}

function Readiness({ ready, good = 'Ready', bad = 'Unavailable' }: { ready: boolean; good?: string; bad?: string }) {
  return <span className={`text-xs font-medium ${ready ? 'text-muted-foreground' : 'text-destructive'}`}>{ready ? good : bad}</span>
}

function Detail({ label, children }: { label: string; children: ReactNode }) {
  return <div className="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)] gap-x-4 py-2.5 sm:grid-cols-[168px_minmax(0,1fr)]"><dt className="text-muted-foreground">{label}</dt><dd className="min-w-0">{children}</dd></div>
}

function Problem({ children }: { children: ReactNode }) {
  return <p className="mt-2 whitespace-pre-wrap break-words text-xs text-destructive">{children}</p>
}
