import { Link } from '@tanstack/react-router'
import { SEGMENT, SEGMENTS } from './ui'

/** The two pages under Agents in the rail: connecting a client, and the skills it can be taught. */
export function AgentTabs() {
  return <nav className={SEGMENTS} aria-label="Agents">
    <Link to="/connect" className={SEGMENT}>Connect</Link>
    <Link to="/skills" className={SEGMENT}>Skills</Link>
  </nav>
}
