import { useEffect, useLayoutEffect, useState, type CSSProperties, type ReactNode } from 'react'
import { createFileRoute, Link, Navigate, Outlet, redirect, useLocation, useMatches } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import { Activity, BookOpen, BookUser, CalendarClock, ChevronsUpDown, CircleDollarSign, FlaskConical, Globe, History, ListChecks, LogOut, Moon, Plug, ScanEye, Search, ShieldCheck, Sun, Users, Waypoints } from 'lucide-react'
import { signOut } from '../auth'
import { queries } from '../queries'
import { WorkingNow, useJobEvents } from '../jobs'
import { ActivityBar, InChrome, PagePending, useHeldBack } from '../feedback'
import { number } from '../format'
import { useTheme } from '../theme'
import { handle, Portrait } from '../ui'
import type { Account } from '../api'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Skeleton } from '@/components/ui/skeleton'
import { Sidebar, SidebarContent, SidebarFooter, SidebarGroup, SidebarGroupLabel, SidebarHeader, SidebarInset, SidebarMenu, SidebarMenuBadge, SidebarMenuButton, SidebarMenuItem, SidebarProvider, SidebarTrigger, useSidebar } from '@/components/ui/sidebar'
import crest from '../assets/crest.jpg'

/**
 * Every page of the workspace sits under here, behind one check: an approved account. Pages
 * read it from the route context. The sign-in page handles everyone else.
 */
export const Route = createFileRoute('/_workspace')({
  beforeLoad: async ({ context: { queryClient } }) => {
    const account = await queryClient.ensureQueryData(queries.account())
    if (account?.access !== 'approved') throw redirect({ to: '/login' })
    return { account }
  },
  // What the rail counts is read beside the page's own data, not once the shell has drawn.
  loader: ({ context: { queryClient } }) => {
    void queryClient.prefetchQuery(queries.system())
    void queryClient.prefetchQuery(queries.counts())
    void queryClient.prefetchQuery(queries.sourceHosts())
  },
  pendingComponent: WorkspacePending,
  component: Workspace,
})

function Workspace() {
  // The account is re-read while the page is open. The moment it is gone or revoked, so is the page.
  const account = useQuery(queries.account()).data
  if (account?.access !== 'approved') return <Navigate to="/login" />
  return <Shell account={account} />
}

