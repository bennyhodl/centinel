const fmt = new Intl.NumberFormat()

export const number = (value?: number | null, suffix = '') => value == null ? 'Unknown' : `${fmt.format(value)}${suffix}`
export const plural = (count: number, one: string, many = `${one}s`) => `${number(count)} ${count === 1 ? one : many}`
export const characters = (value?: number | null) => {
  if (value == null) return 'Unknown'
  if (value < 1_000) return `${value} chars`
  if (value < 1_000_000) return `${(value / 1_000).toFixed(1)}k chars`
  return `${(value / 1_000_000).toFixed(2)}m chars`
}
export const compact = (value: number) => value < 1_000 ? String(value) : value < 1_000_000 ? `${(value / 1_000).toFixed(1)}k` : `${(value / 1_000_000).toFixed(1)}M`
export const seconds = (ms?: number | null) => {
  if (ms == null || !Number.isFinite(ms)) return '—'
  if (ms < 1_000) return `${Math.max(0, Math.round(ms))} ms`
  if (ms < 60_000) return `${(ms / 1_000).toFixed(1)} s`
  const minutes = Math.floor(ms / 60_000)
  if (minutes < 60) return `${minutes} min ${Math.round((ms % 60_000) / 1_000)} s`
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min`
}
/** How much of a work list is done, as a whole percentage. Nothing when the list has no length yet. */
export const percent = (done: number | undefined, total: number | undefined) => total ? `${Math.floor((done ?? 0) / total * 100)}%` : ''
/**
 * A set of sources in a few words: one or two by name, more by count. Never the whole
 * list, which for a run over every source is eighty names.
 */
export const sourcesPhrase = (names: string[]) => names.length > 2 ? `${number(names.length)} sources` : names.join(' and ')
/** Bytes, in the unit that keeps the number short. */
export const bytes = (n: number) => n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`
/**
 * An instant the way a person would say it, on this reader's clock: the time alone when
 * it was today, `Yesterday, 6:00 AM`, `Nov 22, 6:00 AM` earlier this year, and
 * `Oct 12, 2025` before that. The exact instant is what `when` prints.
 */
export function moment(at: string | number, now: number = Date.now()): string {
  const then = new Date(at)
  if (Number.isNaN(then.getTime())) return String(at)
  const today = new Date(now)
  const time = then.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })
  const days = Math.round((new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime() - new Date(then.getFullYear(), then.getMonth(), then.getDate()).getTime()) / 86_400_000)
  if (days === 0) return time
  if (days === 1) return `Yesterday, ${time}`
  if (then.getFullYear() === today.getFullYear()) return `${then.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}, ${time}`
  return then.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
}
/** A server timestamp to the minute, as the server wrote it: `2026-10-13 12:00`. */
export const when = (at: string) => at.slice(0, 16).replace('T', ' ')
/** The local time of day, to the second, of an instant in ms or an ISO string. */
export const clock = (at: number | string) => new Date(at).toTimeString().slice(0, 8)
export const money = (usd?: number | null) => usd == null ? 'Unknown' : usd < 0.01 ? `$${usd.toFixed(4)}` : `$${usd.toFixed(2)}`
export const probability = (value?: number | null) => value == null ? '—' : value.toFixed(2)

/** The last path segment of an address, which is usually the file or page name. */
export const tail = (url: string) => {
  try {
    const parsed = new URL(url)
    const parts = parsed.pathname.split('/').filter(Boolean)
    return decodeURIComponent(parts.at(-1) || parsed.hostname)
  } catch { return url }
}
