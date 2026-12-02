import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { createFileRoute } from '@tanstack/react-router'
import { api } from '../../api'
import { queries } from '../../queries'
import { AgentTabs } from '../../agents'
import { ErrorBox, Hint, PageHeader, SectionRule, SEGMENT, SEGMENTS } from '../../ui'
import { CopyBlock } from '../../copy'
import { Skeleton } from '@/components/ui/skeleton'

export const Route = createFileRoute('/_workspace/connect')({
  staticData: { layout: 'narrow' },
  loader: ({ context: { queryClient } }) => Promise.all([queryClient.ensureQueryData(queries.ops()), queryClient.ensureQueryData(queries.system())]),
  pendingComponent: ConnectSkeleton,
  component: Connect,
})

/** How each client adds an MCP server that speaks HTTP. */
const clients = [
  { id: 'code', label: 'Claude Code', shell: true, body: (url: string) => `claude mcp add --transport http centinel ${url}`, note: 'Run once. Claude Code keeps it for every project.' },
  { id: 'desktop', label: 'Claude Desktop', shell: false, body: (url: string) => json({ command: 'npx', args: ['-y', 'mcp-remote', url] }), note: 'Add to claude_desktop_config.json, then restart Claude Desktop.' },
  { id: 'cursor', label: 'Cursor', shell: false, body: (url: string) => json({ url }), note: 'Add to ~/.cursor/mcp.json.' },
]

const json = (server: Record<string, unknown>) => JSON.stringify({ mcpServers: { centinel: server } }, null, 2)

const hint = 'Connect an OAuth-capable MCP client to this corpus. It can search, read and download. Collecting and classifying stay with you.'

function ConnectSkeleton() {
  return <>
    <PageHeader title="Agents" hint={hint}><AgentTabs /></PageHeader>
    <div aria-busy className="grid grid-cols-1 gap-9">
      <section className="grid grid-cols-1 gap-4">
        <SectionRule>Add the server</SectionRule>
        <Skeleton className="h-[38px] w-[330px] max-w-full rounded-lg" />
        <Skeleton className="h-12 rounded-[10px]" />
        <p className="text-[13px]"><Skeleton mask="Run once. Claude Code keeps it for every project. Sign in and allow access when the client opens your browser." /></p>
      </section>
      <section className="grid grid-cols-1">
        <SectionRule aside={<Skeleton mask="5 tools · read only" />}>What the agent gets</SectionRule>
        {Array.from({ length: 5 }, (_, i) => <div key={i} className="grid gap-x-4 gap-y-0.5 border-b py-2.5 text-[13px] sm:grid-cols-[112px_minmax(0,1fr)]"><span className="font-mono"><Skeleton mask="search" /></span><span><Skeleton mask="Find documents in the corpus by meaning and by words." /></span></div>)}
      </section>
    </div>
  </>
}

function Connect() {
  const [client, setClient] = useState(clients[0].id)
  const system = useQuery(queries.system())
  const ops = useQuery(queries.ops())
  const tools = (ops.data?.ops || []).filter(op => op.mcp)
  const base = (system.data?.public_url || location.origin).replace(/\/+$/, '')
  const url = `${base}/mcp`
  const chosen = clients.find(c => c.id === client) || clients[0]
  return <>
    <PageHeader title="Agents" hint={hint}><AgentTabs /></PageHeader>
    <div className="grid grid-cols-1 gap-9">
      <section className="grid grid-cols-1 gap-4">
        <SectionRule aside={<Hint>{system.data?.public_url ? 'The address is the one the server publishes: CENTINEL_PUBLIC_URL, or its tailnet address under serve --tailscale.' : 'The address is this page’s host. Run serve --tailscale, or set CENTINEL_PUBLIC_URL, when agents reach it somewhere else.'}</Hint>}>Add the server</SectionRule>
        <div className={SEGMENTS} role="tablist">
          {clients.map(c => <button type="button" role="tab" aria-selected={client === c.id} key={c.id} onClick={() => setClient(c.id)} className={SEGMENT}>{c.label}</button>)}
        </div>
        <CopyBlock text={chosen.body(url)} shell={chosen.shell} />
        <p className="text-[13px] text-muted-foreground">{chosen.note} Sign in and allow access when the client opens your browser.</p>
      </section>
      <section className="grid grid-cols-1">
        <SectionRule aside={`${tools.length} tools · read only`}>What the agent gets</SectionRule>
        {ops.error && <ErrorBox error={ops.error} />}
        {tools.map(op => <div key={op.name} className="grid gap-x-4 gap-y-0.5 border-b py-2.5 text-[13px] sm:grid-cols-[112px_minmax(0,1fr)]"><span className="font-mono font-medium">{op.name}</span><span className="text-muted-foreground">{op.about}</span></div>)}
      </section>
    </div>
  </>
}
