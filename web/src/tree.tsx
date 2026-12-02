import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { Background, BackgroundVariant, Controls, Handle, Position, ReactFlow, useReactFlow, useStore, type BuiltInEdge, type Node, type NodeProps } from '@xyflow/react'
import { Check, Plus, Trash2 } from 'lucide-react'
import type { Question } from './api'
import { number } from './format'
import { useTheme } from './theme'
import { useIsMobile } from './hooks/use-mobile'
import { answered, landedOf, outcomesOf, probabilityOf, questionProblem } from './policy'

/** A question as the page edits it: a stable key, and whether the next run asks it. */
export type TreeQuestion = Question & { localKey: string; skip?: boolean }

const tagsOf = (question: Question) => outcomesOf(question).flatMap(branch => branch.tag ? [branch.tag] : [])

/** Questions no answer leads to: the ones asked of every document. */
export function sourcesOf<Q extends TreeQuestion>(questions: Q[]): Q[] {
  const tags = new Set(questions.flatMap(tagsOf))
  return questions.filter(question => !question.when || !tags.has(question.when))
}

/** A question and every follow-up below it, nearest first. */
export function chainOf<Q extends TreeQuestion>(source: Q, questions: Q[]): Q[] {
  const chain = [source]
  for (let i = 0; i < chain.length; i++) {
    for (const tag of tagsOf(chain[i])) chain.push(...questions.filter(question => question.when === tag && !chain.includes(question)))
  }
  return chain
}

type Handlers = {
  onEdit: (localKey: string) => void
  onDelete: (localKey: string) => void
  onFollow: (tag: string) => void
  onToggle: (localKey: string, run: boolean) => void
  onAdd: () => void
}
type CardData = Handlers & {
  question: TreeQuestion
  dirty: boolean
  /** Whether the document under test would reach this question. */
  reached: boolean
  testing: boolean
  answers?: Record<string, number>
  /** Where the documents asked so far landed. */
  landed?: ReturnType<typeof landedOf>
}
type StartData = { documents?: number; scope: string; testing: boolean }
type CardNode = Node<CardData, 'question'>
type StartNode = Node<StartData, 'start'>
type AddNode = Node<Pick<Handlers, 'onAdd'>, 'add'>

const START = 'start'
const ADD = 'add'
const CARD_WIDTH = 380
const START_SIZE = { width: 196, height: 96 }
const ADD_HEIGHT = 44
const GAP_X = 76
const GAP_Y = 20
/** A card's height from its parts, for the first layout; the measured height replaces it once the card is drawn. */
const cardHeight = (question: Question) => {
  const lines = Math.max(1, Math.ceil((question.instructions || 'Write the question').length / 44))
  return 44 + lines * 20 + 32 + outcomesOf(question).length * 32 + 10
}

type Place = { x: number; y: number }

/**
 * Where everything sits, as an outline read left to right: documents enter at the top
 * left, the questions asked of every one of them stack beside the entry in the order
 * they were written, and a follow-up sits to the right of its parent, level with it. On
 * a narrow window the entry sits above the stack instead, so a card is as wide as the
 * window. `height` gives each card's height.
 */
function layout(questions: TreeQuestion[], height: (question: TreeQuestion) => number, narrow: boolean): { at: Map<string, Place>; width: number; height: number } {
  const at = new Map<string, Place>([[START, { x: 0, y: 0 }]])
  const roots = sourcesOf(questions)
  const rootKeys = new Set(roots.map(root => root.localKey))
  const follows = (question: TreeQuestion) => tagsOf(question).flatMap(tag => questions.filter(child => child.when === tag && !rootKeys.has(child.localKey)))
  let right = 0
  // Puts a question and everything below it, and says how tall that came to.
  const place = (question: TreeQuestion, x: number, y: number): number => {
    at.set(question.localKey, { x, y })
    right = Math.max(right, x + CARD_WIDTH)
    let below = y
    for (const child of follows(question)) if (!at.has(child.localKey)) below += place(child, x + CARD_WIDTH + GAP_X, below) + GAP_Y
    return Math.max(height(question), below - y - GAP_Y)
  }
  const x = narrow ? 0 : START_SIZE.width + GAP_X
  let y = narrow ? START_SIZE.height + 28 : 0
  // A question whose answer leads back to itself hangs off nothing, so it is laid out with the roots rather than lost.
  for (const question of [...roots, ...questions]) if (!at.has(question.localKey)) y += place(question, x, y) + GAP_Y
  at.set(ADD, { x, y })
  // A narrow window is fitted to one card's width; what hangs off to the right is panned to.
  return { at, width: narrow ? CARD_WIDTH : Math.max(right, x + CARD_WIDTH), height: y + ADD_HEIGHT }
}

