import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { describe, expect, test } from 'vitest';
import * as helpersApi from '../src/helpers.ts';
import * as publicApi from '../src/index.ts';

// Agents and people copy from these files, so a dead link, a renamed import
// or an export nobody documents is a bug.
const root = join(import.meta.dirname, '..');
const docsDir = join(root, 'docs');

function markdownFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name.startsWith('_') || entry.name === 'vendor') return [];
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return markdownFiles(path);
    return /\.(?:md|txt)$/.test(entry.name) ? [path] : [];
  });
}

const read = (path: string) => readFileSync(path, 'utf8');
const files = [
  ...markdownFiles(docsDir),
  join(root, 'README.md'),
  join(root, 'example/README.md'),
];
const withoutCode = (text: string) => text.replace(/^```.*?^```/gms, '');

/** Heading anchors as kramdown writes them. */
function anchors(text: string): Set<string> {
  const headings = withoutCode(text).matchAll(/^#+\s+(.+)$/gm);
  return new Set(
    [...headings].map(([, heading]) =>
      heading!
        .replace(/\[(.*?)\]\(.*?\)/g, '$1')
        .toLowerCase()
        .replace(/[^\p{L}\p{N}_\- ]/gu, '')
        .trim()
        .replaceAll(' ', '-')
    )
  );
}

const normalizePath = (path: string) => path.replace(/\/$/, '') || '/';
const pages = new Map(
  markdownFiles(docsDir)
    .filter((file) => file.endsWith('.md'))
    .map((file) => {
      const text = read(file);
      const path = `/${relative(docsDir, file).replaceAll('\\', '/')}`
        .replace(/\.md$/, '')
        .replace(/index$/, '');
      const permalink = /^permalink:\s*(\S+)/m.exec(text)?.[1];
      return [normalizePath(permalink ?? path), anchors(text)] as const;
    })
);

function brokenSiteLink(link: string): string | undefined {
  const [path, anchor] = link.split('#') as [string, string | undefined];
  if (path === '/llms.txt') return undefined;
  const page = pages.get(normalizePath(path));
  if (!page) return `no page for ${link}`;
  return anchor && !page.has(anchor) ? `no heading for ${link}` : undefined;
}

describe.each(files.map((file) => [relative(root, file), file]))(
  '%s',
  (_name, file) => {
    const text = read(file);

    test('links to pages, headings and files that exist', () => {
      const site = [
        ...text.matchAll(
          /\{\{\s*'([^']+)'\s*\|\s*relative_url\s*\}\}(#[\w-]+)?/g
        ),
        ...text.matchAll(
          /https:\/\/leonardovida\.github\.io\/drizzle-duckdb(\/[^\s)>\]`"#]*)(#[\w-]+)?/g
        ),
      ].map(([, path, anchor]) => brokenSiteLink(`${path}${anchor ?? ''}`));

      const local = [...withoutCode(text).matchAll(/\]\(([^){\s]+)\)/g)]
        .map(([, link]) => link!)
        .filter((link) => !/^(?:https?:|mailto:)/.test(link))
        .map((link) => {
          const [path, anchor] = link.split('#') as [string, string?];
          if (!path) {
            return anchors(text).has(anchor!)
              ? undefined
              : `no heading ${link}`;
          }
          return statSync(join(dirname(file), path), { throwIfNoEntry: false })
            ? undefined
            : `no file ${link}`;
        });
      expect([...site, ...local].filter(Boolean)).toEqual([]);
    });

    test('imports names the package exports', () => {
      const missing: string[] = [];
      const imports = text.matchAll(
        /import\s+\{([^}]*)\}\s+from\s+'@duckdbfan\/drizzle-duckdb(\/helpers)?'/g
      );
      for (const [, names, helpers] of imports) {
        const api = helpers ? helpersApi : publicApi;
        for (const name of names!.replace(/\/\/.*$/gm, '').split(',')) {
          // Types leave no runtime value to check.
          if (!name.trim() || name.trim().startsWith('type ')) continue;
          const imported = name.trim().split(/\s+as\s+/)[0]!;
          if (!Object.hasOwn(api, imported)) missing.push(imported);
        }
      }
      expect(missing).toEqual([]);
    });
  }
);

test('every runtime export is documented', () => {
  const docs = files.map(read).join('\n');
  const undocumented = Object.keys(publicApi).filter(
    (name) => !new RegExp(`\\b${name}\\b`).test(docs)
  );
  expect(undocumented).toEqual([]);
});
