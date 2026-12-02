import { useState, type ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Check } from 'lucide-react'
import { SourceIcon } from './host-icon'
import { queries } from './queries'
import { Input } from '@/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'

/** One thing that can be picked: its value, how it reads, and a mark to tell it by. */
export type Choice = { value: string; label: string; icon?: ReactNode }

/**
 * Picks one of a list too long to show at once, from a panel that can be typed into.
 * A handful of choices belong in a `Segmented`, where all of them show; this is for the
 * dozens. What is chosen reads on the button; `placeholder` reads there until something is.
 */
export function Picker({ value, onChange, choices, placeholder, find = 'Find', label, className = '' }: {
  value: string
  onChange: (value: string) => void
  choices: Choice[]
  /** What the button says while `value` matches no choice. */
  placeholder: string
  /** What the box in the panel asks for. */
  find?: string
  /** What is being picked, for a screen reader. */
  label: string
  className?: string
}) {
  const [open, setOpen] = useState(false)
  const [typed, setTyped] = useState('')
  const words = typed.trim().toLowerCase()
  const shown = choices.filter(choice => !words || choice.label.toLowerCase().includes(words))
  const chosen = choices.find(choice => choice.value === value)
  const pick = (next: string) => { onChange(next); setOpen(false); setTyped('') }
  return <Popover open={open} onOpenChange={setOpen}>
    <PopoverTrigger aria-label={label} className={`inline-flex h-9 min-w-0 items-center gap-2 rounded-md bg-muted px-3 text-[13px] outline-none hover:bg-track focus-visible:ring-2 focus-visible:ring-ring/50 ${className}`}>
      {chosen ? <>{chosen.icon}<span className="truncate font-medium">{chosen.label}</span></> : <span className="truncate text-muted-foreground">{placeholder}</span>}
    </PopoverTrigger>
    <PopoverContent align="start" collisionPadding={12} className="w-72 max-w-[calc(100vw-1.5rem)] p-2">
      {choices.length > 7 && <Input autoFocus value={typed} onChange={event => setTyped(event.target.value)} onKeyDown={event => { if (event.key === 'Enter' && shown[0]) pick(shown[0].value) }} placeholder={find} aria-label={find} className="mb-1.5 h-8 text-[13px]" />}
      <div className="grid max-h-72 grid-cols-1 overflow-y-auto">
        {shown.map(choice => <button type="button" key={choice.value} onClick={() => pick(choice.value)} className="flex min-h-8 w-full min-w-0 items-center gap-2 rounded-md px-2 py-1 text-left text-[13px] hover:bg-hover">
          {choice.icon}<span className="min-w-0 flex-1 wrap-anywhere">{choice.label}</span>{choice.value === value && <Check className="size-3.5 shrink-0" />}
        </button>)}
        {!shown.length && <p className="px-2 py-2 text-[13px] text-muted-foreground">Nothing matches.</p>}
      </div>
    </PopoverContent>
  </Popover>
}

/**
 * Picks one source, or all of them: the one way a page asks "which source?". `all` names
 * the choice of every source; a page that needs exactly one passes none and a `placeholder`.
 */
export function SourcePicker({ value, onChange, all, placeholder = 'Choose a source', sources, className }: {
  value: string
  onChange: (source: string) => void
  all?: string
  placeholder?: string
  /** The sources to offer. Every source of the archive when unsaid. */
  sources?: string[]
  className?: string
}) {
  const known = useQuery({ ...queries.sourceHosts(), select: hosts => Object.keys(hosts).sort() }).data
  const choices: Choice[] = [
    ...(all ? [{ value: '', label: all }] : []),
    ...(sources ?? known ?? []).map(name => ({ value: name, label: name, icon: <SourceIcon source={name} size={14} /> })),
  ]
  return <Picker value={value} onChange={onChange} choices={choices} placeholder={all ?? placeholder} find="Find a source" label="Source" className={className} />
}