const nodeTypes = { question: QuestionCard, start: StartCard, add: AddCard }

/** Edges turn square corners, so the ones leaving one place share a trunk instead of fanning out. */
const EDGE = { type: 'smoothstep', pathOptions: { borderRadius: 12 } } as const

const edgeStyle = (on: boolean, testing: boolean) => on ? { stroke: 'var(--flame)', strokeWidth: 2 } : testing ? { stroke: 'var(--input)', strokeWidth: 1.5, strokeDasharray: '4 5' } : { stroke: 'var(--stone)', strokeWidth: 1.5 }

/**
 * Every question on one canvas, read the way a document goes through them: in at the
 * entry, through each question asked of every document, and on to the follow-ups that
 * hang off an answer. It scrolls like a page and drags like a map; pinch to zoom.
 */
export function QuestionFlow({ questions, isDirty, answers, scores, documents, scope, children, ...handlers }: Handlers & {
  questions: TreeQuestion[]
  isDirty: (question: TreeQuestion) => boolean
  /** One document's answers, when one is under test: the path it takes is lit. */
  answers?: Record<string, number>
  /** The corpus's score facets, for how many documents gave each answer so far. */
  scores?: Record<string, number[]>
  /** How many documents the scope holds, and what the scope is called. */
  documents?: number
  scope: string
  children?: ReactNode
}) {
  const testing = Boolean(answers)
  const [theme] = useTheme()
  const narrow = useIsMobile()
  const { onEdit, onDelete, onFollow, onToggle, onAdd } = handlers
  const heights = useDrawnHeights()
  const shape = questions.map(q => `${q.localKey}|${q.when ?? ''}|${cardHeight(q)}|${tagsOf(q).join(',')}`).join(';')
  // The layout is redone only when the tree's shape or a card's size changes, not on every render.
  const placed = useMemo(() => layout(questions, question => heights.get(question.localKey) ?? cardHeight(question), narrow), [shape, heights, narrow])
  const { nodes, edges } = useMemo(() => {
    const at = (id: string) => placed.at.get(id) ?? { x: 0, y: 0 }
    const [from, to] = narrow ? ['down', 'top'] : ['right', 'left']
    const roots = sourcesOf(questions)
    const reached = new Map<string, boolean>(roots.map(root => [root.localKey, true]))
    const edges: BuiltInEdge[] = roots.map(root => ({ ...EDGE, id: `${START}>${root.localKey}`, source: START, sourceHandle: from, target: root.localKey, targetHandle: to, style: edgeStyle(testing && !root.skip, testing) }))
    // Parents before children, so a follow-up knows whether its parent was reached.
    for (const question of roots.flatMap(root => chainOf(root, questions))) {
      const lit = reached.get(question.localKey) ? answered(question, answers) : undefined
      for (const branch of outcomesOf(question)) {
        if (!branch.tag) continue
        for (const child of questions) {
          if (child.when !== branch.tag) continue
          const on = lit === branch.label
          reached.set(child.localKey, Boolean(reached.get(question.localKey) && on))
          edges.push({ ...EDGE, id: `${question.localKey}>${child.localKey}`, source: question.localKey, sourceHandle: branch.tag, target: child.localKey, targetHandle: 'left', style: edgeStyle(on, testing) })
        }
      }
    }
    edges.push({ ...EDGE, id: `${START}>${ADD}`, source: START, sourceHandle: from, target: ADD, targetHandle: to, style: { stroke: 'var(--input)', strokeWidth: 1.5, strokeDasharray: '3 5' } })
    const nodes: Array<CardNode | StartNode | AddNode> = [
      { id: START, type: 'start', position: at(START), data: { documents, scope, testing } },
      ...questions.map((question): CardNode => ({
        id: question.localKey, type: 'question', position: at(question.localKey),
        data: { question, dirty: isDirty(question), reached: reached.get(question.localKey) ?? false, testing, answers, landed: landedOf(question, scores), onEdit, onDelete, onFollow, onToggle, onAdd },
      })),
      { id: ADD, type: 'add', position: at(ADD), data: { onAdd } },
    ]
    return { nodes, edges }
  }, [questions, placed, narrow, isDirty, answers, testing, scores, documents, scope, onEdit, onDelete, onFollow, onToggle, onAdd])
  return <ReactFlow colorMode={theme} nodes={nodes} edges={edges} nodeTypes={nodeTypes} minZoom={0.2} maxZoom={1.75} panOnScroll
    nodesDraggable={false} nodesConnectable={false} elementsSelectable={false} onNodeClick={(_, node) => node.type === 'question' ? onEdit(node.id) : node.type === 'add' ? onAdd() : undefined} proOptions={{ hideAttribution: true }}>
    <Background variant={BackgroundVariant.Dots} gap={18} size={1.4} color="var(--dot)" bgColor="var(--canvas)" />
    <Controls showInteractive={false} position="bottom-left" className="max-md:!hidden" />
    <Frame signature={questions.map(question => question.localKey).join()} width={placed.width} height={placed.height} />
    {children}
  </ReactFlow>
}

