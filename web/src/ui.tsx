import React from 'react'
import { Link } from '@tanstack/react-router'
import { Check, ChevronLeft, ChevronRight, CircleAlert, CircleHelp, Copy } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import type { Account, DocumentIdentity } from './api'
import { moment } from './format'
import { decisionLabels, type Decision } from './policy'

const BECH32_ALPHABET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l'
const BECH32_GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3]
const NPUB_HRP_EXPANDED = [3, 3, 3, 3, 0, 14, 16, 21, 2]

/** Minimal BIP-173 bech32 encoder for a 32-byte hex Nostr pubkey (avoids bundling nostr-tools on every page). */
export function npubEncode(hex: string): string {
  const words: number[] = []
  let value = 0
  let bits = 0
  for (let i = 0; i < hex.length; i += 2) {
    value = (value << 8) | parseInt(hex.slice(i, i + 2), 16)
    bits += 8
    while (bits >= 5) {
      bits -= 5
      words.push((value >> bits) & 31)
    }
  }
  if (bits > 0) words.push((value << (5 - bits)) & 31)
  let chk = 1
  for (const v of [...NPUB_HRP_EXPANDED, ...words, 0, 0, 0, 0, 0, 0]) {
    const b = chk >> 25
    chk = ((chk & 0x1ffffff) << 5) ^ v
    for (let i = 0; i < 5; i++) if ((b >> i) & 1) chk ^= BECH32_GEN[i]
  }
  chk ^= 1
  let out = 'npub1'
  for (const w of words) out += BECH32_ALPHABET[w]
  for (let i = 0; i < 6; i++) out += BECH32_ALPHABET[(chk >> (5 * (5 - i))) & 31]
  return out
}

/**
 * The view-transition name a document's title carries, so the title glides from a search
 * result into the reader. Unique per Source, Resource and text, as a page needs.
 */
export function documentTransitionName(doc: DocumentIdentity): string {
  let hash = 5381
  for (const ch of `${doc.source}\u0000${doc.resource}\u0000${doc.derived_sha}`) hash = (hash * 33 + ch.charCodeAt(0)) >>> 0
  return `doc-${hash.toString(36)}`
}

export function documentTransition(doc: DocumentIdentity): React.CSSProperties {
  return { viewTransitionName: documentTransitionName(doc) }
}

/**
 * How every page opens, on one line where there is room: its name, the few numbers that
 * say where it stands, and what can be done from it on the right. `detail` is for those
 * numbers. What the page is for goes in `hint`, behind a mark beside the title, so it is
 * there for whoever asks and not read on every visit.
 */
export function PageHeader({ eyebrow, title, detail, hint, titleStyle, children }: { eyebrow?: React.ReactNode; title: string; detail?: React.ReactNode; hint?: string; titleStyle?: React.CSSProperties; children?: React.ReactNode }) {
  return <header className="mb-7 flex min-h-9 flex-wrap items-center justify-between gap-x-6 gap-y-3">
    <div className="min-w-0">
      {eyebrow && <div className="mb-2 text-[13px] text-muted-foreground">{eyebrow}</div>}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5">
        <h1 className="w-fit text-xl leading-7 font-semibold tracking-[-0.015em] wrap-anywhere" style={titleStyle}>{title}</h1>
        {detail && <div className="text-[13px] text-muted-foreground">{detail}</div>}
        {hint && <Hint>{hint}</Hint>}
      </div>
    </div>
    {children}
  </header>
}

/** An instant as a person would say it, with the exact one behind a hover. One way to show a time. */
export function When({ at, className }: { at: string | number; className?: string }) {
  const instant = new Date(at)
  return <time dateTime={Number.isNaN(instant.getTime()) ? undefined : instant.toISOString()} title={instant.toLocaleString()} className={className}>{moment(at)}</time>
}

/**
 * A row of a list. Nothing is ruled under it: rows are told apart by their spacing, and
 * the one under the pointer lifts off the page. It bleeds a little either side, so its
 * text still lines up with the page's edge.
 */
export const LIST_ROW = '-mx-3 rounded-lg px-3 transition-colors duration-(--motion-micro) hover:bg-hover'

