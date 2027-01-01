import { expect, test } from '@playwright/test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { enginePages, registerEngine } from '../../../dist/engine/project.mjs';
import { renderPage } from '../../../dist/engine/render.mjs';

test('punctuation stays with inline math across widths and keeps its exact source', async ({ page }) => {
  const root = await mkdtemp(join(tmpdir(), 'math-punctuation-'));
  const source = [
    '# Math punctuation', '',
    'The argument constrains a value here ($Q_\\beta$), like time reversal.', '',
    'The argument constrains a value here ($Q_\\beta + Q_\\gamma + Q_\\delta + Q_\\epsilon + Q_\\eta + Q_\\theta + Q_\\iota$), like time reversal.', '',
  ].join('\n');
  try {
    await writeFile(join(root, 'index.md'), source);
    const url = pathToFileURL(root + '/');
    const engine = registerEngine({ root: url, srcDir: url, cacheDir: new URL('.astro/', url), base: '/', trailingSlash: 'always' },
      { myst: { source: url }, execution: { skip: true } }, undefined);
    const [{ page: document }] = await enginePages(engine);
    const { html } = await renderPage(document, { root, interactive: false });

    await page.goto('authoring/');
    await page.waitForFunction(() => window.mystSourceMap);
    const checks = await page.evaluate(async html => {
      const fixture = document.createElement('div');
      fixture.innerHTML = html;
      document.querySelector('.sl-markdown-content')!.append(fixture);
      await document.fonts.ready;

      const paragraphs = [...fixture.querySelectorAll('p')];
      return paragraphs.map(paragraph => {
        const group = paragraph.querySelector('.math-with-punctuation')!;
        const [open, math, close] = [...group.children];
        const segments = [...math.querySelectorAll('.katex-html > .katex-base')];
        const nextText = group.nextElementSibling!;
        let splitEdges = 0, wrappedFormulas = 0;
        const top = (element: Element) => element.getBoundingClientRect().top;
        for (let width = 150; width <= 420; width++) {
          paragraph.style.width = `${width}px`;
          const first = top(segments[0]), last = top(segments[segments.length - 1]);
          if (Math.abs(top(open) - first) > 12 || Math.abs(top(close) - last) > 12) splitEdges++;
          if (Math.abs(first - last) > 12) wrappedFormulas++;
        }
        const selection = (element: Element) => {
          const range = document.createRange();
          range.selectNodeContents(element);
          return window.mystSourceMap.resolve(range);
        };
        return {
          splitEdges, wrappedFormulas,
          mathML: math.querySelectorAll('math').length,
          markers: [open, close, nextText].map(selection),
        };
      });
    }, html);

    expect(checks).toHaveLength(2);
    expect(checks[1].wrappedFormulas).toBeGreaterThan(0);
    for (const [index, { splitEdges, mathML, markers }] of checks.entries()) {
      expect(splitEdges).toBe(0);
      expect(mathML).toBe(1);
      expect(markers.map(marker => marker.text)).toEqual(['(', '),', ' like time reversal.']);
      for (const marker of markers) {
        expect(marker.complete).toBe(true);
        expect(marker.ranges).toHaveLength(1);
        const origin = marker.ranges[0]?.origin;
        expect(origin?.kind).toBe('exact');
        expect(origin?.position?.start.line).toBe(3 + 2 * index);
        expect(source.slice(origin?.start, origin?.end)).toBe(marker.text);
      }
      expect(markers[1].ranges[0].origin?.end).toBe(markers[2].ranges[0].origin?.start);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
