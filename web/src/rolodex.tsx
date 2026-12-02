import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { getRouteApi, Link } from '@tanstack/react-router'
import { AtSign, ChevronLeft, ExternalLink, FileText, Mail, PenLine, Search } from 'lucide-react'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import type { RolodexListed, RolodexShow } from './api'
import { useIsMobile } from './hooks/use-mobile'
import type { DrawnNode } from './graph-data'
import { SourceIcon } from './host-icon'
import { howNamed, personGraph, strongest, weightOf } from './rolodex-logic'
import { queries } from './queries'
import { SourcePicker } from './picker'
import { number, plural } from './format'
import { ErrorBox, LIST_ROW, PageHeader, SectionHead } from './ui'
import { Input } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/skeleton'

const listRoute = getRouteApi('/_workspace/rolodex/')

const listDetail = 'The people this archive names by linking to them. Open a name to see every source it comes up in.'

/** How many sources a person's page lists before the rest are asked for: the ones that name them most. */
const LEADING = 10

/** The quiet label the column heads share with the section rules. */
const caps = 'text-xs font-medium text-muted-foreground'

// ── the list ─────────────────────────────────────────────────────────────────

export function RolodexPage() {
  const search = listRoute.useSearch()
  const navigate = listRoute.useNavigate()
  const list = useQuery(queries.rolodex(search))
  // Typed into a box and written to the address a moment later, so each keystroke is not a
  // request. The draft lives only while someone types; otherwise the box shows the address,
  // so the back button or a link to another search is never written over by a stale draft.
  const [draft, setDraft] = useState<string | null>(null)
  const typed = draft ?? search.name
  useEffect(() => {
    if (draft === null) return
    const timer = setTimeout(() => void navigate({ search: previous => ({ ...previous, name: draft }), replace: true }).then(() => setDraft(null)), 250)
    return () => clearTimeout(timer)
  }, [draft, navigate])

  const data = list.data
  return <>
    <PageHeader title="Rolodex" hint={listDetail} detail={data ? plural(data.matched, 'name') : undefined}>
      <Controls>
        <div className="relative min-w-0 flex-1 sm:w-64 sm:flex-none">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input value={typed} onChange={event => setDraft(event.target.value)} placeholder="Search a name" aria-label="Search a name" className="pl-8" />
        </div>
        <SourcePicker value={search.source} all="All sources" onChange={source => void navigate({ search: previous => ({ ...previous, source }), replace: true })} className="max-w-44 shrink-0" />
      </Controls>
    </PageHeader>
    <div className="grid grid-cols-1 gap-7">
      <section className="grid grid-cols-1">
        <ListHead />
        {list.error && <ErrorBox error={list.error} />}
        {data?.people.map(person => <PersonRow key={person.key} person={person} />)}
        {data && !data.people.length && <Nobody>
          {search.name
            ? <><span className="text-base font-semibold text-foreground">No link names “{search.name}”</span><span>It may still be written in a document. <Link to="/rolodex/$name" params={{ name: search.name }} className="text-foreground underline underline-offset-4">Look for it in document text</Link>.</span></>
            : data.pages
              ? <><span className="text-base font-semibold text-foreground">No link in these pages names anybody</span><span>Names come from links that point at a person: an address, an account, a page about them.</span></>
              : <><span className="text-base font-semibold text-foreground">Nothing collected yet</span><span>Once a source has been collected, the people its pages link to appear here.</span></>}
        </Nobody>}
        {data && (data.matched > data.people.length || data.unnamed > 0 || data.unread > 0) && <Notes>
          {data.matched > data.people.length && <Note>… and {plural(data.matched - data.people.length, 'more name')} — narrow the search to reach them.</Note>}
          {data.unnamed > 0 && <Note>{plural(data.unnamed, 'address or handle', 'addresses and handles')} linked with no name beside them.</Note>}
          <Unread count={data.unread} />
        </Notes>}
      </section>
    </div>
  </>
}

