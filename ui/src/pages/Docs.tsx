import { useEffect, useMemo, useRef, useState } from "react";
import { Search } from "lucide-react";
import { manualPages, manualSections, slugOf } from "../docs/contents";
import { plainText, renderManualPage } from "../docs/markdown";

/** The manual, bundled with the console so it always matches the running release. */
const sources = import.meta.glob("../../../docs/manual/**/*.md", {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;

const sourceOf = (file: string) => sources[`../../../docs/manual/${file}`] ?? "";

function slugFromPath(): string {
  return decodeURIComponent(location.pathname.replace(/^\/app\/docs\/?/, "").replace(/\/$/, ""));
}

function fileOf(slug: string): string {
  return manualPages.find((page) => slugOf(page.file) === slug)?.file ?? "index.md";
}

/** Draws the Mermaid diagrams of the page; the library is loaded only when a page has one. */
async function drawDiagrams(root: HTMLElement, signal: { cancelled: boolean }) {
  const blocks = [...root.querySelectorAll<HTMLElement>(".docs-diagram[data-diagram]")];
  if (!blocks.length) return;
  const mermaid = (await import("mermaid")).default;
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: "strict",
    theme: "neutral",
    fontFamily: "IBM Plex Sans, ui-sans-serif, system-ui, sans-serif",
  });
  for (const [index, block] of blocks.entries()) {
    if (signal.cancelled) return;
    try {
      const { svg } = await mermaid.render(
        `docs-diagram-${Date.now()}-${index}`,
        block.dataset.diagram!,
      );
      if (!signal.cancelled) block.innerHTML = svg;
    } catch {
      block.classList.add("docs-diagram-failed");
    }
  }
}

export function DocsPage() {
  const [slug, setSlug] = useState(slugFromPath);
  const [query, setQuery] = useState("");
  const article = useRef<HTMLElement>(null);
  const file = fileOf(slug);
  const page = useMemo(() => renderManualPage(file, sourceOf(file)), [file]);
  const title = manualPages.find((entry) => entry.file === file)?.title ?? "Manual";

  const results = useMemo(() => {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) return [];
    return manualPages
      .map((entry) => {
        const text = plainText(sourceOf(entry.file));
        const lower = text.toLowerCase();
        if (
          !words.every((word) => lower.includes(word) || entry.title.toLowerCase().includes(word))
        )
          return undefined;
        const at = Math.max(0, lower.indexOf(words[0]) - 60);
        return { ...entry, snippet: `${at ? "…" : ""}${text.slice(at, at + 160)}…` };
      })
      .filter((entry) => entry !== undefined);
  }, [query]);

  useEffect(() => {
    const onPop = () => setSlug(slugFromPath());
    addEventListener("popstate", onPop);
    return () => removeEventListener("popstate", onPop);
  }, []);

  useEffect(() => {
    const signal = { cancelled: false };
    if (article.current) void drawDiagrams(article.current, signal);
    const id = location.hash.slice(1);
    if (id) document.getElementById(decodeURIComponent(id))?.scrollIntoView();
    else scrollTo({ top: 0 });
    return () => {
      signal.cancelled = true;
    };
  }, [page]);

  function open(href: string) {
    const url = new URL(href, location.href);
    history.pushState(null, "", url.pathname + url.hash);
    setQuery("");
    const next = slugFromPath();
    if (next === slug && url.hash) document.getElementById(url.hash.slice(1))?.scrollIntoView();
    setSlug(next);
  }

  function follow(event: React.MouseEvent) {
    const link = (event.target as HTMLElement).closest("a");
    if (!link || link.dataset.internal !== "true" || event.metaKey || event.ctrlKey) return;
    event.preventDefault();
    const href = link.getAttribute("href")!;
    if (href.startsWith("#")) {
      history.replaceState(null, "", href);
      document.getElementById(href.slice(1))?.scrollIntoView();
    } else open(href);
  }

  return (
    <div className="docs">
      <nav className="docs-nav" aria-label="Manual">
        <label className="docs-search">
          <Search size={16} strokeWidth={1.8} aria-hidden="true" />
          <span className="visually-hidden">Search the manual</span>
          <input
            type="search"
            placeholder="Search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>
        {manualSections.map((section) => (
          <div key={section.title} className="docs-nav-section">
            <p className="nav-caption">{section.title}</p>
            {section.pages.map((entry) => (
              <a
                key={entry.file}
                href={`/app/docs/${slugOf(entry.file)}`}
                className={entry.file === file ? "docs-nav-item active" : "docs-nav-item"}
                aria-current={entry.file === file ? "page" : undefined}
                onClick={(event) => {
                  event.preventDefault();
                  open(`/app/docs/${slugOf(entry.file)}`);
                }}
              >
                {entry.title}
              </a>
            ))}
          </div>
        ))}
      </nav>

      {query ? (
        <section className="docs-results" aria-live="polite">
          <h1>Search</h1>
          {results.length ? (
            results.map((entry) => (
              <a
                key={entry.file}
                href={`/app/docs/${slugOf(entry.file)}`}
                className="docs-result"
                onClick={(event) => {
                  event.preventDefault();
                  open(`/app/docs/${slugOf(entry.file)}`);
                }}
              >
                <strong>{entry.title}</strong>
                <span>{entry.snippet}</span>
              </a>
            ))
          ) : (
            <p>Nothing in the manual matches “{query}”.</p>
          )}
        </section>
      ) : (
        <article
          ref={article}
          className="docs-article"
          aria-label={title}
          onClick={follow}
          // The manual's own Markdown from the repository, rendered at build time of the console.
          dangerouslySetInnerHTML={{ __html: page.html }}
        />
      )}

      {!query && page.headings.length > 1 && (
        <aside className="docs-outline" aria-label="On this page">
          <p className="nav-caption">On this page</p>
          {page.headings.map((heading) => (
            <a
              key={heading.id}
              href={`#${heading.id}`}
              className={heading.depth === 3 ? "docs-outline-item nested" : "docs-outline-item"}
              onClick={(event) => {
                event.preventDefault();
                history.replaceState(null, "", `#${heading.id}`);
                document.getElementById(heading.id)?.scrollIntoView({ behavior: "smooth" });
              }}
            >
              {heading.text}
            </a>
          ))}
        </aside>
      )}
    </div>
  );
}