function Shell({ account }: { account: Account }) {
  const admin = account.role === 'admin'
  const pathname = useLocation({ select: location => location.pathname })
  const system = useQuery(queries.system())
  const counts = useQuery(queries.counts()).data
  const runningCount = counts?.running_runs ?? 0
  useJobEvents(admin)
  const serverVersion = system.data?.version
  const stale = Boolean(serverVersion && serverVersion !== __CENTINEL_VERSION__)
  // A destination is lit on its own page and on every page reached from it.
  const at = (...paths: string[]) => paths.some(path => pathname === path || pathname.startsWith(`${path}/`))

  return <>
    <ActivityBar />
    <Frame nav={<>
      <NavGroup>
        <NavItem active={pathname === '/' || at('/document')} label="Search">
          <Link to="/" search={{}}><Search /><span>Search</span></Link>
        </NavItem>
        <NavItem active={at('/graph')} label="Graph">
          <Link to="/graph" search={{}} preload={false}><Waypoints /><span>Graph</span></Link>
        </NavItem>
        <NavItem active={at('/rolodex')} label="Rolodex">
          <Link to="/rolodex" search={{}} preload={false}><BookUser /><span>Rolodex</span></Link>
        </NavItem>
      </NavGroup>
      {admin && <NavGroup label="Collect">
        <NavItem active={at('/sources', '/ingest')} label="Sources">
          <Link to="/sources"><Globe /><span>Sources</span></Link>
        </NavItem>
        <NavItem active={at('/schedules')} label="Schedules">
          <Link to="/schedules"><CalendarClock /><span>Schedules</span></Link>
        </NavItem>
        <NavItem active={at('/history')} label="History">
          <Link to="/history" search={{ source: '', schedule: '', outcome: '', page: 1, run: '' }}><History /><span>History</span></Link>
        </NavItem>
      </NavGroup>}
      {admin && <NavGroup label="Classify">
        <NavItem active={at('/classifiers')} label="Classifiers">
          <Link to="/classifiers"><FlaskConical /><span>Classifiers</span></Link>
        </NavItem>
        <NavItem active={at('/runs')} label="Runs" count={runningCount ? <LivePill>{runningCount} live</LivePill> : undefined}>
          <Link to="/runs" search={{ run: '', page: 1, outcome: '' }}><ListChecks /><span>Runs</span></Link>
        </NavItem>
        <NavItem active={at('/review')} label="Review" count={counts?.review_band ? number(counts.review_band) : undefined}>
          <Link to="/review" preload={false}><ScanEye /><span>Review</span></Link>
        </NavItem>
      </NavGroup>}
      <NavGroup label={admin ? 'System' : undefined}>
        {admin && <NavItem active={at('/system', '/maintenance')} label="Health">
          <Link to="/system" preload={false}><Activity /><span>Health</span></Link>
        </NavItem>}
        {admin && <NavItem active={at('/spend')} label="Spend">
          <Link to="/spend" search={{ metric: 'cost', days: 30 }} preload={false}><CircleDollarSign /><span>Spend</span></Link>
        </NavItem>}
        <NavItem active={at('/connect', '/skills')} label="Agents">
          <Link to="/connect"><Plug /><span>Agents</span></Link>
        </NavItem>
      </NavGroup>
    </>} footer={<>
      {admin && <WorkingNow />}
      <SidebarMenu><AccountMenu account={account} /></SidebarMenu>
    </>}>
      {stale && <Alert className="mb-6"><ShieldCheck /><AlertTitle>Server is v{serverVersion}</AlertTitle><AlertDescription>This page is v{__CENTINEL_VERSION__}. Stop the old `centinel web` and start it again, then reload.</AlertDescription></Alert>}
      <Outlet />
    </Frame>
  </>
}

/** Whether the rail was left open, as the sidebar itself remembers it. Open until told otherwise. */
const railLeftOpen = () => !document.cookie.split('; ').includes('sidebar_state=false')

/**
 * `/` puts the caret in the page's first field: the search box on Search, the find box on
 * Sources, the name box on Rolodex. Typing a slash into a field, or with a dialog open,
 * is left alone.
 */
function useSlashToFind() {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== '/' || event.metaKey || event.ctrlKey || event.altKey) return
      const at = event.target as HTMLElement | null
      if (at?.closest('input, textarea, select, [contenteditable], [role=dialog]')) return
      const field = document.querySelector<HTMLElement>('main input:not([type=checkbox]):not([type=range]):not([disabled]), main textarea:not([disabled])')
      if (!field) return
      event.preventDefault()
      field.focus()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
}

/**
 * The workspace's chrome: the rail, and the panel a page sits in. The shell fills it once
 * the account is read; until then its skeleton does, so nothing moves when the account lands.
 *
 * The panel owns every page's measure, so pages line up with each other: a wide column for
 * lists and tables, a narrow one for forms and reading, and for a canvas the whole panel.
 * A route asks for the last two with `staticData.layout`. `--panel-h` is the panel's
 * height and `--page-y` its vertical padding, for a page that must fit one screen.
 */
