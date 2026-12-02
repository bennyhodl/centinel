import { useMemo, type ReactNode } from 'react'

const CHUNK_LINES = 50

/** A heading as extraction writes it: one to six hashes, a space, the words. */
const HEADING = /^(#{1,6})[ \t]+(\S.*)$/

/** The size a heading reads at, by its level: the first two larger, the rest the body's size set heavier. */
const headingSize = ['text-[22px] leading-8', 'text-[19px] leading-7', 'text-[17px] leading-[26px]']

/**
 * A document's extracted text, shown as it was extracted and set to be read. Nothing is
 * taken out or rewritten: every character the extraction wrote is on the page, since what
 * extraction made of a document is part of what the reader is here to judge. A heading is
 * the one thing dressed: its words are set as a heading and its hashes are dimmed, not
 * dropped.
 *
 * A long text is cut into runs of lines with `content-visibility: auto`, so a text of
 * several megabytes never holds up layout.
 */
export function ExtractedText({ text, className = '' }: { text: string; className?: string }) {
  const chunks = useMemo(() => {
    const lines = text.split('\n')
    if (text.length < 32_768 || lines.length <= 300) return [lines]
    const out: string[][] = []
    for (let i = 0; i < lines.length; i += CHUNK_LINES) out.push(lines.slice(i, i + CHUNK_LINES))
    return out
  }, [text])
  const long = chunks.length > 1
  return <div className={`font-reading text-base leading-[26px] ${className}`}>
    {chunks.map((lines, i) => <pre key={i} className="m-0 whitespace-pre-wrap wrap-anywhere font-reading" style={long ? { contentVisibility: 'auto', containIntrinsicSize: 'auto 1400px' } : undefined}>{dressed(lines)}{i < chunks.length - 1 ? '\n' : ''}</pre>)}
  </div>
}

/** The lines as they are, with each heading wrapped. Plain lines between headings stay one string. */
function dressed(lines: string[]): ReactNode[] {
  const out: ReactNode[] = []
  let plain: string[] = []
  const flush = (last: boolean) => { if (plain.length) out.push(plain.join('\n') + (last ? '' : '\n')); plain = [] }
  lines.forEach((line, i) => {
    const heading = HEADING.exec(line)
    if (!heading) { plain.push(line); return }
    flush(false)
    out.push(<span key={i} role="heading" aria-level={heading[1].length} className={`font-semibold ${headingSize[Math.min(heading[1].length, 3) - 1]}`}>
      <span className="font-normal text-muted-foreground/50 select-none" aria-hidden>{heading[1]} </span>{heading[2]}
    </span>, i < lines.length - 1 ? '\n' : '')
  })
  flush(true)
  return out
}
