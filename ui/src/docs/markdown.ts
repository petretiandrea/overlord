import { Marked, type Tokens } from "marked";

/** GitHub's heading anchors, so links written for GitHub work in the console too. */
export function headingSlug(text: string): string {
  return text
    .toLowerCase()
    .replace(/<[^>]+>/g, "")
    .replace(/[`*~[\]()]/g, "")
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .trim()
    .replace(/\s/g, "-");
}

const repository = "https://github.com/petretiandrea/overlord/blob/main/";

/**
 * Where a link of `page` (a path under docs/manual) goes in the console: another page of the manual stays in
 * the console, a file of the repository opens on GitHub, anything absolute is left alone.
 */
export function resolveLink(page: string, href: string): { href: string; internal: boolean } {
  if (/^[a-z]+:/i.test(href) || href.startsWith("/")) return { href, internal: false };
  if (href.startsWith("#")) return { href, internal: true };
  const [path, hash] = href.split("#");
  const parts = ["docs", "manual", ...page.split("/").slice(0, -1)];
  for (const part of path.split("/")) {
    if (part === "..") parts.pop();
    else if (part && part !== ".") parts.push(part);
  }
  const target = parts.join("/");
  const anchor = hash ? `#${hash}` : "";
  if (target.startsWith("docs/manual/") && target.endsWith(".md"))
    return {
      href: `/app/docs/${target
        .slice("docs/manual/".length)
        .replace(/\.md$/, "")
        .replace(/^index$/, "")}${anchor}`,
      internal: true,
    };
  return { href: `${repository}${target}${anchor}`, internal: false };
}

export interface RenderedPage {
  html: string;
  headings: { depth: number; text: string; id: string }[];
  hasDiagrams: boolean;
}

const escape = (text: string) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

/** The manual's own Markdown to HTML. Content comes from the repository, not from users. */
export function renderManualPage(page: string, source: string): RenderedPage {
  const headings: RenderedPage["headings"] = [];
  let hasDiagrams = false;
  const marked = new Marked({ gfm: true });
  marked.use({
    renderer: {
      heading(
        this: { parser: { parseInline(tokens: Tokens.Generic[]): string } },
        token: Tokens.Heading,
      ) {
        const id = headingSlug(token.text);
        if (token.depth > 1 && token.depth < 4)
          headings.push({ depth: token.depth, text: token.text.replace(/`/g, ""), id });
        const inner = this.parser.parseInline(token.tokens);
        return `<h${token.depth} id="${id}"><a class="docs-anchor" href="#${id}" aria-hidden="true" tabindex="-1">#</a>${inner}</h${token.depth}>\n`;
      },
      code(token: Tokens.Code) {
        if (token.lang === "mermaid") {
          hasDiagrams = true;
          return `<div class="docs-diagram" data-diagram="${escape(token.text)}"><pre>${escape(token.text)}</pre></div>\n`;
        }
        return `<pre class="docs-code"><code>${escape(token.text)}</code></pre>\n`;
      },
      link(
        this: { parser: { parseInline(tokens: Tokens.Generic[]): string } },
        token: Tokens.Link,
      ) {
        const { href, internal } = resolveLink(page, token.href);
        const inner = this.parser.parseInline(token.tokens);
        return internal
          ? `<a href="${escape(href)}" data-internal="true">${inner}</a>`
          : `<a href="${escape(href)}" target="_blank" rel="noreferrer">${inner}</a>`;
      },
      table(
        this: { parser: { parseInline(tokens: Tokens.Generic[]): string } },
        token: Tokens.Table,
      ) {
        const cells = (row: Tokens.TableCell[], tag: string) =>
          row.map((cell) => `<${tag}>${this.parser.parseInline(cell.tokens)}</${tag}>`).join("");
        return `<div class="docs-table"><table><thead><tr>${cells(token.header, "th")}</tr></thead><tbody>${token.rows
          .map((row) => `<tr>${cells(row, "td")}</tr>`)
          .join("")}</tbody></table></div>\n`;
      },
    },
  });
  const html = marked.parse(source.replace(/\r\n/g, "\n"), { async: false });
  return { html, headings, hasDiagrams };
}

/** Plain text of a page, for search. */
export const plainText = (source: string) =>
  source
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/[#*`|>[\]()_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
