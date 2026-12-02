import { useState } from 'react'
import { Check, Copy } from 'lucide-react'

/** A command or a config, on ink, with a button that copies it exactly. */
export function CopyBlock({ text, shell }: { text: string; shell: boolean }) {
  const [copied, setCopied] = useState(false)
  const copy = () => navigator.clipboard.writeText(text).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500) })
  return <div className="flex items-start gap-3 rounded-[10px] bg-terminal px-4 py-3.5">
    {shell && <span className="font-mono text-sm leading-5 text-flame">$</span>}
    <pre className="min-w-0 flex-1 overflow-x-auto font-mono text-sm leading-5 text-terminal-ink">{text}</pre>
    <button type="button" onClick={copy} aria-label={copied ? 'Copied' : 'Copy'} title={copied ? 'Copied' : 'Copy'} className="-my-1 -mr-1.5 grid size-7 shrink-0 place-items-center rounded-md text-terminal-ink/70 hover:bg-white/10 hover:text-terminal-ink">{copied ? <Check className="size-4 text-[#8FB58A]" /> : <Copy className="size-4" />}</button>
  </div>
}
