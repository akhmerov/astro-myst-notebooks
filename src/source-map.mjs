import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { relative, resolve } from 'node:path';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfm } from 'micromark-extension-gfm';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { math } from 'micromark-extension-math';
import { mathFromMarkdown } from 'mdast-util-math';
import { createTokenizer, tokensToMyst } from 'myst-parser';
import { inlineMathSimplificationTransform } from 'myst-transforms';
import { visit } from 'unist-util-visit';

const revisions = new Map();
function revision(root) {
  if (!revisions.has(root)) {
    try { revisions.set(root, execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()); }
    catch { revisions.set(root, null); }
  }
  return revisions.get(root);
}

function lowerBound(entries, offset, key) {
  let lo = 0, hi = entries.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (key(entries[mid]) < offset) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export function lineStarts(source) {
  const starts = [0];
  for (let i = 0; i < source.length; i++) if (source[i] === '\n') starts.push(i + 1);
  return starts;
}

export function sourceSnapshot(source) {
  const starts = lineStarts(source);
  return {
    source, starts, digest: createHash('sha256').update(source).digest('hex'),
    point(offset) {
      const line = lowerBound(starts, offset + 1, value => value);
      return { line, column: offset - starts[line - 1] + 1, offset };
    },
  };
}

const byStart = entry => entry.start;

function indexEntries(entries, key) {
  const buckets = new Map();
  for (const entry of entries) {
    const id = key(entry);
    if (!buckets.has(id)) buckets.set(id, []);
    buckets.get(id).push(entry);
  }
  for (const bucket of buckets.values()) bucket.sort((a, b) => a.start - b.start);
  return buckets;
}

function* within(entries, start, end) {
  if (!entries) return;
  for (let index = lowerBound(entries, start, byStart); index < entries.length && entries[index].start <= end; index++) {
    if (entries[index].end <= end) yield entries[index];
  }
}

const mystTokens = source => createTokenizer({ extensions: { smartquotes: false } }).parse(source, {});

function parseMarkdown(source, tokens) {
  let lexical = source;
  if (/\$\$[ \t]*\(/.test(source)) {
    // MyST allows a label after a closing math fence. Remove only labels the
    // tokenizer actually parsed, without changing any source offsets.
    const starts = lineStarts(source);
    const parts = [];
    let offset = 0;
    for (const token of tokens ?? mystTokens(source)) {
      if (token.type !== 'math_block_label') continue;
      const after = token.map[1];
      const start = starts[after - 1];
      const closing = source.slice(start, starts[after]).trimEnd();
      const label = `(${token.info})`;
      if (!closing.endsWith(label) || !closing.slice(0, -label.length).trimEnd().endsWith(token.markup)) continue;
      const labelStart = start + closing.length - label.length;
      parts.push(source.slice(offset, labelStart), ' '.repeat(label.length));
      offset = labelStart + label.length;
    }
    if (parts.length) lexical = parts.join('') + source.slice(offset);
  }
  return fromMarkdown(lexical, {
    extensions: [gfm(), math()], mdastExtensions: [gfmFromMarkdown(), mathFromMarkdown()],
  });
}
// The pinned CLI runs this pass before document plugins, with symbols disabled.
function simplifyMath(value) {
  const formula = { type: 'inlineMath', value };
  inlineMathSimplificationTransform({ type: 'root', children: [formula] }, { replaceSymbol: false });
  return formula;
}

const mathShape = node => [node.type, node.value, node.children?.map(mathShape)];
const lexicalTypes = ['text', 'inlineCode'];

/** Source offsets are UTF-16 code units, like DOM Range and JavaScript strings.
 * MyST owns semantics. CommonMark/GFM supplies accurate lexical positions for
 * prose; ambiguous or transformed text is explicitly a range, never guessed.
 */
export function attachOrigins(tree, source, path, root, fullSource = source, options = {}) {
  const base = options.sourceOffset ?? fullSource.indexOf(source);
  if (base < 0 || fullSource.slice(base, base + source.length) !== source ||
      options.sourceOffset === undefined && source.length > 0 && fullSource.indexOf(source, base + 1) >= 0) {
    throw new Error(`Cannot map filtered include uniquely to source: ${path}`);
  }
  const snapshot = options.snapshot ?? sourceSnapshot(fullSource);
  const starts = source === fullSource ? snapshot.starts : lineStarts(source);
  const { point } = snapshot;
  // Notebook offsets index the deterministic MyST text of the .ipynb file, not its JSON.
  const identity = { version: 1, file: relative(root, path).replaceAll('\\', '/'), revision: revision(root),
    digest: snapshot.digest, encoding: 'utf-16',
    ...(path.endsWith('.ipynb') ? { representation: 'myst' } : {}) };
  const origin = (start, end, kind = 'range') => ({
    ...identity,
    start: base + start, end: base + end, kind,
    position: { start: point(base + start), end: point(base + end) },
  });
  const lexical = [];
  const mathSpans = [];
  const tables = new Map();
  const lineOf = offset => lowerBound(starts, offset + 1, value => value);
  const inlineKinds = new Set(['emphasis', 'strong', 'delete', 'link', 'crossReference', 'subscript', 'superscript', 'underline', 'smallcaps', 'span', 'abbreviation', 'keyboard', 'pythonReference']);
  const contextKind = type => type === 'linkReference' ? 'link' : inlineKinds.has(type) ? type : null;
  const collect = (text, offset = 0, context = [], role, tokens) => {
    const ast = parseMarkdown(text, tokens);
    visit(ast, 'table', table => {
      const first = lineOf(offset + table.position.start.offset);
      const last = lineOf(offset + table.position.end.offset);
      tables.set(`${first}:${last}`, table.children.map(row => row.children.map(cell => ({
        start: offset + cell.position.start.offset, end: offset + cell.position.end.offset,
      }))));
    });
    function walk(node, context) {
      if (node.position && (lexicalTypes.includes(node.type) || node.type === 'inlineMath')) {
        const entry = { type: node.type, value: node.value.replace(/\r\n/g, '\n'), start: offset + node.position.start.offset,
          end: offset + node.position.end.offset, context: context.join('/'), role };
        if (node.type === 'inlineMath') {
          const rendered = simplifyMath(node.value);
          if (rendered.type === 'text') lexical.push({ ...entry, type: 'text', value: rendered.value, simplified: true });
          if (rendered.type === 'span') mathSpans.push({ ...entry, shape: JSON.stringify(mathShape(rendered)) });
        } else lexical.push(entry);
      }
      const kind = contextKind(node.type);
      for (const child of node.children ?? []) walk(child, kind ? [...context, kind] : context);
    }
    walk(ast, context);
  };
  // The public MyST tokenizer retains directive body starts before expansion.
  const tokens = mystTokens(source);
  collect(source, 0, [], undefined, tokens);
  const raw = tokensToMyst(source, tokens);
  const bodies = new Map();
  const titles = new Map();
  visit(raw, 'mystDirective', node => {
    const line = node.position?.start.line;
    const lineStart = starts[line - 1];
    const opening = source.slice(lineStart, starts[line] ?? source.length);
    const fence = /^[ \t]*(?:`{3,}|~{3,}|:{3,})\{[^}]+\}[ \t]*/.exec(opening);
    if (fence && typeof node.args === 'string' && node.args && opening.slice(fence[0].length).trimEnd() === node.args) {
      const start = lineStart + fence[0].length;
      titles.set(line, { start, end: start + node.args.length });
      if (!fence[0].trimStart().startsWith(':')) collect(node.args, start);
    }
    const body = node.children?.find(child => child.type === 'mystDirectiveBody');
    if (!body?.position) return;
    const start = starts[body.position.start.line - 1];
    bodies.set(`${node.position.start.line}:${node.name}`, { start, value: body.value });
    if (source.slice(start, start + body.value.length) === body.value) collect(body.value, start);
  });
  const roleKinds = { sub: 'subscript', subscript: 'subscript', sup: 'superscript', superscript: 'superscript',
    underline: 'underline', u: 'underline', smallcaps: 'smallcaps', sc: 'smallcaps', span: 'span', download: 'link' };
  const roleFields = new Set();
  const roleRanges = new Set();
  const roleKey = (context, value) => JSON.stringify([context, value]);
  const codeSpans = indexEntries(lexical.filter(entry => entry.type === 'inlineCode'), entry => {
    const syntax = source.slice(entry.start, entry.end);
    const ticks = /^`+/.exec(syntax)?.[0];
    return roleKey(entry.context, ticks ? syntax.slice(ticks.length, -ticks.length) : '');
  });
  function roleEntries(node, context = []) {
    if (node.type === 'mystRole' && node.position) {
      // MyST role columns are local to an inline block (e.g. after a list
      // marker). CommonMark's code-span offsets retain actual source columns.
      const header = `{${node.name}}`;
      const start = starts[node.position.start.line - 1];
      if (start === undefined) return;
      const end = starts[node.position.end.line] ?? source.length;
      const key = roleKey(context.join('/'), node.value);
      const rangeKey = JSON.stringify([key, node.name, start, end]);
      if (roleRanges.has(rangeKey)) return;
      roleRanges.add(rangeKey);
      for (const field of within(codeSpans.get(key), start, end)) {
        if (source.slice(field.start - header.length, field.start) !== header) continue;
        const key = `${node.name}:${field.start}`;
        if (roleFields.has(key)) continue;
        const syntax = source.slice(field.start, field.end);
        const ticks = /^`+/.exec(syntax)?.[0];
        if (!ticks || !syntax.endsWith(ticks) || syntax.slice(ticks.length, -ticks.length) !== node.value) continue;
        roleFields.add(key);
        const bodyStart = field.start + ticks.length;
        const python = node.name === 'autolink' || node.name.startsWith('py:');
        if (python) {
          const explicit = /^(.*?)\s*<([^<>]+)>$/.exec(node.value);
          const value = explicit ? explicit[1].trim() : node.value.startsWith('~') ? node.value.split('.').at(-1) : node.value;
          if (value && node.value.indexOf(value) === node.value.lastIndexOf(value)) {
            for (const kind of ['link', 'crossReference']) lexical.push({ type: 'inlineCode', value,
              start: bodyStart + node.value.indexOf(value), end: bodyStart + node.value.indexOf(value) + value.length,
              context: [...context, kind].join('/'), role: node.name });
          }
        } else if (roleKinds[node.name]) {
          const explicit = node.name === 'download' && /^(.*?)\s*<([^<>]+)>$/.exec(node.value);
          const value = explicit ? explicit[1].trim() : node.value;
          collect(value, bodyStart + node.value.indexOf(value), [...context, roleKinds[node.name]], node.name);
        }
      }
      return;
    }
    const kind = contextKind(node.type);
    for (const child of node.children ?? []) roleEntries(child, kind ? [...context, kind] : context);
  }
  roleEntries(raw);
  const valueKey = options.restoreTypography ? normalizeTypography : value => value;
  const keyOf = (type, context, value) => JSON.stringify([type, context, valueKey(value)]);
  const candidates = indexEntries(lexical, entry => keyOf(entry.type, entry.context, entry.value));
  const negativeText = indexEntries(lexical.filter(entry =>
    entry.type === 'text' && !entry.simplified && /^-(?:\d|\.\d)/.test(entry.value)),
  entry => keyOf(entry.type, entry.context, entry.value));
  const structured = indexEntries(mathSpans, entry => JSON.stringify([entry.context, entry.shape]));
  const used = new Set();
  const authoredCells = new WeakMap();
  function walk(node, bounds = { start: 0, end: source.length }, directiveBody, context = [], insideCell = false) {
    const enclosing = bounds;
    const cell = authoredCells.get(node);
    if (cell) bounds = cell;
    else if (!insideCell && node.position && !['text', 'emphasis', 'strong', 'link', 'inlineCode'].includes(node.type)) {
      bounds = { start: starts[node.position.start.line - 1] ?? bounds.start,
        // Some MyST-generated definition terms report an end line before the
        // start line. Bound lookup to the actual start line instead; lexical
        // source equality still decides whether any text can be exact.
        end: starts[Math.max(node.position.start.line, node.position.end.line)] ?? source.length };
    }
    if (node.type === 'table' && node.position) {
      // MyST resets the positions of cells following a role. GFM retains
      // reliable row and cell offsets, including when cells repeat text.
      const rows = tables.get(`${node.position.start.line}:${node.position.end.line}`);
      if (rows?.length === node.children.length) {
        node.children.forEach((row, index) => {
          if (row.children.length !== rows[index].length) return;
          row.children.forEach((entry, column) => authoredCells.set(entry, rows[index][column]));
        });
      }
    }
    if (node.type === 'mystDirective') directiveBody = bodies.get(`${node.position?.start.line}:${node.name}`);
    if (['admonitionTitle', 'summary', 'caption', 'cardTitle'].includes(node.type)) {
      const firstPosition = node.children?.find(child => child.position)?.position;
      bounds = titles.get(firstPosition?.start.line) ?? bounds;
    }
    let mapped = origin(bounds.start, bounds.end);
    if (node.type === 'span' && node.children?.some(child => !child.position)) {
      const key = JSON.stringify([context.join('/'), JSON.stringify(mathShape(node))]);
      const entries = within(structured.get(key), enclosing.start, enclosing.end);
      const first = entries.next().value;
      if (first) {
        // MyST gives each simplification the first line of its paragraph.
        mapped = entries.next().done ? origin(first.start, first.end) : origin(enclosing.start, enclosing.end);
        visit(node, child => { child.data = { ...child.data, astroSimplifiedMath: true, origin: { ...mapped, transformation: 'markdown' } }; });
        return;
      }
    }
    if (node.type === 'text' || node.type === 'inlineCode') {
      const key = keyOf(node.type, context.join('/'), node.value);
      const bucket = candidates.get(key);
      let entry;
      let simplified = false;
      for (const candidate of within(bucket, bounds.start, bounds.end)) {
        if (used.has(candidate)) continue;
        simplified ||= Boolean(candidate.simplified);
        if (entry) { entry = undefined; break; }
        entry = candidate;
      }
      if (entry) {
        used.add(entry);
        if (entry.simplified) {
          node.data = { ...node.data, astroSimplifiedMath: true, origin: { ...origin(entry.start, entry.end), transformation: 'markdown' } };
          return;
        }
        if (options.restoreTypography) node.value = entry.value;
        const raw = source.slice(entry.start, entry.end);
        if (node.type === 'inlineCode' && raw.includes(node.value)) {
          const start = entry.start + raw.indexOf(node.value);
          mapped = origin(start, start + node.value.length, 'exact');
        } else mapped = origin(entry.start, entry.end, raw === node.value ? 'exact' : 'range');
        if (entry.role) mapped.authoredRole = entry.role;
      } else if (simplified) {
        mapped.transformation = 'markdown';
        // Repeated numbers can be known math even when their individual
        // positions are ambiguous. Keep the range and render the minus sign.
        if (node.type === 'text' && /^-(?:\d|\.\d)/.test(node.value) &&
            within(negativeText.get(key), bounds.start, bounds.end).next().done) {
          node.data = { ...node.data, astroSimplifiedMath: true };
        }
      }
    }
    if (node.type === 'code' && node.executable && directiveBody) {
      const start = directiveBody.start;
      const codeLines = node.value.split('\n');
      const firstLine = lowerBound(starts, start, value => value);
      const lines = codeLines.map((line, index) => {
        const lineStart = starts[firstLine + index];
        const rawLine = source.slice(lineStart, starts[firstLine + index + 1] ?? source.length);
        const column = rawLine.indexOf(line);
        if (column < 0) throw new Error(`Cannot map executable line in ${path}`);
        return origin(lineStart + column, lineStart + column + line.length, 'exact');
      });
      mapped = { ...origin(start, lines.at(-1).end - base), lines };
    }
    node.data = { ...node.data, origin: mapped };
    const kind = contextKind(node.type);
    for (const child of node.children ?? []) walk(child, bounds, directiveBody, kind ? [...context, kind] : context, insideCell || Boolean(cell));
  }
  walk(tree);
}

/** Share provenance identity and UTF-16 line offsets across a rendered page. */
export function createSourceLocations(root, sources, enabled, page) {
  const index = new Map(), files = [];
  const markers = new Map();
  const textValue = node => node?.type === 'text' ? node.value : markers.has(node) ? node.children[0].value : undefined;
  return {
    text(h, node) {
      const text = { type: 'text', value: node.value };
      if (!enabled) return text;
      const origin = node.data?.origin;
      if (origin && !index.has(origin.file)) {
        const { file, revision, digest, representation } = origin;
        index.set(file, files.length);
        files.push({ file, revision, digest, representation, lines: sources.get(resolve(root, file)).starts });
      }
      const marker = h(node, 'span', origin ? {} : { 'data-source-generated': 'true' }, [text]);
      markers.set(marker, origin);
      return marker;
    },
    textValue,
    splitText(node, offset) {
      const value = textValue(node);
      if (offset === 0) return [undefined, node];
      if (offset === value.length) return [node, undefined];
      const origin = markers.get(node);
      const part = (from, to) => {
        const text = { type: 'text', value: value.slice(from, to) };
        if (node.type === 'text') return text;
        const marker = { ...node, properties: { ...node.properties }, children: [text] };
        markers.set(marker, origin?.kind === 'exact'
          ? { ...origin, start: origin.start + from, end: origin.start + to }
          : origin);
        return marker;
      };
      markers.delete(node);
      return [part(0, offset), part(offset, value.length)];
    },
    append(tree) {
      if (!files.length) return;
      const json = JSON.stringify(files);
      const tableId = createHash('sha256').update(page).update('\0').update(json).digest('hex').slice(0, 16);
      for (const [marker, origin] of markers) {
        if (!origin) continue;
        const flag = (origin.kind === 'range' ? 'r' : '') + (origin.transformation === 'markdown' ? 'm' : origin.transformation === 'csv' ? 'c' : '');
        marker.properties['data-source-location'] = `${tableId}:${index.get(origin.file)}:${origin.start}:${origin.end}${flag || origin.authoredRole ? ':' + flag : ''}${origin.authoredRole ? ':' + origin.authoredRole : ''}`;
      }
      tree.children.push({ type: 'element', tagName: 'template',
        properties: { id: 'myst-source-' + tableId, 'data-myst-source-map': '1' }, children: [],
        content: { type: 'root', children: [{ type: 'text', value: json }] } });
    },
  };
}

/** Compare only the documented Markdown typographer/link display rewrites.
 * Restoring the original lexical value preserves authored punctuation; it does
 * not normalize arbitrary text or infer a source offset from rendered prose.
 */
const normalizeTypography = value => String(value).replaceAll('\u200b', '')
    .replace(/[‘’]/g, "'").replace(/[“”]/g, '"')
    .replaceAll('…', '...').replaceAll('–', '--').replaceAll('—', '---')
    .replaceAll('©', '(c)').replaceAll('®', '(r)').replaceAll('™', '(tm)')
    .replaceAll('±', '+-');
export function authoredTextEquivalent(left, right) {
  return normalizeTypography(left) === normalizeTypography(right);
}

let typographyTokenizer;

/** Prove a range against Markdown's lexical text, including escaped characters,
 * entities and continuation indentation. Such a range remains inexact: unlike
 * an exact marker its source bytes are not the DOM text. */
export function markdownRangeContains(source, value, type = 'text', range, snapshot) {
  const expected = type === 'text' ? normalizeTypography(value) : '';
  const includes = raw => {
    const text = raw.replace(/\r\n/g, '\n');
    if (text.includes(value)) return true;
    if (!expected || !normalizeTypography(text).includes(expected)) return false;
    // Markdown may remove list indentation before MyST applies smart quotes.
    // Replay the tokenizer's typography on the decoded lexical text.
    typographyTokenizer ??= createTokenizer({ extensions: { smartquotes: true } });
    const tokens = typographyTokenizer.parseInline(text, {})[0]?.children;
    if (tokens?.some(token => !['text', 'softbreak'].includes(token.type))) return false;
    return tokens?.map(token => token.type === 'softbreak' ? '\n' : token.content).join('').includes(value);
  };
  if (range) {
    snapshot ??= {};
    if (!snapshot.markdown) {
      const entries = [];
      visit(parseMarkdown(source), ['text', 'inlineCode', 'inlineMath'], node => {
        if (!node.position) return;
        const { start, end } = node.position;
        if (node.type === 'inlineMath') {
          visit(simplifyMath(node.value), 'text', leaf => {
            entries.push({ type: 'text', start: start.offset, end: end.offset, value: leaf.value, simplified: true });
          });
        } else entries.push({ type: node.type, start: start.offset, end: end.offset, value: node.value });
      });
      snapshot.markdown = indexEntries(entries, entry => entry.type);
    }
    for (const entry of within(snapshot.markdown.get(type), range.start, range.end)) {
      if (entry.simplified ? entry.value === value : includes(entry.value)) return true;
    }
    source = source.slice(range.start, range.end);
  }
  // The range can start and end inside an inline paragraph. Sentinels keep
  // boundary whitespace from becoming block indentation or being trimmed.
  const tree = parseMarkdown('\uFFFC' + source + '\uFFFC');
  let matched = false;
  visit(tree, type, node => {
    if (typeof node.value === 'string' && includes(node.value.replace(/^\uFFFC|\uFFFC$/g, ''))) matched = true;
  });
  if (!matched && type === 'text') visit(tree, 'inlineMath', node => {
    visit(simplifyMath(node.value), 'text', leaf => { if (leaf.value === value) matched = true; });
  });
  return matched;
}

/** Recover only a known typographic display rewrite inside an authored range.
 * Repeated equal source strings are safe; different matching spellings are
 * ambiguous and deliberately rejected by the caller.
 */
export function authoredTextInRange(value, source) {
  const replacements = new Map([['‘', "'"], ['’', "'"], ['“', '"'], ['”', '"'], ['…', '...'],
    ['–', '--'], ['—', '---'], ['©', '(c)'], ['®', '(r)'], ['™', '(tm)'], ['±', '+-'], ['\u200b', '']]);
  const normalize = input => {
    let normalized = ''; const offsets = [];
    for (let index = 0; index < input.length; index++) {
      const part = replacements.get(input[index]) ?? input[index];
      for (const character of part) { normalized += character; offsets.push(index); }
    }
    return { normalized, offsets };
  };
  const target = normalize(value).normalized;
  if (!target) return undefined;
  const { normalized, offsets } = normalize(source);
  const matches = new Set();
  for (let at = normalized.indexOf(target); at >= 0; at = normalized.indexOf(target, at + 1)) {
    const candidate = source.slice(offsets[at], offsets[at + target.length - 1] + 1);
    if (authoredTextEquivalent(candidate, value)) matches.add(candidate);
  }
  return matches.size === 1 ? [...matches][0] : undefined;
}
