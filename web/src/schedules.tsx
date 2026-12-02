import { useState } from 'react'
import { useMutation, useQueryClient, useSuspenseQuery } from '@tanstack/react-query'
import { CirclePlay, Pause, Pencil, Play, Plus, Trash2 } from 'lucide-react'
import { api, type ScheduleDefinition, type ScheduleRow } from './api'
import { queries } from './queries'
import { useOpenJob } from './jobs'
import { plural, sourcesPhrase } from './format'
import { SourceChecklist } from './picker'
import { Empty, ErrorBox, IconButton, PageHeader, Segmented, Spinner } from './ui'
import { Button } from './components/ui/button'
import { Skeleton } from './components/ui/skeleton'
import { Input } from './components/ui/input'
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from './components/ui/dialog'
import { Field, FieldDescription, FieldGroup, FieldLabel } from './components/ui/field'

const empty: ScheduleDefinition = { id: '', cron: '0 3 * * *', tz: null, sources: [], enabled: true }
const fireTime = (time: string, zone: string) => new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short', timeZone: zone === 'local' ? undefined : zone }).format(new Date(time))

/** What the page is for, said behind the mark beside its title. */
const HINT = 'When collection runs on its own, and which sources each run covers.'

export function Schedules() {
  const { data } = useSuspenseQuery(queries.schedules())
  const [editing, setEditing] = useState<ScheduleDefinition | null>(null)
  const [creating, setCreating] = useState(false)
  return <>
    <PageHeader title="Schedules" detail={plural(data.schedules.length, 'schedule')} hint={HINT}>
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
  return <article className="rounded-xl bg-muted/50">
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
    <dl className="grid grid-cols-[72px_minmax(0,1fr)] gap-x-4 gap-y-2.5 px-4 pt-1 pb-4 text-[13px] [&_dt]:text-muted-foreground">
      <dt>When</dt><dd><code className="font-mono">{schedule.cron}</code><span className="ml-2 text-muted-foreground">{status.tz}</span></dd>
      <dt>Sources</dt><dd className="truncate" title={schedule.sources?.join(', ')}>{schedule.sources?.length ? sourcesPhrase(schedule.sources) : 'Every enabled source'}</dd>
      <dt>{status.enabled && automatic ? 'Next' : 'Would fire'}</dt><dd className="flex flex-wrap gap-x-4 gap-y-1 tabular-nums">{next.map((time, i) => <time key={time} dateTime={time} className={i ? 'text-muted-foreground' : ''}>{fireTime(time, status.tz)}</time>)}</dd>
      <dt>Last</dt><dd>{status.last_outcome ?? 'Never run'}{status.last_fire && <span className="text-muted-foreground"> · {fireTime(status.last_fire, status.tz)}</span>}</dd>
    </dl>
    {status.problem && <p className="px-4 py-3 text-[13px] text-destructive">{status.problem}</p>}
    {error && <div className="px-4"><ErrorBox error={error} /></div>}
  </article>
}

/** Schedules before they arrive: the real header, and one schedule's card masked. */
export function SchedulesSkeleton() {
  return <div aria-busy>
    <PageHeader title="Schedules" detail=" " hint={HINT}><Button size="icon" disabled><Plus /></Button></PageHeader>
    <article className="rounded-xl bg-muted/50">
      <div className="flex min-h-13 items-center gap-3 px-4 py-2"><span className="text-sm font-semibold"><Skeleton mask="weekly-pull" /></span><span className="text-xs"><Skeleton mask="Active" /></span></div>
      <dl className="grid grid-cols-[72px_minmax(0,1fr)] gap-x-4 gap-y-2.5 px-4 pt-1 pb-4 text-[13px] [&_dt]:text-muted-foreground">
        <dt>When</dt><dd><Skeleton mask="0 6 * * 0 Etc/UTC" /></dd>
        <dt>Sources</dt><dd><Skeleton mask="Every enabled source" /></dd>
        <dt>Next</dt><dd><Skeleton mask="Dec 6, 2026, 6:00 AM   Dec 13, 2026, 6:00 AM" /></dd>
        <dt>Last</dt><dd><Skeleton mask="ok · Nov 29, 2026, 6:00 AM" /></dd>
      </dl>
    </article>
  </div>
}

