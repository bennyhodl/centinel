import { createFileRoute } from '@tanstack/react-router'
import { queries } from '../../../queries'
import { Schedules, SchedulesSkeleton } from '../../../schedules'

export const Route = createFileRoute('/_workspace/_admin/schedules')({
  staticData: { layout: 'narrow' },
  loader: ({ context: { queryClient } }) => Promise.all([queryClient.ensureQueryData(queries.schedules()), queryClient.ensureQueryData(queries.sources())]),
  pendingComponent: SchedulesSkeleton,
  component: Schedules,
})
