import type { QueryClient, QueryKey } from '@tanstack/react-query'
import type { Account } from './api'

const DB_NAME = 'centinel-query-cache'
const STORE_NAME = 'entries'
const DB_VERSION = 2
const MAX_AGE_MS = 24 * 60 * 60 * 1000
const MAX_READ_ENTRIES = 20

type PersistedEntry = {
  id: string
  accountId: string
  queryKey: QueryKey
  data: unknown
  dataUpdatedAt: number
}

function isPersistable(queryKey: QueryKey): boolean {
  const prefix = queryKey[0]
  if (prefix === 'counts' || prefix === 'questions' || prefix === 'source-hosts' || prefix === 'system') return true
  if (prefix === 'corpus' && queryKey[1] === 'page=1&page_size=1&usage=all') return true
  if (prefix === 'read') return true
  return false
}

function openDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null)
  return new Promise(resolve => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION)
      req.onupgradeneeded = () => {
        const db = req.result
        if (db.objectStoreNames.contains(STORE_NAME)) {
          db.deleteObjectStore(STORE_NAME)
        }
        db.createObjectStore(STORE_NAME, { keyPath: 'id' })
      }
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => resolve(null)
    } catch {
      resolve(null)
    }
  })
}

let activeTimer: ReturnType<typeof setTimeout> | null = null
let clearGeneration = 0
const pendingEntries = new Map<string, PersistedEntry>()

function currentAccountId(queryClient: QueryClient): string | null {
  const account = queryClient.getQueryData<Account | null>(['account'])
  return account?.access === 'approved' ? account.id : null
}

/**
 * Hydrates safe, read-only queries from IndexedDB scoped strictly to the signed-in account
 * id so hard reloads paint immediately from last-known data while TanStack Query
 * revalidates stale entries in the background — and another user signing in never sees
 * previous account data.
 */
export function attachQueryPersistence(queryClient: QueryClient): void {
  if (typeof window === 'undefined' || typeof indexedDB === 'undefined') return

  const dbPromise = openDb()
  let hydratedFor: string | null = null

  const hydrateForAccount = (accountId: string) => {
    if (hydratedFor === accountId) return
    hydratedFor = accountId
    const gen = clearGeneration
    void dbPromise.then(db => {
      if (!db || gen !== clearGeneration) return
      try {
        const tx = db.transaction(STORE_NAME, 'readwrite')
        const store = tx.objectStore(STORE_NAME)
        const req = store.getAll()
        req.onsuccess = () => {
          if (gen !== clearGeneration) return
          const now = Date.now()
          const entries = (req.result as PersistedEntry[] | undefined) ?? []
          for (const entry of entries) {
            if (!entry || entry.accountId !== accountId || now - entry.dataUpdatedAt > MAX_AGE_MS) {
              if (entry?.id) store.delete(entry.id)
              continue
            }
            const existing = queryClient.getQueryState(entry.queryKey)
            if (existing?.dataUpdatedAt && existing.dataUpdatedAt >= entry.dataUpdatedAt) continue
            queryClient.setQueryData(entry.queryKey, entry.data, { updatedAt: entry.dataUpdatedAt })
          }
        }
      } catch {
        // Ignore storage errors (private browsing / quota).
      }
    })
  }

  // Hydrate immediately if the gateway already seeded `['account']` in the shell.
  const initialAccount = currentAccountId(queryClient)
  if (initialAccount) hydrateForAccount(initialAccount)

  const flush = (gen: number) => {
    activeTimer = null
    if (gen !== clearGeneration || !pendingEntries.size) {
      pendingEntries.clear()
      return
    }
    const batch = Array.from(pendingEntries.values())
    pendingEntries.clear()
    void dbPromise.then(db => {
      if (!db || gen !== clearGeneration) return
      try {
        const tx = db.transaction(STORE_NAME, 'readwrite')
        const store = tx.objectStore(STORE_NAME)
        let wroteRead = false
        for (const item of batch) {
          if (item.queryKey[0] === 'read') wroteRead = true
          store.put(item)
        }
        if (wroteRead) {
          const allReq = store.getAll()
          allReq.onsuccess = () => {
            if (gen !== clearGeneration) return
            const reads = ((allReq.result as PersistedEntry[]) ?? [])
              .filter(e => e.queryKey[0] === 'read')
              .sort((a, b) => b.dataUpdatedAt - a.dataUpdatedAt)
            for (const stale of reads.slice(MAX_READ_ENTRIES)) {
              store.delete(stale.id)
            }
          }
        }
      } catch {
        // Ignore quota/storage errors.
      }
    })
  }

  queryClient.getQueryCache().subscribe(event => {
    if (event.type !== 'updated' || event.action.type !== 'success') return
    const { query } = event
    if (query.queryKey[0] === 'account') {
      const accountId = currentAccountId(queryClient)
      if (accountId) hydrateForAccount(accountId)
      else void clearPersistedQueryCache()
      return
    }
    if (!isPersistable(query.queryKey) || query.state.data === undefined) return
    const accountId = currentAccountId(queryClient)
    if (!accountId) return
    const key = `${accountId}:${query.queryHash}`
    pendingEntries.set(key, {
      id: key,
      accountId,
      queryKey: query.queryKey,
      data: query.state.data,
      dataUpdatedAt: query.state.dataUpdatedAt || Date.now(),
    })
    if (activeTimer === null) {
      const gen = clearGeneration
      activeTimer = setTimeout(() => flush(gen), 500)
    }
  })
}

/** Cancels any pending write and clears persisted query data so no account data lingers. */
export async function clearPersistedQueryCache(): Promise<void> {
  clearGeneration++
  if (activeTimer !== null) {
    clearTimeout(activeTimer)
    activeTimer = null
  }
  pendingEntries.clear()
  const db = await openDb()
  if (!db) return
  await new Promise<void>(resolve => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite')
      tx.objectStore(STORE_NAME).clear()
      tx.oncomplete = () => { db.close(); resolve() }
      tx.onerror = () => { db.close(); resolve() }
    } catch {
      db.close()
      resolve()
    }
  })
}