/** A question mark that answers when pressed: what this is, in a sentence or two. Works under a finger as under a pointer. */
export function Hint({ children }: { children: React.ReactNode }) {
  return <Popover>
    <PopoverTrigger aria-label="What is this?" className="grid size-6 shrink-0 place-items-center rounded-full text-muted-foreground/70 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"><CircleHelp className="size-4" /></PopoverTrigger>
    <PopoverContent align="start" className="w-72 p-3 text-[13px] leading-5 text-muted-foreground">{children}</PopoverContent>
  </Popover>
}

/** What a list or panel is, said once above it, and what is worth saying beside that. */
export function SectionHead({ children, aside }: { children: React.ReactNode; aside?: React.ReactNode }) {
  return <div className="mb-1 flex min-h-8 items-center justify-between gap-3">
    <h2 className="text-[13px] font-medium">{children}</h2>
    {aside && <span className="text-xs text-muted-foreground">{aside}</span>}
  </div>
}

/** An account's picture, else the first letter of its name. The caller sets the size. */
export function Portrait({ account, className }: { account: Pick<Account, 'name' | 'image'>; className: string }) {
  if (account.image) return <img src={account.image} alt="" className={`shrink-0 rounded-full border object-cover ${className}`} />
  return <span className={`grid shrink-0 place-items-center rounded-full bg-muted font-serif ${className}`}>{account.name.trim().charAt(0).toUpperCase() || '?'}</span>
}

/** How an account is told apart: its npub when it signed in with Nostr, else its email. */
export const handle = (account: Pick<Account, 'email' | 'publicKey'>) => account.publicKey ? npubEncode(account.publicKey) : account.email

/** The first seven characters of a hash: what Centinel prints, and takes back. */
export const shortSha = (sha: string) => sha.slice(0, 7)

/** The way back to the Sources list, from a source or an investigation. */
export function BackToSources() {
  return <Link to="/sources" className="mb-4 inline-flex items-center gap-1 text-[13px] text-muted-foreground hover:text-foreground"><ChevronLeft className="size-3.5" />All sources</Link>
}
/**
 * A button that is only its icon. What it does is said on hover and to a screen reader,
 * never written on it. The hover works on a disabled one too, which is where a button
 * says why it cannot be pressed.
 */
export function IconButton({ label, children, ...props }: { label: string } & React.ComponentProps<typeof Button>) {
  return <Tooltip>
    <TooltipTrigger asChild><span className="inline-flex"><Button size="icon" aria-label={label} {...props}>{children}</Button></span></TooltipTrigger>
    <TooltipContent>{label}</TooltipContent>
  </Tooltip>
}

/** Where a long list is, and the way to the page either side. One for every list that has pages. */
export function Pager({ page, pages, onPage }: { page: number; pages: number; onPage: (page: number) => void }) {
  return <div className="flex items-center justify-end gap-1 py-3 text-[13px] text-muted-foreground">
    <span className="mr-2 tabular-nums">Page {page.toLocaleString()} of {pages.toLocaleString()}</span>
    <IconButton label="Previous page" variant="outline" size="icon-sm" disabled={page <= 1} onClick={() => onPage(page - 1)}><ChevronLeft /></IconButton>
    <IconButton label="Next page" variant="outline" size="icon-sm" disabled={page >= pages} onClick={() => onPage(page + 1)}><ChevronRight /></IconButton>
  </div>
}

/**
 * Text that copies itself when pressed: an error to hand to an agent or paste into a
 * search. `text` is what lands on the clipboard, which may be more than is shown. A mark
 * at its end says it can be copied, and turns to a tick once it has been.
 */
export function Copyable({ text, children, className = '' }: { text: string; children: React.ReactNode; className?: string }) {
  const [copied, setCopied] = React.useState(false)
  const copy = () => void navigator.clipboard.writeText(text).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1600) })
  return <button type="button" onClick={copy} title={copied ? 'Copied' : 'Click to copy'} aria-label={copied ? 'Copied' : 'Copy this text'}
    className={`group/copy relative z-10 -mx-2 flex min-w-0 cursor-copy items-start gap-2 rounded-md px-2 py-1 text-left outline-none transition-colors duration-(--motion-micro) hover:bg-hover focus-visible:bg-hover ${className}`}>
    <span className="grid min-w-0 flex-1 gap-0.5">{children}</span>
    <span className={`mt-0.5 shrink-0 text-muted-foreground transition-opacity duration-(--motion-micro) [&_svg]:size-3.5 ${copied ? 'text-moss' : 'opacity-0 group-hover/copy:opacity-100 group-focus-visible/copy:opacity-100 max-md:opacity-60'}`}>{copied ? <Check /> : <Copy />}</span>
  </button>
}

