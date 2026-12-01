import { keepPreviousData, queryOptions, skipToken } from '@tanstack/react-query'
import { api, corpusParams, type CollectionHistoryFilters, type CorpusFilters, type DocumentIdentity, type GraphFilter, type JobState, type ResultOutcome, type RolodexFilter, type RunDetailQuery } from './api'

/**
 * Every read the workspace makes, one builder each. A route's loader warms the cache
 * with the same options its component reads, so a page arrives with its data. Keys keep
 * one prefix per kind (`corpus`, `runs`, `run`, …) for invalidation to aim at.
 */
export const queries = {
  schedules: () => queryOptions({ queryKey: ['schedules'], queryFn: api.schedules, refetchInterval: query => query.state.data?.running ? 3000 : 60_000 }),
  /** Who is signed in. Re-read every 30 s (and on tab focus) while someone is, so a revocation lands promptly. */
  account: () => queryOptions({ queryKey: ['account'], queryFn: api.account, retry: false, refetchOnWindowFocus: true, refetchInterval: query => query.state.data ? 30_000 : false }),
  users: () => queryOptions({ queryKey: ['users'], queryFn: api.users, refetchInterval: 15_000 }),
  system: () => queryOptions({ queryKey: ['system'], queryFn: api.system, staleTime: 60_000 }),
  counts: () => queryOptions({ queryKey: ['counts'], queryFn: api.counts, staleTime: 15_000, refetchInterval: query => (query.state.data?.running_runs ?? 0) > 0 ? 5_000 : 30_000 }),
  systemHealth: () => queryOptions({ queryKey: ['system-health'], queryFn: api.systemHealth, staleTime: 30_000, refetchInterval: 60_000 }),
  ops: () => queryOptions({ queryKey: ['ops'], queryFn: api.ops, staleTime: Infinity }),
  questions: () => queryOptions({ queryKey: ['questions'], queryFn: api.questions }),
  presets: () => queryOptions({ queryKey: ['presets'], queryFn: api.presets, staleTime: Infinity }),
  evaluation: () => queryOptions({ queryKey: ['evaluation'], queryFn: api.evaluation }),
  /**
   * Every job. Written only by `useJobEvents`, from the stream's own snapshot and then its
   * events: a separate read could land after newer events and put the jobs back in time.
   */
  jobs: () => queryOptions<JobState[]>({ queryKey: ['jobs'], queryFn: skipToken, staleTime: Infinity }),

  /** A page of the corpus, as the filters and page ask for it. */
  corpus: (filters: Partial<CorpusFilters>, page = 1, pageSize = 25) => {
    const params = corpusParams({ ...noFilters, ...filters }, page, pageSize)
    return queryOptions({ queryKey: ['corpus', params.toString()], queryFn: () => api.corpus(params), placeholderData: keepPreviousData })
  },

  collectionHistory: ({ source, schedule, outcome, page }: CollectionHistoryFilters) => queryOptions({
    queryKey: ['collection-history', { source, schedule, outcome, page }], queryFn: () => api.collectionHistory({ source, schedule, outcome, page }),
    // CLI and scheduled collections can change the journal without a browser action.
    placeholderData: keepPreviousData, refetchInterval: query => query.state.data?.running ? 5000 : 30_000,
  }),
  collectionAttempt: (id: string) => queryOptions({
    queryKey: ['collection-history', 'attempt', id], queryFn: () => api.collectionAttempt(id), enabled: Boolean(id),
  }),

  /** A page of the run ledger. Polls while one of its runs is scoring. */
  runs: (page: number, pageSize = 25) => queryOptions({
    queryKey: ['runs', page, pageSize],
    queryFn: () => api.runs(page, pageSize),
    staleTime: 5_000,
    refetchInterval: query => query.state.data?.runs.some(run => run.status === 'running') ? 2000 : false,
  }),

  /** One run as a view asks for it. Polls every `every` ms while it is scoring. */
  run: (id: string, view: Partial<RunDetailQuery>, every = 1000) => queryOptions({
    queryKey: ['run', id, view],
    queryFn: () => api.runDetail(id, view),
    enabled: Boolean(id),
    staleTime: 5_000,
    placeholderData: keepPreviousData,
    refetchInterval: query => query.state.data?.status === 'running' ? every : false,
  }),

  /** A document's extracted text. One key per identity, whoever asks. */
  read: (doc: DocumentIdentity) => queryOptions({
    queryKey: ['read', doc.source, doc.resource, doc.derived_sha],
    queryFn: () => api.read(doc),
    staleTime: Infinity,
  }),

  /** The price list. It changes with a release, not while the page is open. */
  prices: () => queryOptions({ queryKey: ['prices'], queryFn: api.prices, staleTime: Infinity }),

  /** Spend since the start of a window. The window moves with the clock, so it refreshes. */
  spend: (since: string) => queryOptions({
    queryKey: ['spend', since],
    queryFn: () => api.spend(since),
    placeholderData: keepPreviousData,
    refetchInterval: 60_000,
  }),

  /** What a classify run over a scope would send. The corpus changes under it, so it is short-lived. */
  plan: (plan: Parameters<typeof api.classifyPlan>[0]) => queryOptions({
    queryKey: ['classify-plan', plan],
    queryFn: () => api.classifyPlan(plan),
    staleTime: 10_000,
    placeholderData: keepPreviousData,
  }),

  /** Which host each source collects from, for its icon. A source's host does not change; a new source is picked up within the stale time. */
  sourceHosts: () => queryOptions({ queryKey: ['source-hosts'], queryFn: api.sourceHosts, staleTime: 10 * 60_000 }),

  /** Every source, and the run holding the lane. Re-read while a run holds it, so a row's state follows. */
  sources: () => queryOptions({
    queryKey: ['sources'],
    queryFn: api.sources,
    refetchInterval: query => query.state.data?.running ? 3000 : 60_000,
  }),

  /** One source: its definition, what its log says, its runs. Faster while a run holds the lane. */
  source: (id: string) => queryOptions({
    queryKey: ['source', id],
    queryFn: () => api.source(id),
    refetchInterval: query => query.state.data?.running ? 3000 : 60_000,
  }),

  /** A source's off-host links. Reading them can take seconds on a large source, so they are asked once. */
  sourceCrumbs: (id: string) => queryOptions({ queryKey: ['source-crumbs', id], queryFn: () => api.sourceCrumbs(id), staleTime: 5 * 60_000 }),

  vectorReport: (id: string) => queryOptions({
    queryKey: ['vector-report', id], queryFn: () => api.vectorReport(id), enabled: Boolean(id),
    staleTime: Infinity, retry: false,
    refetchInterval: query => query.state.data?.report === null ? 1000 : false,
  }),

  /** What an investigation found. One never changes once filed. */
  investigation: (id: string) => queryOptions({ queryKey: ['investigation', id], queryFn: () => api.investigation(id), staleTime: Infinity, retry: false }),

  /**
   * The graph under a filter. The server answers from one fold per ledger, so asking
   * again on every filter change is cheap; the previous view stays up while it does.
   */
  graph: (filter: GraphFilter) => queryOptions({
    queryKey: ['graph', filter.min_pages, filter.hide_refused],
    queryFn: () => api.graph(filter),
    placeholderData: keepPreviousData,
    staleTime: 60_000,
  }),

  /** One host's card. Read from the ledgers on each open, so a refusal shows at once. */
  rolodex: (filter: RolodexFilter) => queryOptions({ queryKey: ['rolodex', filter.name, filter.source], queryFn: () => api.rolodex(filter), placeholderData: keepPreviousData }),
  rolodexPerson: (name: string) => queryOptions({ queryKey: ['rolodex-person', name], queryFn: () => api.rolodexPerson(name) }),
  graphHost: (host: string) => queryOptions({ queryKey: ['graph-host', host], queryFn: () => api.graphHost(host), staleTime: 60_000 }),

  reviewQueue: (pageSize: number) => queryOptions({
    queryKey: ['review-queue', pageSize],
    queryFn: () => api.reviewQueue({ page_size: pageSize }),
    staleTime: Infinity,
  }),
}

/** The view a run's page opens on: its first hundred results under an outcome, by decision. */
export const startView = (outcome: string): RunDetailQuery => ({ page: 1, page_size: 100, outcome: outcome as ResultOutcome, sort: 'decision', direction: '' })

const noFilters: CorpusFilters = { search: '', address: '', source: '', usage: 'all', classifier: '', min_score: '', max_score: '' }
