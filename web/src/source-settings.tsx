import { useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { api, type SourceDefinition, type SourceSettingsOptions } from './api'
import { Picker } from './picker'
import { queries } from './queries'
import { ErrorBox, Segmented, Spinner } from './ui'
import { Button } from '@/components/ui/button'
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Field, FieldDescription, FieldGroup, FieldLabel, FieldSet } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'

/** A snapshot of the definition initializes the form once, independent of page polling. */
export function SourceSettings({ definition, options, onClose }: { definition: SourceDefinition; options: SourceSettingsOptions; onClose: () => void }) {
  const client = useQueryClient()
  const [rps, setRps] = useState(definition.rps?.toString() ?? '')
  const [matches, setMatches] = useState(definition.matches?.join('\n') ?? '')
  const [strategy, setStrategy] = useState(definition.strategy ?? '')
  const [lang, setLang] = useState(definition.lang ?? '')
  const [audio, setAudio] = useState(definition.audio_if_no_captions === undefined ? 'default' : String(definition.audio_if_no_captions))
  const save = useMutation({
    mutationFn: () => api.updateSource(definition.id, {
      rps: rps === '' ? null : Number(rps),
      matches: matches.split('\n').filter(value => value.trim().length > 0),
      strategy: strategy || null,
      lang: lang || null,
      audio_if_no_captions: audio === 'default' ? null : audio === 'true',
    }),
    onSuccess: async () => {
      await Promise.all([
        client.invalidateQueries({ queryKey: queries.source(definition.id).queryKey }),
        client.invalidateQueries({ queryKey: ['sources'] }),
      ])
      onClose()
    },
  })
  const site = Boolean(definition.site)
  return <Dialog open onOpenChange={next => !next && !save.isPending && onClose()}>
    <DialogContent>
      <form onSubmit={event => { event.preventDefault(); save.mutate() }} className="contents">
        <DialogHeader>
          <DialogTitle>{definition.id} settings</DialogTitle>
          <DialogDescription>They apply from the next run. A run already started keeps the ones it began with.</DialogDescription>
        </DialogHeader>
        <DialogBody><FieldSet disabled={save.isPending}><FieldGroup>
          {site && <>
            <Field>
              <FieldLabel htmlFor="source-rps">Requests a second</FieldLabel>
              <Input id="source-rps" inputMode="decimal" value={rps} onChange={event => setRps(event.target.value)} placeholder={String(options.defaults.rps)} className="w-28" />
              <FieldDescription>Empty uses the default, {options.defaults.rps}.</FieldDescription>
            </Field>
            <Field>
              <FieldLabel>How addresses are found</FieldLabel>
              <Picker label="Discovery strategy" value={strategy} onChange={setStrategy} placeholder="Recognise on every run" find="Find a strategy" className="w-fit max-w-full" choices={[
                { value: '', label: 'Recognise on every run' },
                ...options.strategies.map(name => ({ value: name, label: name })),
                ...(strategy && !options.strategies.includes(strategy) ? [{ value: strategy, label: `${strategy} (unavailable)` }] : []),
              ]} />
              <FieldDescription>Pin the method an investigation recognised, or let every run work it out.</FieldDescription>
            </Field>
          </>}
          <Field>
            <FieldLabel htmlFor="source-matches">Only addresses containing</FieldLabel>
            <Textarea id="source-matches" value={matches} onChange={event => setMatches(event.target.value)} rows={3} placeholder={'/agenda/\nbudget'} className="font-mono text-[13px]" />
            <FieldDescription>One a line; an address with any of them is collected. Empty collects every address.</FieldDescription>
          </Field>
          {!site && <>
            <Field>
              <FieldLabel htmlFor="source-lang">Language</FieldLabel>
              <Input id="source-lang" value={lang} onChange={event => setLang(event.target.value)} placeholder={options.defaults.lang} className="w-28" />
              <FieldDescription>The code captions and transcripts are asked for in, such as en or es. Empty uses {options.defaults.lang}.</FieldDescription>
            </Field>
            <Field>
              <FieldLabel>Audio fallback</FieldLabel>
              <Segmented small label="Audio fallback" value={audio} onChange={setAudio} options={[['default', 'Default'], ['true', 'When captions are missing'], ['false', 'Never']]} />
              <FieldDescription>A video without captions can be transcribed from its audio.</FieldDescription>
            </Field>
          </>}
          {save.error && <ErrorBox error={save.error} />}
        </FieldGroup></FieldSet></DialogBody>
        <DialogFooter>
          <Button type="button" variant="ghost" disabled={save.isPending} onClick={onClose}>Cancel</Button>
          <Button type="submit" disabled={save.isPending || (rps !== '' && !(Number(rps) > 0))}>{save.isPending && <Spinner />}Save</Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>
}