/**
 * Each card's height as the browser drew it, so the layout follows how the text really
 * wrapped. A card moved by a new layout is measured again and reads as unmeasured for a
 * frame; the last height known is kept through that, or the layout would chase itself.
 */
function useDrawnHeights(): ReadonlyMap<string, number> {
  const drawn = useStore(store => { let out = ''; for (const [id, node] of store.nodeLookup) if (node.type === 'question' && node.measured.height) out += `${id}:${Math.round(node.measured.height)};`; return out })
  const [heights, setHeights] = useState<ReadonlyMap<string, number>>(new Map())
  useEffect(() => {
    const seen = drawn.split(';').filter(Boolean).map(pair => { const [id, height] = pair.split(':'); return [id, Number(height)] as const })
    setHeights(known => seen.some(([id, height]) => known.get(id) !== height) ? new Map([...known, ...seen]) : known)
  }, [drawn])
  return heights
}

/** The room the page's own panels take at the top and foot of the canvas. */
const ABOVE = 76
const BELOW = 84

/**
 * Puts the tree in view when the page opens and whenever its shape changes: at full size
 * if it fits, a little smaller if that is what it takes to fit its width, and never so
 * small it cannot be read. A tree that fits is centred; a taller one starts at its top,
 * under the page's panels, and scrolls.
 */
function Frame({ signature, width, height }: { signature: string; width: number; height: number }) {
  const { setViewport } = useReactFlow()
  const room = useStore(store => `${store.width}x${store.height}`)
  useEffect(() => {
    const [w, h] = room.split('x').map(Number)
    if (!w || !h) return
    const zoom = Math.max(0.7, Math.min(1, (w - 32) / width))
    const fits = height * zoom <= h - ABOVE - BELOW
    const frame = requestAnimationFrame(() => void setViewport({ x: Math.max(16, (w - width * zoom) / 2), y: fits ? ABOVE + (h - ABOVE - BELOW - height * zoom) / 2 : ABOVE, zoom }, { duration: 200 }))
    return () => cancelAnimationFrame(frame)
    // The measured height settles a frame after the shape changes; following it would move the page under the reader's hand.
  }, [signature, room, width, setViewport])
  return null
}

