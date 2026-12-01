import { QueryClient } from '@tanstack/react-query'
import { createRouter } from '@tanstack/react-router'
import type { Account } from './api'
import { RouteError, RoutePending } from './feedback'
import { attachQueryPersistence } from './query-persist'
import { routeTree } from './routeTree.gen'

// A browser aborts a view transition when another navigation starts or the tab hides,
// and rejects its promises. Nothing here awaits them, so the rejections only reach the
// console as noise.
if (typeof document !== 'undefined' && document.startViewTransition) {
  const start = document.startViewTransition.bind(document)
  document.startViewTransition = ((...args: Parameters<typeof start>) => {
    const transition = start(...args)
    for (const promise of [transition.ready, transition.finished, transition.updateCallbackDone]) promise.catch(() => {})
    return transition
  }) as typeof document.startViewTransition
}

/**
 * Search params stay as the URL carries them. The default serializer rewrites them as JSON
 * and redirects to its rewrite, which corrupts a query somebody else signed: the
 * authorization request Better Auth sends to the sign-in and consent pages. Every page
 * coerces its own params, so strings are all they need; a repeated key is a list.
 */
type Search = Record<string, string | string[]>
function parseSearch(searchStr: string): Search {
  const search: Search = {}
  for (const [key, value] of new URLSearchParams(searchStr)) {
    const seen = search[key]
    search[key] = seen === undefined ? value : [seen, value].flat()
  }
  return search
}
function stringifySearch(search: Record<string, unknown>): string {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(search)) {
    for (const item of Array.isArray(value) ? value : [value]) if (item != null) params.append(key, String(item))
  }
  const searchStr = params.toString()
  return searchStr ? `?${searchStr}` : ''
}

export function getRouter() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: 30_000, retry: 1, refetchOnWindowFocus: false } } })
  if (typeof window !== 'undefined') {
    // Seed the account injected into the HTML shell by the gateway so `_workspace`'s
    // `beforeLoad` resolves synchronously with zero serial `/api/account` round-trip.
    const bootstrap = window as Window & { __CENTINEL_ACCOUNT__?: Account | null }
    if (bootstrap.__CENTINEL_ACCOUNT__ !== undefined) {
      queryClient.setQueryData(['account'], bootstrap.__CENTINEL_ACCOUNT__)
      delete bootstrap.__CENTINEL_ACCOUNT__
    }
    attachQueryPersistence(queryClient)
  }
  return createRouter({
    routeTree,
    basepath: '/web',
    parseSearch,
    stringifySearch,
    context: { queryClient },
    // Hovering or focusing a link runs its page's loader, so the data is usually there
    // by the click. The query cache decides what is fresh, not the router.
    defaultPreload: 'intent',
    defaultPreloadStaleTime: 30_000,
    defaultPreloadDelay: 150,
    // A wait under 300 ms shows nothing. Once a skeleton shows, it stays 200 ms, so it
    // never flashes.
    defaultPendingMs: 300,
    defaultPendingMinMs: 200,
    defaultPendingComponent: RoutePending,
    defaultErrorComponent: RouteError,
    // Pages slide the way history moves: forward deeper, back out. Not on first load,
    // and not in a hidden tab.
    defaultViewTransition: {
      types: ({ fromLocation, toLocation }) => {
        if (!fromLocation || document.visibilityState !== 'visible') return false
        // The documentation is text, not a place. It swaps without the slide.
        if ([fromLocation, toLocation].some(location => /^(\/web)?\/docs(\/|$)/.test(location.pathname))) return false
        const from = (fromLocation.state as { __TSR_index?: number }).__TSR_index ?? 0
        const to = (toLocation.state as { __TSR_index?: number }).__TSR_index ?? 0
        return [to < from ? 'back' : 'forward']
      },
    },
    scrollRestoration: true,
  })
}

declare module '@tanstack/react-router' {
  interface Register { router: ReturnType<typeof getRouter> }
}