/** What went wrong, in the server's own words: a mark and the sentence, with no box around them. Pressing it copies it. */
export function ErrorBox({ error }: { error: Error }) {
  return <div role="alert" className="my-2 flex items-start gap-2 text-[13px] leading-5 text-destructive">
    <CircleAlert className="mt-1.5 size-4 shrink-0" aria-hidden />
    <Copyable text={error.message} className="mx-0"><span className="wrap-anywhere">{error.message}</span></Copyable>
  </div>
}
/** A list with nothing in it: one quiet sentence that says why, and what would put something there. */
export function Empty({ children }: { children: React.ReactNode }) { return <p className="mx-auto max-w-sm px-6 py-16 text-center text-sm leading-6 text-balance text-muted-foreground">{children}</p> }

export function DocumentLink({ doc, children, className }: { doc: DocumentIdentity; children: React.ReactNode; className?: string }) {
  return <Link className={className} to="/document/$sha" params={{ sha: doc.derived_sha }} search={{ source: doc.source, resource: doc.resource }} onClick={event => event.stopPropagation()}>{children}</Link>
}

/** The track a row of choices sits in, and one choice on it: lifted off the track when it is the one chosen. Tabs made of links wear the same. */
export const SEGMENTS = 'inline-flex w-fit max-w-full flex-wrap gap-0.5 rounded-lg bg-muted p-0.5'
export const SEGMENT = 'inline-flex h-7 items-center rounded-md px-3 text-[13px] whitespace-nowrap text-muted-foreground outline-none transition-colors duration-(--motion-micro) hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 aria-checked:bg-background aria-checked:font-medium aria-checked:text-foreground aria-checked:shadow-xs aria-selected:bg-background aria-selected:font-medium aria-selected:text-foreground aria-selected:shadow-xs data-[status=active]:bg-background data-[status=active]:font-medium data-[status=active]:text-foreground data-[status=active]:shadow-xs'

/** A row of mutually exclusive buttons, for choices short enough to show all at once. */
export function Segmented<T extends string>({ value, options, onChange, label, small }: { value: T; options: Array<[T, string]>; onChange: (value: T) => void; label: string; small?: boolean }) {
  return <div className={SEGMENTS} role="radiogroup" aria-label={label}>
    {options.map(([option, text]) => <button type="button" role="radio" aria-checked={option === value} key={option} onClick={() => onChange(option)} className={`${SEGMENT} ${small ? 'h-7' : 'h-8'}`}>{text}</button>)}
  </div>
}

export function Spinner() { return <span className="inline-block size-3.5 shrink-0 animate-spin rounded-full border-2 border-current border-t-transparent motion-reduce:animate-none" aria-hidden /> }
export function Pulse() { return <span className="inline-block size-2 shrink-0 animate-pulse rounded-full bg-current motion-reduce:animate-none" aria-hidden /> }

export function DecisionBadge({ decision }: { decision: Decision }) {
  return <Badge variant={decision === 'error' ? 'destructive' : decision === 'not_asked' ? 'outline' : 'secondary'}>{decisionLabels[decision]}</Badge>
}

/**
 * A probability on a 0–1 track with the threshold marked, and the review floor when
 * there is one, so a score reads against the policy that judged it.
 */
export function ScoreBar({ value, threshold, review, tone }: { value: number; threshold?: number; review?: number | null; tone?: string }) {
  const at = (x: number) => `${Math.max(0, Math.min(1, x)) * 100}%`
  return <span className={`inline-flex w-full min-w-20 items-center gap-2 ${tone === 'error' ? 'text-destructive' : ''}`}>
    <span className="relative h-2 min-w-11 flex-1 rounded bg-muted">
      {review != null && threshold != null && <i className="absolute -inset-y-0.5 rounded bg-primary/20" style={{ left: at(review), width: at(threshold - review) }} />}
      <i className="absolute inset-y-0 left-0 rounded bg-primary/60" style={{ width: at(value) }} />
      {threshold != null && <b className="absolute -inset-y-1 w-0.5 rounded bg-primary" style={{ left: at(threshold) }} />}
    </span>
    <span className="min-w-8 text-right text-xs tabular-nums text-muted-foreground">{value.toFixed(2)}</span>
  </span>
}