function Frame({ nav, footer, waiting, children }: { nav?: ReactNode; footer: ReactNode; /** The account is still being read: what is drawn is a stand-in. */ waiting?: boolean; children: ReactNode }) {
  const layout = useMatches({ select: matches => matches.map(match => match.staticData.layout).filter(Boolean).at(-1) })
  // The first paint is drawn at build time, with the rail open. What this browser chose lands before it shows.
  const [open, setOpen] = useState(true)
  useLayoutEffect(() => setOpen(railLeftOpen()), [])
  useSlashToFind()
  const held = useHeldBack<HTMLDivElement>()
  return <InChrome value><SidebarProvider ref={held} open={open} onOpenChange={setOpen} data-waiting={waiting || undefined} className="bg-ground" style={{ '--sidebar-width': '14.5rem' } as CSSProperties}>
    <Sidebar variant="inset" collapsible="icon">
      <SidebarHeader className="px-2 pt-3 pb-1">
        <div className="flex h-9 items-center gap-2.5 pl-1.5 group-data-[collapsible=icon]:h-auto group-data-[collapsible=icon]:flex-col group-data-[collapsible=icon]:gap-2 group-data-[collapsible=icon]:pl-0">
          <img src={crest} alt="" className="size-7 shrink-0 rounded-md object-cover ring-1 ring-foreground/15" />
          <span className="flex-1 font-display text-[19px] leading-none tracking-[0.08em] group-data-[collapsible=icon]:hidden">Centinel</span>
          <SidebarTrigger className="size-7 text-muted-foreground" />
        </div>
      </SidebarHeader>
      <SidebarContent className="gap-0">{nav}</SidebarContent>
      <SidebarFooter className="gap-1 p-2">{footer}</SidebarFooter>
    </Sidebar>
    <CloseOnNavigate />
    <SidebarInset className="min-w-0 bg-background [--page-x:1rem] [--page-y:1.25rem] [--panel-h:calc(100svh-3rem)] md:border md:border-sidebar-border md:shadow-[0_1px_2px_rgba(26,23,18,0.04)]! md:[--page-x:2.25rem] md:[--page-y:1.75rem] md:[--panel-h:calc(100svh-1rem-2px)]">
      <div className="sticky top-0 z-20 flex h-12 items-center gap-2 border-b bg-background/90 px-2 backdrop-blur md:hidden">
        <SidebarTrigger className="size-9" />
        <img src={crest} alt="" className="size-6 rounded-[5px] object-cover ring-1 ring-foreground/15" />
        <span className="font-display text-[17px] leading-none tracking-[0.08em]">Centinel</span>
      </div>
      {layout === 'canvas'
        ? <div className="relative h-(--panel-h) overflow-hidden [view-transition-name:page] md:rounded-[inherit]">{children}</div>
        : <div className={`mx-auto w-full min-w-0 px-(--page-x) py-(--page-y) [view-transition-name:page] ${layout === 'narrow' ? 'max-w-[820px]' : 'max-w-[1200px]'}`}>{children}</div>}
    </SidebarInset>
  </SidebarProvider></InChrome>
}

/** On a phone the rail is a sheet over the page. Going somewhere puts it away. */
function CloseOnNavigate() {
  const { setOpenMobile } = useSidebar()
  const pathname = useLocation({ select: location => location.pathname })
  useEffect(() => setOpenMobile(false), [pathname, setOpenMobile])
  return null
}

/**
 * While the account is read: the chrome, an empty rail (the account decides its links), a
 * blank where the account sits, and the skeleton of the page being opened, if it has one.
 */
/** The rail's destinations as they will stand, by name: the bars are as long as the words, so nothing moves when they land. */
const RAIL: Array<{ label?: string; items: string[] }> = [
  { items: ['Search', 'Graph', 'Rolodex'] },
  { label: 'Collect', items: ['Sources', 'Schedules', 'History'] },
  { label: 'Classify', items: ['Classifiers', 'Runs', 'Review'] },
  { label: 'System', items: ['Health', 'Spend', 'Agents'] },
]

function WorkspacePending() {
  return <Frame waiting nav={RAIL.map(group => <SidebarGroup key={group.items[0]} className="px-2 py-1.5">
    {group.label && <SidebarGroupLabel className="h-7 px-2 text-[11px] font-medium"><Skeleton mask={group.label} /></SidebarGroupLabel>}
    <SidebarMenu className="gap-px">{group.items.map(item => <SidebarMenuItem key={item}>
      <SidebarMenuButton disabled tooltip={item} className="h-8 gap-2.5 text-[13px] font-medium disabled:opacity-100"><Skeleton className="size-4 shrink-0 rounded-[5px]" /><span><Skeleton mask={item} /></span></SidebarMenuButton>
    </SidebarMenuItem>)}</SidebarMenu>
  </SidebarGroup>)} footer={<SidebarMenu><SidebarMenuItem>
    <SidebarMenuButton disabled tooltip="Account" className="h-9 disabled:opacity-100">
      <Skeleton className="size-6 shrink-0 rounded-full" />
      <span className="truncate text-[13px] font-medium"><Skeleton mask="Archive reader" /></span>
    </SidebarMenuButton>
  </SidebarMenuItem></SidebarMenu>}>
    <PagePending />
  </Frame>
}

