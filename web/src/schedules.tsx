import { useState } from 'react'
import { useMutation, useQueryClient, useSuspenseQuery } from '@tanstack/react-query'
import { CirclePlay, Pause, Pencil, Play, Plus, Trash2 } from 'lucide-react'
import { api, type ScheduleDefinition, type ScheduleRow } from './api'
import { queries } from './queries'
import { useOpenJob } from './jobs'
import { plural, sourcesPhrase } from './format'
import { Empty, ErrorBox, IconButton, PageHeader, Spinner } from './ui'
import { Button } from './components/ui/button'
import { Input } from './components/ui/input'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from './components/ui/dialog'

const empty: ScheduleDefinition = { id: '', cron: '0 3 * * *', tz: null, sources: [], enabled: true }
const fireTime = (time: string, zone: string) => new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short', timeZone: zone === 'local' ? undefined : zone }).format(new Date(time))

export function Schedules() {
  const { data } = useSuspenseQuery(queries.schedules())
  const [editing, setEditing] = useState<ScheduleDefinition | null>(null)
  const [creating, setCreating] = useState(false)
  return <>
    <PageHeader title="Schedules" detail={plural(data.schedules.length, 'schedule')} hint="When collection runs on its own, and which sources each run covers.">
      <IconButton label="Add a schedule" onClick={() => { setCreating(true); setEditing(empty) }}><Plus /></IconButton>
    </PageHeader>
    <div className="grid grid-cols-1 gap-4">
      {!data.scheduler.enabled && <p role="status" className="rounded-lg bg-muted px-4 py-3 text-[13px] text-muted-foreground">Automatic collection is off ({data.scheduler.disabled_reason}). Changes are saved for the next scheduled server; the run button still starts a collection by hand.</p>}
      {data.schedules.length === 0 && <Empty>No schedules yet. Add one to collect sources on a regular cadence.</Empty>}
      {data.schedules.map(row => <Schedule key={row.definition.id} row={row} laneHeld={Boolean(data.running)} automatic={data.scheduler.enabled} onEdit={() => { setCreating(false); setEditing(row.definition) }} />)}
    </div>
    {editing && <ScheduleEditor definition={editing} creating={creating} automatic={data.scheduler.enabled} onClose={() => setEditing(null)} />}
  </>
}

/** One schedule as a card: its name and state with what can be done to it, then when it fires, over what, and how the last one went. */
function Schedule({ row, laneHeld, automatic, onEdit }: { row: ScheduleRow; laneHeld: boolean; automatic: boolean; onEdit: () => void }) {
  const { definition: schedule, status, next } = row
  const client = useQueryClient()
  const open = useOpenJob()
  const refresh = () => { client.invalidateQueries({ queryKey: ['schedules'] }); client.invalidateQueries({ queryKey: ['sources'] }) }
  const enable = useMutation({ mutationFn: () => api.setScheduleEnabled(schedule.id, !status.enabled), onSuccess: refresh })
  const remove = useMutation({ mutationFn: () => api.removeSchedule(schedule.id), onSuccess: refresh })
  const run = useMutation({ mutationFn: () => api.runSchedule(schedule.id), onSuccess: ({ run_id }) => { open(run_id); refresh() } })
  const [removing, setRemoving] = useState(false)
  const error = enable.error ?? remove.error ?? run.error
  const busy = enable.isPending || remove.isPending || run.isPending
  const [state, dot] = status.running ? ['Collecting', 'bg-flame'] : !status.enabled ? ['Paused', 'bg-stone'] : automatic ? ['Active', 'bg-moss'] : ['Saved', 'bg-stone']
  return <article className="rounded-lg border">
    <div className="flex min-h-13 flex-wrap items-center gap-x-3 gap-y-2 px-4 py-2">
      <h2 className="text-sm font-semibold">{schedule.id}</h2>
      <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground"><span className={`size-1.5 rounded-full ${dot}`} />{state}</span>
      <span className="ml-auto flex gap-1">
        {removing
          ? <><span className="self-center pr-1 text-[13px] text-muted-foreground">Remove it? History stays.</span><Button size="sm" variant="destructive" disabled={busy} onClick={() => remove.mutate()}>Remove</Button><Button size="sm" variant="ghost" onClick={() => setRemoving(false)}>Cancel</Button></>
          : <>
            <IconButton size="icon-sm" variant="ghost" label={laneHeld ? 'Another collection holds the lane' : 'Run now'} disabled={laneHeld || busy} onClick={() => run.mutate()}>{run.isPending ? <Spinner /> : <Play />}</IconButton>
            <IconButton size="icon-sm" variant="ghost" label={status.enabled ? 'Pause' : 'Resume'} disabled={busy} onClick={() => enable.mutate()}>{status.enabled ? <Pause /> : <CirclePlay />}</IconButton>
            <IconButton size="icon-sm" variant="ghost" label="Edit" disabled={busy} onClick={onEdit}><Pencil /></IconButton>
            <IconButton size="icon-sm" variant="ghost" label="Remove" disabled={busy} onClick={() => setRemoving(true)}><Trash2 /></IconButton>
          </>}
      </span>
    </div>
    <dl className="grid grid-cols-[72px_minmax(0,1fr)] gap-x-4 gap-y-2.5 border-t px-4 py-3.5 text-[13px] [&_dt]:text-muted-foreground">
      <dt>When</dt><dd><code className="font-mono">{schedule.cron}</code><span className="ml-2 text-muted-foreground">{status.tz}</span></dd>
      <dt>Sources</dt><dd className="truncate" title={schedule.sources?.join(', ')}>{schedule.sources?.length ? sourcesPhrase(schedule.sources) : 'Every enabled source'}</dd>
      <dt>{status.enabled && automatic ? 'Next' : 'Would fire'}</dt><dd className="flex flex-wrap gap-x-4 gap-y-1 tabular-nums">{next.map((time, i) => <time key={time} dateTime={time} className={i ? 'text-muted-foreground' : ''}>{fireTime(time, status.tz)}</time>)}</dd>
      <dt>Last</dt><dd>{status.last_outcome ?? 'Never run'}{status.last_fire && <span className="text-muted-foreground"> · {fireTime(status.last_fire, status.tz)}</span>}</dd>
    </dl>
    {status.problem && <p className="border-t px-4 py-3 text-[13px] text-destructive">{status.problem}</p>}
    {error && <div className="border-t px-4"><ErrorBox error={error} /></div>}
  </article>
}