const HANDLE = '!size-1.5 !min-h-0 !min-w-0 !border-0'

/** Where every document comes in: the scope a run would cover, and how many documents that is. */
function StartCard({ data }: NodeProps<StartNode>) {
  return <div className="grid w-[196px] gap-0.5 rounded-2xl bg-foreground px-4 py-3.5 text-background shadow-[0_8px_22px_rgba(26,23,18,0.18)]">
    <span className="text-xs opacity-70">{data.testing ? 'The document under test' : 'Every document'}</span>
    <b className="text-2xl leading-8 font-semibold tracking-[-0.02em] tabular-nums">{data.testing ? '1' : data.documents != null ? number(data.documents) : '—'}</b>
    <span className="truncate text-xs opacity-70">{data.testing ? 'its path is lit' : data.scope}</span>
    <Handle type="source" id="right" position={Position.Right} isConnectable={false} className={`${HANDLE} !top-6 !bg-transparent`} />
    <Handle type="source" id="down" position={Position.Bottom} isConnectable={false} className={`${HANDLE} !left-6 !bg-transparent`} />
  </div>
}

/** The place a new question asked of every document would go. */
function AddCard(_: NodeProps<AddNode>) {
  return <div className="flex h-11 w-[380px] cursor-pointer items-center gap-2 rounded-xl border border-dashed border-input px-4 text-[13px] text-muted-foreground transition-colors hover:border-foreground/40 hover:bg-background hover:text-foreground">
    <Handle type="target" id="left" position={Position.Left} isConnectable={false} className={`${HANDLE} !bg-transparent`} />
    <Handle type="target" id="top" position={Position.Top} isConnectable={false} className={`${HANDLE} !left-6 !bg-transparent`} />
    <Plus className="size-4" />Ask every document something else
  </div>
}

const effect = { exclude: ['excluded', 'text-destructive'], tag: ['tagged', 'text-moss'], keep: ['', ''] } as const

/**
 * One question: whether the next run asks it, its name, the question, what its policy
 * does, and a line an answer. Each answer says how many documents gave it and what
 * happens to them; a follow-up leaves from the answer it is asked after.
 */