function NavGroup({ label, children }: { label?: string; children: ReactNode }) {
  return <SidebarGroup className="px-2 py-1.5">
    {label && <SidebarGroupLabel className="h-7 px-2 text-[11px] font-medium text-muted-foreground/80">{label}</SidebarGroupLabel>}
    <SidebarMenu className="gap-px">{children}</SidebarMenu>
  </SidebarGroup>
}

function NavItem({ active, label, count, children }: { active: boolean; label: string; count?: ReactNode; children: ReactNode }) {
  return <SidebarMenuItem>
    <SidebarMenuButton asChild isActive={active} tooltip={label} className="h-8 gap-2.5 text-[13px] font-medium text-sidebar-foreground/70 [&>svg]:text-muted-foreground data-[active=true]:text-sidebar-foreground data-[active=true]:[&>svg]:text-sidebar-foreground">{children}</SidebarMenuButton>
    {count !== undefined && <SidebarMenuBadge className="top-1.5 text-[11px] font-medium tabular-nums text-muted-foreground">{count}</SidebarMenuBadge>}
  </SidebarMenuItem>
}

/**
 * Who is signed in, and behind it everything about the workspace rather than the archive:
 * accounts, documentation, colour mode and signing out.
 */
function AccountMenu({ account }: { account: Account }) {
  const { isMobile } = useSidebar()
  const [theme, toggleTheme] = useTheme()
  return <SidebarMenuItem>
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <SidebarMenuButton tooltip={account.name} className="h-9 gap-2.5 group-data-[collapsible=icon]:p-1! data-[state=open]:bg-sidebar-accent data-[state=open]:text-sidebar-accent-foreground">
          <Portrait account={account} className="size-6 text-[13px]" />
          <span className="flex-1 truncate text-[13px] font-medium">{account.name}</span>
          <ChevronsUpDown className="size-3.5! text-muted-foreground" />
        </SidebarMenuButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent side={isMobile ? 'top' : 'right'} align="end" sideOffset={6} className="min-w-60 rounded-lg">
        <DropdownMenuLabel className="p-0 font-normal"><div className="flex items-center gap-2.5 px-1.5 py-1.5 text-sm">
          <Portrait account={account} className="size-8 text-base" />
          <div className="grid flex-1 leading-tight">
            <span className="truncate font-semibold">{account.name}</span>
            <span className="truncate text-xs text-muted-foreground">{handle(account)}</span>
          </div>
        </div></DropdownMenuLabel>
        <DropdownMenuSeparator />
        <DropdownMenuGroup>
          {account.role === 'admin' && <DropdownMenuItem asChild><Link to="/admin"><Users />Accounts</Link></DropdownMenuItem>}
          <DropdownMenuItem asChild><Link to="/docs/$" params={{ _splat: '' }}><BookOpen />Documentation</Link></DropdownMenuItem>
          {/* Kept open, so the page changes colour under the menu. */}
          <DropdownMenuItem onSelect={event => { event.preventDefault(); toggleTheme() }}>
            {theme === 'dark' ? <Sun /> : <Moon />}{theme === 'dark' ? 'Light mode' : 'Dark mode'}
          </DropdownMenuItem>
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={signOut}><LogOut />Sign out<span className="ml-auto font-mono text-[11px] text-muted-foreground">v{__CENTINEL_VERSION__}</span></DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  </SidebarMenuItem>
}

function LivePill({ children }: { children: ReactNode }) {
  return <span className="inline-flex items-center gap-1.5 text-flame-ink"><span className="size-1.5 rounded-full bg-flame shadow-[0_0_0_3px_var(--flame-halo)]" />{children}</span>
}

declare module '@tanstack/react-router' {
  /** The measure a page is set to. `narrow` is a form or something read; `canvas` takes the whole panel, one screen tall. Wide when unsaid. */
  interface StaticDataRouteOption { layout?: 'narrow' | 'canvas' }
}