function ScheduleEditor({ definition, creating, automatic, onClose }: { definition: ScheduleDefinition; creating: boolean; automatic: boolean; onClose: () => void }) {
  const [draft, setDraft] = useState(definition)
  const { data } = useSuspenseQuery(queries.sources())
  const client = useQueryClient()
  const save = useMutation({ mutationFn: () => api.saveSchedule(draft, creating), onSuccess: () => { client.invalidateQueries({ queryKey: ['schedules'] }); onClose() } })
  const chosen = draft.sources ?? []
  return <Dialog open onOpenChange={open => { if (!open && !save.isPending) onClose() }}>
    <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-lg">
      <DialogHeader><DialogTitle>{creating ? 'Add a schedule' : `Edit ${definition.id}`}</DialogTitle></DialogHeader>
      <form className="grid gap-5" onSubmit={event => { event.preventDefault(); save.mutate() }}>
        <label className="grid gap-2 text-sm">Schedule id<Input required value={draft.id} disabled={!creating} onChange={event => setDraft({ ...draft, id: event.target.value })} placeholder="tampa-daily" /></label>
        <label className="grid gap-2 text-sm">Cron expression<Input required className="font-mono" value={draft.cron} onChange={event => setDraft({ ...draft, cron: event.target.value })} /><span className="text-xs text-muted-foreground">Minute, hour, day of month, month, weekday. For example, 0 3 * * * runs daily at 3 am.</span></label>
        <label className="grid gap-2 text-sm">Timezone<Input value={draft.tz ?? ''} onChange={event => setDraft({ ...draft, tz: event.target.value || null })} placeholder="Host timezone" /></label>
        <fieldset className="grid gap-2"><legend className="mb-2 text-sm">Sources</legend><p className="mb-2 text-xs text-muted-foreground">Leave all unchecked to collect every enabled source.</p>
          <div className="grid max-h-44 gap-2 overflow-y-auto">{data.sources.map(source => <label key={source.id} className="flex items-center gap-2 text-sm"><input type="checkbox" checked={chosen.includes(source.id)} onChange={event => setDraft({ ...draft, sources: event.target.checked ? [...chosen, source.id] : chosen.filter(id => id !== source.id) })} />{source.id}{!source.enabled && <span className="text-xs text-muted-foreground">disabled</span>}</label>)}</div>
          {chosen.filter(id => !data.sources.some(source => source.id === id)).map(id => <label key={id} className="flex items-center gap-2 text-sm text-destructive"><input type="checkbox" checked onChange={() => setDraft({ ...draft, sources: chosen.filter(source => source !== id) })} />{id} (missing source)</label>)}
        </fieldset>
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={draft.enabled !== false} onChange={event => setDraft({ ...draft, enabled: event.target.checked })} />Enable this schedule</label>
        <p className="text-xs text-muted-foreground">{automatic ? 'Changes apply to this server before its next collection.' : 'Automatic collection is off on this server. Changes are saved for the next scheduled server.'} Fire times include this installation's configured jitter.</p>
        {save.error && <ErrorBox error={save.error} />}
        <div className="flex justify-end gap-2"><Button type="button" variant="outline" disabled={save.isPending} onClick={onClose}>Cancel</Button><Button disabled={save.isPending}>{save.isPending && <Spinner />}Save schedule</Button></div>
      </form>
    </DialogContent>
  </Dialog>
}
