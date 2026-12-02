import { createFileRoute, Link } from '@tanstack/react-router'
import { Search } from 'lucide-react'
import { AgentTabs } from '../../agents'
import { PageHeader, SectionRule } from '../../ui'
import { CopyBlock } from '../../copy'

// Nothing here is read from the server, so the page draws itself even while the account is read.
export const Route = createFileRoute('/_workspace/skills')({ staticData: { layout: 'narrow' }, pendingComponent: () => <Skills />, component: Skills })

/** The skills `npx skills add bennyhodl/centinel` installs. One entry per directory in contrib/skills. */
const skills = [
  {
    name: 'Sherlock',
    invoke: '/sherlock <place>',
    about: 'Name a city, county or region. Sherlock finds the NGOs, grant makers, quasi-public bodies and contract vendors tied to its government that no page in the corpus links to, and writes them to prospects/<place>.json as tips for you to promote.',
    not: 'Not for judging a host that is already a source. That is `centinel investigate`.',
  },
]

function Skills() {
  return <>
    <PageHeader title="Agents" hint="Skills teach your agent a Centinel job end to end. Add them once, and your agent uses them when the job comes up."><AgentTabs /></PageHeader>
    <div className="grid grid-cols-1 gap-9">
      <section className="grid grid-cols-1 gap-3">
        <SectionRule aside="Claude Code, Cursor, Codex and others">Add the skills</SectionRule>
        <CopyBlock text="npx skills add bennyhodl/centinel" shell />
        <p className="text-[13px] text-muted-foreground">Skills call Centinel through MCP, so <Link to="/connect" className="underline">connect the server</Link> first.</p>
      </section>
      <section className="grid grid-cols-1">
        <SectionRule>{`Available · ${skills.length}`}</SectionRule>
        {skills.map(skill => <div key={skill.name} className="flex items-start gap-3.5 border-b py-4">
          <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-muted text-foreground"><Search className="size-4" /></span>
          <div className="grid gap-1">
            <div className="flex flex-wrap items-baseline gap-x-2.5"><span className="text-sm font-semibold">{skill.name}</span><code className="font-mono text-xs text-muted-foreground">{skill.invoke}</code></div>
            <p className="text-[13px] leading-5 text-muted-foreground">{skill.about}</p>
            <p className="text-xs text-muted-foreground/80">{skill.not}</p>
          </div>
        </div>)}
        <p className="py-3 text-xs text-muted-foreground">New skills land in contrib/skills/. Run the same command again to pick them up.</p>
      </section>
    </div>
  </>
}