function QuestionCard({ data }: NodeProps<CardNode>) {
  const { question, dirty, reached, testing, answers, landed } = data
  const problem = questionProblem(question)
  const lit = reached ? answered(question, answers) : undefined
  const dim = (testing && !reached) || question.skip
  // Whether any answer does something: a question that only scores has no rule to show.
  const acts = outcomesOf(question).some(branch => branch.action !== 'keep')
  const ring = problem ? 'shadow-[0_0_0_1.5px_var(--destructive),0_4px_14px_rgba(26,23,18,0.06)]' : testing && reached ? 'shadow-[0_0_0_1.5px_var(--flame),0_4px_14px_rgba(26,23,18,0.08)]' : 'shadow-[0_0_0_1px_var(--rule),0_4px_14px_rgba(26,23,18,0.06)] hover:shadow-[0_0_0_1px_var(--input),0_6px_18px_rgba(26,23,18,0.09)]'
  return <div className={`group/card w-[380px] cursor-pointer rounded-xl bg-background pb-2.5 transition-shadow ${ring} ${dim ? 'opacity-50' : ''}`}>
    <Handle type="target" id="left" position={Position.Left} isConnectable={false} className={`${HANDLE} !top-[22px] !bg-transparent`} />
    <Handle type="target" id="top" position={Position.Top} isConnectable={false} className={`${HANDLE} !left-6 !bg-transparent`} />
    <div className="flex h-11 items-center gap-2.5 pr-2 pl-4">
      <button type="button" role="checkbox" aria-checked={!question.skip} aria-label={`Ask ${question.id} in the next run`} onClick={event => { event.stopPropagation(); data.onToggle(question.localKey, Boolean(question.skip)) }} className={`nodrag grid size-4 shrink-0 place-items-center rounded-[5px] ${question.skip ? 'shadow-[inset_0_0_0_1.5px_var(--input)]' : 'bg-foreground text-background'}`}>{!question.skip && <Check className="size-3" strokeWidth={3} />}</button>
      <span className="min-w-0 flex-1 truncate font-mono text-xs font-medium">{question.id}</span>
      <span className={`shrink-0 text-[11px] ${problem ? 'font-medium text-destructive' : dirty ? 'font-medium text-flame-ink' : 'text-muted-foreground'}`}>{problem ? 'needs fixing' : dirty ? 'unsaved' : `v${question.version}`}</span>
      <button type="button" aria-label={`Delete ${question.id}`} onClick={event => { event.stopPropagation(); data.onDelete(question.localKey) }} className="nodrag grid size-7 shrink-0 place-items-center rounded-md text-muted-foreground opacity-0 group-hover/card:opacity-100 hover:bg-destructive-soft hover:text-destructive focus-visible:opacity-100 max-md:opacity-100"><Trash2 className="size-3.5" /></button>
    </div>
    <p className={`px-4 text-sm leading-5 font-medium whitespace-pre-wrap ${question.instructions ? '' : 'text-muted-foreground'}`}>{question.instructions || 'Write the question'}</p>
    <p className="truncate px-4 pt-1 pb-2 text-xs leading-5 text-muted-foreground">{[landed ? `Asked of ${number(landed.asked)} so far` : 'Not asked yet', acts && question.review != null && `a person reviews from ${question.review.toFixed(2)}`, !acts && 'scores only'].filter(Boolean).join(' · ')}</p>
    {outcomesOf(question).map(branch => {
      const on = lit === branch.label
      const p = answers && reached ? probabilityOf(question, branch, answers) : undefined
      const count = landed?.by[branch.label]
      const [word, tone] = effect[branch.action]
      return <div key={branch.label} className={`group/row relative flex h-8 items-center gap-2.5 px-4 text-[13px] ${on ? 'bg-flame-soft font-medium' : ''}`}>
        <span className="min-w-0 flex-1 truncate" title={branch.label}>{branch.label}</span>
        {p != null
          ? <span className={`w-12 shrink-0 text-right text-xs tabular-nums ${on ? 'text-flame-ink' : 'text-muted-foreground'}`}>{Math.round(p * 100)}%</span>
          : landed && <>
            <span className="block h-1 w-8 shrink-0 overflow-hidden rounded-full bg-track"><i className="block h-full rounded-full bg-foreground/55" style={{ width: `${landed.asked ? (count ?? 0) / landed.asked * 100 : 0}%` }} /></span>
            <span className="w-12 shrink-0 text-right text-xs tabular-nums">{number(count ?? 0)}</span>
          </>}
        {/* What the policy does with the ones that gave this answer, and from what score: a rule, not a count. */}
        {acts && <span className={`w-[8.5rem] shrink-0 truncate text-xs ${tone}`}>{word && `→ ${word} from ${question.threshold.toFixed(2)}`}</span>}
        {branch.tag && <Handle type="source" id={branch.tag} position={Position.Right} isConnectable={false} className={`${HANDLE} !bg-transparent`} />}
        {branch.tag && <button type="button" aria-label={`Ask a follow-up of ${branch.label}`} title={`Ask a follow-up of ${branch.label}`} onClick={event => { event.stopPropagation(); data.onFollow(branch.tag!) }} className="nodrag absolute top-1/2 -right-3 z-10 grid size-6 -translate-y-1/2 place-items-center rounded-full bg-background text-muted-foreground opacity-0 shadow-[0_0_0_1px_var(--input)] group-hover/row:opacity-100 hover:text-foreground focus-visible:opacity-100 max-md:opacity-60"><Plus className="size-3.5" /></button>}
      </div>
    })}
  </div>
}