function ScheduleEditor({ definition, creating, automatic, onClose }: { definition: ScheduleDefinition; creating: boolean; automatic: boolean; onClose: () => void }) {
  const [draft, setDraft] = useState(definition)
  const { data } = useSuspenseQuery(queries.sources())
  const client = useQueryClient()
  const save = useMutation({ mutationFn: () => api.saveSchedule(draft, creating), onSuccess: () => { client.invalidateQueries({ queryKey: ['schedules'] }); onClose() } })
  const chosen = draft.sources ?? []
  // Naming no source means every enabled one; the list shows once the reader asks to choose.
  const [choosing, setChoosing] = useState(chosen.length > 0)
  return <Dialog open onOpenChange={open => { if (!open && !save.isPending) onClose() }}>
    <DialogContent>
      <form className="contents" onSubmit={event => { event.preventDefault(); save.mutate() }}>
        <DialogHeader>
          <DialogTitle>{creating ? 'Add a schedule' : definition.id}</DialogTitle>
          <DialogDescription>{automatic ? 'Changes apply before the next collection.' : 'Automatic collection is off on this server. Changes are kept for one that has it on.'}</DialogDescription>
        </DialogHeader>
        <DialogBody><FieldGroup>
          {creating && <Field>
            <FieldLabel htmlFor="schedule-id">Name</FieldLabel>
            <Input id="schedule-id" required autoFocus value={draft.id} onChange={event => setDraft({ ...draft, id: event.target.value })} placeholder="tampa-daily" className="font-mono text-[13px]" />
          </Field>}
          <div className="grid grid-cols-[minmax(0,3fr)_minmax(0,2fr)] gap-3">
            <Field>
              <FieldLabel htmlFor="schedule-cron">When</FieldLabel>
              <Input id="schedule-cron" required className="font-mono text-[13px]" value={draft.cron} onChange={event => setDraft({ ...draft, cron: event.target.value })} />
            </Field>
            <Field>
              <FieldLabel htmlFor="schedule-tz">Time zone</FieldLabel>
              <Input id="schedule-tz" value={draft.tz ?? ''} onChange={event => setDraft({ ...draft, tz: event.target.value || null })} placeholder="The server's" />
            </Field>
            <FieldDescription className="col-span-full -mt-1">Cron: minute, hour, day of month, month, weekday. <code className="font-mono">0 3 * * *</code> is every day at 3 am. A little jitter is added to each fire time.</FieldDescription>
          </div>
          <Field>
            <FieldLabel>Sources</FieldLabel>
            <Segmented small label="Which sources" value={choosing ? 'some' : 'all'} onChange={value => { setChoosing(value === 'some'); if (value === 'all') setDraft({ ...draft, sources: [] }) }} options={[['all', 'Every enabled source'], ['some', chosen.length ? `Only these ${chosen.length}` : 'Only some']]} />
            {choosing && <SourceChecklist chosen={chosen} onChange={sources => setDraft({ ...draft, sources })} sources={data.sources.map(source => ({ id: source.id, note: source.enabled ? undefined : 'paused' }))} />}
          </Field>
          <Field>
            <FieldLabel>Runs on its own</FieldLabel>
            <Segmented small label="Whether the schedule fires" value={draft.enabled !== false ? 'on' : 'off'} onChange={value => setDraft({ ...draft, enabled: value === 'on' })} options={[['on', 'On'], ['off', 'Paused']]} />
          </Field>
          {save.error && <ErrorBox error={save.error} />}
        </FieldGroup></DialogBody>
        <DialogFooter>
          <Button type="button" variant="ghost" disabled={save.isPending} onClick={onClose}>Cancel</Button>
          <Button disabled={save.isPending}>{save.isPending && <Spinner />}{creating ? 'Add' : 'Save'}</Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>
}