/** The search box and the source filter, beside the page's title. */
function Controls({ children }: { children: ReactNode }) {
  return <div className="flex w-full items-center gap-2 sm:w-auto">{children}</div>
}

/** The column heads over the list. */
function ListHead() {
  return <div className={`flex h-9 items-center gap-6 ${caps}`}>
    <span className="flex-1">Name</span>
    <span className="w-44 max-sm:hidden">Named by</span>
    <span className="w-16 text-right">Pages</span>
  </div>
}

/**
 * One name in a line: who, the address or account a link gives for them, which sources
 * name them and across how many pages. The sources are a stack of their marks and a
 * count; which ones, and how much each, is behind a hover and on the person's own page.
 */
function PersonRow({ person }: { person: RolodexListed }) {
  const ids = [...person.emails, ...person.profiles]
  return <div className={`group relative flex h-12 items-center gap-6 ${LIST_ROW}`}>
    <span className="flex min-w-0 flex-1 items-baseline gap-3">
      <Link to="/rolodex/$name" params={{ name: person.name }} className="max-w-full shrink-0 truncate text-sm font-medium after:absolute after:inset-0">{person.name}</Link>
      <span className={`min-w-0 truncate text-xs text-muted-foreground max-md:hidden ${ids.length ? 'font-mono' : ''}`}>{ids.length ? ids.join('  ·  ') : person.links > 0 ? plural(person.links, 'page about them', 'pages about them') : ''}</span>
    </span>
    <SourceStack sources={person.sources} />
    <span className="w-16 shrink-0 text-right text-[13px] tabular-nums">{number(person.pages)}</span>
  </div>
}

/** The sources that name somebody: the marks of the three that name them most, overlapped, and the one's name or how many there are. */
function SourceStack({ sources }: { sources: Record<string, number> }) {
  const ranked = Object.entries(sources).sort((a, b) => b[1] - a[1])
  return <Tooltip>
    <TooltipTrigger asChild>
      <span className="relative z-10 flex w-44 shrink-0 items-center gap-2 max-sm:w-auto">
        <span className="flex shrink-0 -space-x-1.5">{ranked.slice(0, 3).map(([source]) => <SourceIcon key={source} source={source} size={18} className="rounded-full ring-2 ring-background" />)}</span>
        <span className="min-w-0 truncate text-[13px] text-muted-foreground max-sm:hidden">{ranked.length === 1 ? ranked[0][0] : plural(ranked.length, 'source')}</span>
      </span>
    </TooltipTrigger>
    <TooltipContent className="grid gap-1 py-2">
      {ranked.slice(0, 8).map(([source, pages]) => <span key={source} className="flex justify-between gap-6"><span>{source}</span><span className="tabular-nums opacity-70">{number(pages)}</span></span>)}
      {ranked.length > 8 && <span className="opacity-70">and {plural(ranked.length - 8, 'more')}</span>}
    </TooltipContent>
  </Tooltip>
}

export function RolodexSkeleton() {
  return <>
    <PageHeader title="Rolodex" hint={listDetail} detail=" ">
      <Controls>
        <div className="relative min-w-0 flex-1 sm:w-64 sm:flex-none"><Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" /><Input disabled placeholder="Search a name" className="pl-8" /></div>
        <Skeleton className="h-9 w-28 shrink-0 rounded-md" />
      </Controls>
    </PageHeader>
    <div aria-busy className="grid grid-cols-1 gap-7">
      <section className="grid grid-cols-1">
        <ListHead />
        {Array.from({ length: 8 }, (_, i) => <div key={i} className="flex h-12 items-center gap-6">
          <span className="flex-1 text-sm"><Skeleton mask="Guido Maniscalco" /></span>
          <span className="w-44 max-sm:hidden"><Skeleton className="h-[18px] w-24 rounded-full" /></span>
          <span className="w-16 text-right text-[13px]"><Skeleton mask="12" /></span>
        </div>)}
      </section>
    </div>
  </>
}

