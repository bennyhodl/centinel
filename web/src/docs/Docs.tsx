import React, { useEffect } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Link, useLocation, useParams } from '@tanstack/react-router'
import { ChevronDown } from 'lucide-react'
import Markdown from 'react-markdown'
import rehypeSlug from 'rehype-slug'
import remarkGfm from 'remark-gfm'
import { assetUrl, hasSource, loadSource, pageAt, parts, resolveLink } from './book'

/** The documentation, read from the Markdown the web app bundles one chapter at a time. */
export function Docs() {
  const slug = useParams({ strict: false })._splat ?? ''
  const hash = useLocation({ select: location => location.hash })
  const page = pageAt(slug)
  const exists = Boolean(page && hasSource(page.path))
  const { data: source } = useQuery({
    queryKey: ['docs-chapter', page?.path],
    queryFn: () => (page ? loadSource(page.path) : undefined),
    enabled: exists,
    staleTime: Infinity,
  })

  // A new page starts at the top. An anchor scrolls to its heading once the page is drawn.
  useEffect(() => {
    const target = hash ? document.getElementById(hash.slice(1)) : null
    if (target) target.scrollIntoView()
    else window.scrollTo(0, 0)
  }, [slug, hash, source])

  const chapters = parts.map((part, index) => <section key={index}>
    {part.title && <h2>{part.title}</h2>}
    <ul>{part.pages.map(item => <li key={item.slug}><Link to="/docs/$" params={{ _splat: item.slug }} activeOptions={{ exact: true }}>{item.title}</Link></li>)}</ul>
  </section>)
  return <div className="docs">
    {/* Beside the page on a desk. On a narrow screen the chapters fold away under the page's name, so the page comes first. */}
    <aside className="docs-nav docs-beside" aria-label="Documentation pages">{chapters}</aside>
    <details key={slug} className="docs-contents">
      <summary><span>{page?.title ?? 'Documentation'}</span><ChevronDown className="size-4" /></summary>
      <nav className="docs-nav" aria-label="Documentation pages">{chapters}</nav>
    </details>
    <article className="docs-article">
      {page && exists
        ? source
          ? <Markdown remarkPlugins={[remarkGfm]} rehypePlugins={[rehypeSlug]} components={{
              a: ({ href = '', children }) => <DocLink from={page.path} href={href}>{children}</DocLink>,
              img: ({ src = '', alt }) => <img src={assetUrl(page.path, src) ?? src} alt={alt} />,
            }}>{source}</Markdown>
          : null
        : <p className="docs-missing">No documentation page is called “{slug}”. <Link to="/docs/$" params={{ _splat: '' }}>Start at the beginning</Link>.</p>}
    </article>
  </div>
}

/** A link between book pages is a route, so the app's navigation carries it. Anything else is a plain link. */
function DocLink({ from, href, children }: { from: string; href: string; children: React.ReactNode }) {
  const target = resolveLink(from, href)
  if (!target) return <a href={href} target="_blank" rel="noreferrer">{children}</a>
  return <Link to="/docs/$" params={{ _splat: target.slug }} hash={target.hash.slice(1) || undefined}>{children}</Link>
}
