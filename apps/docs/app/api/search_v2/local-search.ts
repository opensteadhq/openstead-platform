import { readdir, readFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
type Page = {
  slug: string
  page_title: string
  heading: string
  heading_level: number
  heading_path: string[]
  excerpt: string
  content: string
}
let cached: Promise<Page[]> | undefined
async function index() {
  const root = join(process.cwd(), 'content', 'guides'),
    pages: Page[] = []
  async function walk(dir: string) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) await walk(path)
      else if (entry.name.endsWith('.mdx')) {
        const content = await readFile(path, 'utf8'),
          title =
            content.match(/^title:\s*['"]?(.+?)['"]?\s*$/m)?.[1] ?? entry.name.replace(/\.mdx$/, '')
        pages.push({
          slug:
            'guides/' +
            relative(root, path)
              .replace(/\.mdx$/, '')
              .replaceAll('\\', '/'),
          page_title: title,
          heading: title,
          heading_level: 1,
          heading_path: [title],
          excerpt: content
            .replace(/^---[\s\S]*?---/, '')
            .replace(/<[^>]*>/g, '')
            .replace(/\s+/g, ' ')
            .slice(0, 350),
          content,
        })
      }
    }
  }
  await walk(root)
  return pages
}
export async function localDocsSearch(query: string, limit: number, content = false) {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean)
  const pages = await (cached ??= index().catch((e) => {
    cached = undefined
    throw e
  }))
  return pages
    .map((page) => ({
      page,
      score: terms.reduce(
        (score, term) =>
          score +
          (page.page_title.toLowerCase().includes(term) ? 10 : 0) +
          (page.content.toLowerCase().includes(term) ? 1 : 0),
        0
      ),
    }))
    .filter((row) =>
      terms.every(
        (term) =>
          row.page.content.toLowerCase().includes(term) ||
          row.page.page_title.toLowerCase().includes(term)
      )
    )
    .sort((a, b) => b.score - a.score || a.page.slug.localeCompare(b.page.slug))
    .slice(0, limit)
    .map(({ page, score }) => ({ ...page, content: content ? page.content : undefined, score }))
}