/** The small print under a list: what the count leaves out. */
function Notes({ children }: { children: ReactNode }) {
  return <div className="grid gap-1.5 pt-4">{children}</div>
}

function Note({ children, flame }: { children: ReactNode; flame?: boolean }) {
  return <p className="flex items-start gap-2.5 text-[13px] leading-5 text-muted-foreground">
    <span className={`mt-[7px] size-1.5 shrink-0 rounded-full ${flame ? 'bg-flame shadow-[0_0_0_3px_var(--flame-halo)]' : 'bg-stone'}`} />
    <span>{children}</span>
  </p>
}

/** Pages nobody has read for names yet, and where that gets done. */
function Unread({ count }: { count: number }) {
  if (!count) return null
  return <Note flame>{plural(count, 'page')} {count === 1 ? 'was' : 'were'} collected before names were read, so nobody they link is here. Record its crumbs on a source’s page reads them.</Note>
}

/** An empty list: a serif line that says why, and a quieter one that says what to do. */
function Nobody({ children }: { children: ReactNode }) {
  return <div className="grid justify-items-center gap-2 px-6 py-16 text-center text-sm text-muted-foreground">{children}</div>
}

// ── one person ───────────────────────────────────────────────────────────────

export function PersonPage({ name }: { name: string }) {
  const show = useQuery(queries.rolodexPerson(name))
  if (show.error) return <><Back /><ErrorBox error={show.error} /></>
  if (!show.data) return <PersonSkeleton name={name} />
  const { person, sources, indexed, unread } = show.data
  const linked = sources.reduce((sum, a) => sum + a.linked, 0)
  const named = sources.reduce((sum, a) => sum + (a.named ?? 0), 0)
  const summary = sources.length
    ? [`Comes up in ${plural(sources.length, 'source')}`, linked ? `linked from ${plural(linked, 'page')}` : '', named ? `named in ${plural(named, 'document')}` : ''].filter(Boolean).join(' · ')
    : 'Nothing in this archive names them.'
  const also = Object.keys(person?.spellings ?? {}).filter(spelling => spelling !== person?.name)
  const emails = Object.entries(person?.emails ?? {})
  const profiles = Object.values(person?.profiles ?? {})
  const links = Object.entries(person?.links ?? {})
  const aside = emails.length + profiles.length + links.length + also.length > 0

  return <>
    <PageHeader eyebrow={<Back />} title={person?.name ?? name} detail={summary} />
    <div className="grid grid-cols-1 gap-10 md:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)]">
      <div className="grid min-w-0 grid-cols-1 content-start gap-10">
        {sources.length > 0 && <PersonGraph show={show.data} />}
        <Section title="Sources" aside={sources.length > 1 ? 'most first' : undefined}>
          <Appearances name={person?.name ?? name} sources={sources} pages={person?.sources ?? {}} />
          {!sources.length && <Nobody>
            <span className="text-base font-semibold text-foreground">Nobody by this name</span>
            <span>No link carries this name and no indexed document holds it, spelled this way.</span>
          </Nobody>}
          {(!indexed || unread > 0) && <Notes>
            {!indexed && <Note flame>Document text was not searched: this archive has no index yet.</Note>}
            <Unread count={unread} />
          </Notes>}
        </Section>
      </div>
      <div className="grid min-w-0 grid-cols-1 content-start gap-8">
          {emails.length > 0 && <Section title="Addresses" aside={plural(emails.length, 'address', 'addresses')}>
            {emails.map(([email, pages]) => <Row key={email} icon={<Mail />} href={`mailto:${email}`} label={email} detail={plural(pages, 'page')} />)}
          </Section>}
          {profiles.length > 0 && <Section title="Accounts" aside={plural(profiles.length, 'account')}>
            {profiles.map(profile => <Row key={`${profile.platform}:${profile.handle}`} icon={<AtSign />} href={profile.url} label={`${profile.platform} · ${profile.handle}`} detail={plural(profile.pages, 'page')} />)}
          </Section>}
          {links.length > 0 && <Section title="Pages about them" aside={plural(links.length, 'page')}>
            {links.map(([url, pages]) => <Row key={url} icon={<FileText />} href={url} label={url.replace(/^https?:\/\//, '')} detail={plural(pages, 'page')} />)}
          </Section>}
          {also.length > 0 && <Section title="Also written" aside={plural(also.length, 'spelling')}>
            {also.map(spelling => <Row key={spelling} icon={<PenLine />} label={spelling} detail={plural(person?.spellings[spelling] ?? 0, 'link')} sans />)}
          </Section>}
          {!aside && sources.length > 0 && <Section title="Addresses, accounts, pages">
            <p className="py-3 text-[13px] leading-5 text-muted-foreground">No link carries an address, account or page for them: the name is only written in document text.</p>
          </Section>}
      </div>
    </div>
  </>
}

/**
 * Every source the name comes up in, the ones that name them most first: a bar for how
 * much against the most, and the count in words. A row opens a search for the name in
 * that source; a page that links them is one click under it. The long tail of sources
 * that name them once waits behind a button.
 */
function Appearances({ name, sources, pages }: { name: string; sources: RolodexShow['sources']; pages: NonNullable<RolodexShow['person']>['sources'] }) {
  const [all, setAll] = useState(false)
  const ranked = useMemo(() => [...sources].sort((a, b) => weightOf(b) - weightOf(a)), [sources])
  const most = ranked.length ? weightOf(ranked[0]) : 0
  const shown = all ? ranked : ranked.slice(0, LEADING)
  return <>
    {shown.map(appearance => {
      const linked = pages[appearance.source]
      return <div key={appearance.source} className={`relative grid grid-cols-1 gap-1 py-2.5 ${LIST_ROW}`}>
        <div className="flex items-center gap-3">
          <SourceIcon source={appearance.source} size={18} />
          <Link to="/" search={{ text: name, source: appearance.source }} className="min-w-0 shrink-0 truncate text-sm font-medium after:absolute after:inset-0" title={`Search ${appearance.source} for ${name}`}>{appearance.source}</Link>
          <span className="min-w-6 flex-1 max-sm:hidden"><span className="ml-auto block h-1 max-w-40 overflow-hidden rounded-full bg-track"><i className="block h-full rounded-full bg-foreground/60" style={{ width: `${most ? Math.max(2, weightOf(appearance) / most * 100) : 0}%` }} /></span></span>
          <span className="shrink-0 text-right text-xs text-muted-foreground max-sm:ml-auto sm:w-56">{howNamed(appearance, plural)}</span>
        </div>
        {linked?.examples[0] && <a href={linked.examples[0]} target="_blank" rel="noreferrer" className="relative z-10 ml-[30px] inline-flex w-fit max-w-[calc(100%-30px)] items-center gap-1.5 font-mono text-xs text-muted-foreground hover:text-foreground hover:underline hover:underline-offset-4">
          <span className="truncate">{linked.examples[0].replace(/^https?:\/\//, '')}</span>
          {linked.pages > 1 && <span className="shrink-0 font-sans">and {number(linked.pages - 1)} more</span>}
        </a>}
      </div>
    })}
    {ranked.length > LEADING && !all && <button type="button" onClick={() => setAll(true)} className={`flex h-10 items-center text-left text-[13px] text-muted-foreground hover:text-foreground ${LIST_ROW}`}>Show {plural(ranked.length - LEADING, 'more source')}</button>}
  </>
}

export function PersonSkeleton({ name }: { name: string }) {
  return <div aria-busy>
    <PageHeader eyebrow={<Back />} title={name} />
    <div className="grid grid-cols-1 gap-10 md:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)]">
      <div className="grid min-w-0 grid-cols-1 content-start gap-10">
      <div className={`${frame} grid place-items-center`}>
        <svg viewBox="0 0 320 200" className="w-72 opacity-60" aria-hidden>
          <g className="stroke-rule" strokeWidth="2"><line x1="160" y1="100" x2="100" y2="40" /><line x1="160" y1="100" x2="220" y2="40" /><line x1="160" y1="100" x2="80" y2="160" /><line x1="160" y1="100" x2="160" y2="165" /><line x1="160" y1="100" x2="240" y2="160" /></g>
          <circle cx="160" cy="100" r="15" className="animate-pulse fill-canvas stroke-track" strokeWidth="3" />
          <g className="fill-track"><circle cx="100" cy="40" r="9" /><circle cx="220" cy="40" r="8" /><circle cx="80" cy="160" r="6" /><circle cx="160" cy="165" r="6" /><circle cx="240" cy="160" r="6" /></g>
        </svg>
      </div>
        <Section title="Sources">{Array.from({ length: 2 }, (_, i) => <div key={i} className="grid gap-2 py-4"><span className="text-[15px]"><Skeleton mask="tampa · linked from 3 pages · named in 38 documents" /></span><span className="ml-[34px] font-mono text-xs"><Skeleton mask="www.tampa.gov/city-council" /></span></div>)}</Section>
      </div>
      <div className="grid min-w-0 grid-cols-1 content-start gap-8">
        <Section title="Addresses"><div className="py-2.5 font-mono text-xs"><Skeleton mask="lviera@tampagov.net" /></div></Section>
      </div>
    </div>
  </div>
}

function Back() {
  return <Link to="/rolodex" search={{}} className="inline-flex items-center gap-1 text-[13px] text-muted-foreground hover:text-foreground"><ChevronLeft className="size-3.5" />Rolodex</Link>
}

function Section({ title, aside, children }: { title: string; aside?: ReactNode; children: ReactNode }) {
  return <section className="grid min-w-0 grid-cols-1 content-start"><SectionHead aside={aside}>{title}</SectionHead>{children}</section>
}

/** One address, account, page or spelling: its mark, the thing itself, and how many pages carry it. */
function Row({ icon, label, detail, href, sans }: { icon: ReactNode; label: string; detail: string; href?: string; sans?: boolean }) {
  const body = <>
    <span className="grid size-5 shrink-0 place-items-center text-stone [&_svg]:size-3.5">{icon}</span>
    <span className={`min-w-0 flex-1 truncate ${sans ? 'text-sm' : 'font-mono text-xs'}`} title={label}>{label}</span>
    <span className="shrink-0 text-xs text-muted-foreground">{detail}</span>
    {href && <ExternalLink className="size-3 shrink-0 text-muted-foreground opacity-0 transition-opacity duration-(--motion-micro) group-hover:opacity-100" />}
  </>
  const classes = 'group flex w-full items-center gap-2.5 py-2.5'
  return href ? <a href={href} target="_blank" rel="noreferrer" className={`${classes} hover:bg-hover`}>{body}</a> : <div className={classes}>{body}</div>
}

// ── the graph ────────────────────────────────────────────────────────────────

/** The graph's frame: the Graph page's dotted canvas, as a card on this page. */
const frame = 'relative h-72 overflow-hidden rounded-2xl bg-canvas bg-[radial-gradient(var(--dot)_1.4px,transparent_1.4px)] [background-size:18px_18px] shadow-[0_0_0_1px_var(--rule),0_10px_30px_rgba(26,23,18,0.05)] md:h-80'
const card = 'rounded-xl bg-background/95 shadow-[0_0_0_1px_var(--rule),0_4px_14px_rgba(26,23,18,0.06)]'

const nodeLabel = (node: DrawnNode): string =>
  node.kind === 'person' ? node.name : node.kind === 'identifier' ? node.label : node.kind === 'host' ? node.host : node.source

const nodeRadius = (node: DrawnNode): number => {
  switch (node.kind) {
    case 'person': return 16
    case 'appearance': return Math.min(14, 8 + 2.5 * Math.log10(node.linked + (node.named ?? 0) + 1))
    case 'identifier': return Math.min(11, 5.5 + 1.8 * Math.log10(node.pages + 1))
    default: return 8
  }
}

const edgeStroke = (pages: number) => Math.min(6, 1 + 0.65 * Math.log2(Math.max(1, pages)))

/**
 * The person, the sources around them and what their links point at, drawn as an inline SVG.
 * Hover for a node's numbers; click an address, account or page to open it.
 */
function PersonGraph({ show }: { show: RolodexShow }) {
  // Room for a handful of each kind, and fewer on a phone, where the drawing is as wide as
  // the screen and its type must stay a size that can be read. The lists under it have every one.
  const narrow = useIsMobile()
  const { shown, left } = useMemo(() => { const most = strongest(show, narrow ? 4 : 6); return { shown: personGraph(most.show), left: most.left } }, [show, narrow])
  const frameRef = useRef<HTMLDivElement>(null)
  const [hover, setHover] = useState<{ id: string; x: number; y: number; flip: boolean } | null>(null)
  const openable = shown.nodes.some(node => node.kind === 'identifier')

  // Drawn in units that come out near a pixel each, at either width.
  const W = narrow ? 360 : 600
  const H = 300
  const coords = useMemo(() => {
    const map = new Map<string, { x: number; y: number }>()
    for (const node of shown.nodes) {
      const p = shown.positions?.[node.id] ?? { x: 0, y: 0 }
      map.set(node.id, { x: W / 2 + (p.x / 1.55) * (W / 2 - 48), y: H / 2 - p.y * 92 })
    }
    return map
  }, [shown, W])
  const nodes = useMemo(() => new Map(shown.nodes.map(node => [node.id, node])), [shown])
  // Neighbours in a row take turns at up to three heights, so a label has that many nodes'
  // width to itself, and is cut to what fits there.
  const labels = useMemo(() => {
    const fit = new Map<string, { lift: number; chars: number }>()
    for (const kind of ['appearance', 'identifier']) {
      const row = shown.nodes.filter(node => node.kind === kind).sort((a, b) => (coords.get(a.id)?.x ?? 0) - (coords.get(b.id)?.x ?? 0))
      const levels = row.length > 6 ? 3 : row.length > 3 ? 2 : 1
      const spacing = row.length > 1 ? ((coords.get(row.at(-1)!.id)?.x ?? 0) - (coords.get(row[0].id)?.x ?? 0)) / (row.length - 1) : W
      const chars = Math.max(8, Math.min(22, Math.floor(spacing * levels / 6.8)))
      row.forEach((node, i) => fit.set(node.id, { lift: (i % levels) * 14, chars }))
    }
    return fit
  }, [shown, coords, W])
  const lit = useMemo(() => {
    if (!hover) return null
    const set = new Set<string>([hover.id])
    for (const edge of shown.edges) {
      if (edge.from === hover.id) set.add(edge.to)
      if (edge.to === hover.id) set.add(edge.from)
    }
    return set
  }, [hover, shown.edges])

  const onEnter = (id: string, event: React.MouseEvent<SVGGElement>) => {
    const bounds = frameRef.current?.getBoundingClientRect()
    if (!bounds) return
    const x = event.clientX - bounds.left
    const y = event.clientY - bounds.top
    setHover({ id, x, y, flip: x > bounds.width - 260 })
  }

  const hovered = hover ? nodes.get(hover.id) : undefined
  return <figure className="grid gap-3">
    <div ref={frameRef} className={frame} onMouseLeave={() => setHover(null)}>
      <svg viewBox={`0 0 ${W} ${H}`} className="h-full w-full select-none" role="img" aria-label={`Connections for ${show.person?.name ?? show.asked}`}>
        {shown.edges.map(edge => {
          const from = coords.get(edge.from)
          const to = coords.get(edge.to)
          if (!from || !to) return null
          const active = lit ? lit.has(edge.from) && lit.has(edge.to) : false
          const dim = lit !== null && !active
          return <line key={`${edge.from}->${edge.to}`} x1={from.x} y1={from.y} x2={to.x} y2={to.y}
            stroke={active ? 'var(--ink-soft)' : 'var(--rule)'} strokeOpacity={dim ? 0.35 : 1}
            strokeWidth={edgeStroke(edge.pages)} strokeLinecap="round" />
        })}
        {shown.nodes.map(node => {
          const pos = coords.get(node.id)
          if (!pos) return null
          const r = nodeRadius(node)
          const dim = lit !== null && !lit.has(node.id)
          const isId = node.kind === 'identifier'
          const label = nodeLabel(node)
          const { lift, chars } = labels.get(node.id) ?? { lift: 0, chars: 22 }
          const short = label.length > chars ? `${label.slice(0, chars - 1)}…` : label
          const labelY = node.kind === 'appearance' ? pos.y - r - 8 - lift : pos.y + r + 15 + lift
          return <g key={node.id} opacity={dim ? 0.3 : 1} className={isId ? 'cursor-pointer' : 'cursor-default'}
            onMouseEnter={event => onEnter(node.id, event)} onMouseMove={event => onEnter(node.id, event)}
            onClick={() => { if (isId) window.open(node.url, '_blank', 'noreferrer') }}>
            <circle cx={pos.x} cy={pos.y} r={r}
              fill={node.kind === 'person' ? 'var(--canvas)' : node.kind === 'identifier' ? 'var(--stone)' : 'var(--foreground)'}
              stroke={node.kind === 'identifier' ? 'var(--stone)' : 'var(--foreground)'}
              strokeWidth={node.kind === 'person' ? 2.5 : 1.5} />
            <text x={pos.x} y={labelY} textAnchor="middle" fill="var(--foreground)" fontSize="11.5" fontWeight={node.kind === 'person' ? '600' : '500'}>{short}</text>
          </g>
        })}
      </svg>
      {hover && hovered && <div className={`pointer-events-none absolute z-20 grid max-w-80 gap-0.5 px-3.5 py-2.5 ${card}`} style={{ left: hover.flip ? hover.x - 14 : hover.x + 14, top: Math.min(hover.y + 14, 210), transform: hover.flip ? 'translateX(-100%)' : undefined }}>
        <b className="truncate text-sm">{nodeLabel(hovered)}</b>
        <span className="truncate text-xs text-muted-foreground">{lineOf(hovered)}</span>
      </div>}
    </div>
    <figcaption className="px-1 text-xs leading-5 text-muted-foreground">
      Sources above{openable ? ', what their links point at below' : ''}. A heavier line names them more often.
      {(left.sources > 0 || left.identifiers > 0) && <> Only the strongest are drawn: {[left.sources && plural(left.sources, 'more source'), left.identifiers && plural(left.identifiers, 'more link')].filter(Boolean).join(' and ')} in the lists.</>}
    </figcaption>
  </figure>
}

/** What a node is, in one line under its name. */
function lineOf(node: DrawnNode): string {
  switch (node.kind) {
    case 'person': return node.pages ? `linked from ${plural(node.pages, 'page')}` : 'no link names them'
    case 'appearance': return howNamed(node, plural) || plural(weightOf(node), 'page')
    case 'identifier': return `${node.what} · ${plural(node.pages, 'page')} · click to open`
    case 'source': return plural(node.addresses, 'address', 'addresses')
    case 'host': return plural(node.pages, 'page')
  }
}
