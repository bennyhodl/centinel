import { createFileRoute } from '@tanstack/react-router'
import { JobPage } from '../../../job'

/** One job on the store, live: where every page that starts or shows a job sends the reader. */
export const Route = createFileRoute('/_workspace/_admin/jobs/$id')({ component: Job })

function Job() {
  const { id } = Route.useParams()
  return <JobPage key={id} id={id} />
}
