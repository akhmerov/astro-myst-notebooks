import { readFile, writeFile, readdir, mkdir, rename, rm, stat } from 'node:fs/promises';
import { createReadStream, readFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, join, resolve, relative, isAbsolute, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { visit } from 'unist-util-visit';
import { executeDocument } from '../jupyter.mjs';

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const ignored = new Set(['.git', '.pixi', '.astro', 'node_modules', '_build', 'dist', '__pycache__', '.venv']);
const digest = value => createHash('sha256').update(value).digest('hex');
const asPath = value => value instanceof URL ? fileURLToPath(value) : value;
const relativePath = (root, path) => relative(root, path).split(sep).join('/');
const adapterVersion = digest(readFileSync(new URL('../execute.py', import.meta.url)));
const pools = new Map();

/** Read authored page metadata; MyST does not pass resolved settings to plugins. */
export async function readPageMetadata(filePath) {
  const source = await readFile(filePath, 'utf8');
  const frontmatter = text => {
    const match = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
    const value = match ? parse(match[1]) : {};
    if (!object(value)) throw new Error(`Page frontmatter must be an object: ${filePath}`);
    return value;
  };
  if (!filePath.endsWith('.ipynb')) return frontmatter(source);
  const notebook = JSON.parse(source);
  const first = notebook.cells?.find(cell => cell.cell_type === 'markdown');
  const page = { ...notebook.metadata, ...frontmatter(Array.isArray(first?.source) ? first.source.join('') : first?.source ?? '') };
  const notebookDependencies = notebook.metadata?.options?.execution?.dependencies;
  if (notebookDependencies !== undefined && page.options?.execution?.dependencies === undefined) {
    page.options = { ...page.options, execution: { ...page.options?.execution, dependencies: notebookDependencies } };
  }
  return page;
}

function settings(page, defaults) {
  if (page.execute !== undefined && !object(page.execute)) throw new Error('execute must be an object');
  const execute = { ...page.execute };
  for (const key of Object.keys(execute)) {
    if (!['skip', 'cache', 'depends_on_env'].includes(key)) throw new Error(`Unsupported nbclient execute.${key}`);
  }
  for (const key of ['skip', 'cache']) {
    if (execute[key] !== undefined && typeof execute[key] !== 'boolean') throw new Error(`execute.${key} must be a boolean`);
  }
  if (page.skip_execution !== undefined && typeof page.skip_execution !== 'boolean') throw new Error('skip_execution must be a boolean');
  // Match MyST's documented alias precedence: explicit execute.skip wins.
  execute.skip ??= page.skip_execution ?? defaults.skip;
  execute.cache ??= true;
  const dependencies = page.options?.execution?.dependencies;
  if (dependencies !== undefined && (!Array.isArray(dependencies)
      || dependencies.some(path => typeof path !== 'string' || !path.trim() || isAbsolute(path)))) {
    throw new Error('options.execution.dependencies must be a list of paths relative to the notebook');
  }
  if (execute.depends_on_env !== undefined && (!Array.isArray(execute.depends_on_env) || execute.depends_on_env.some(name => typeof name !== 'string' || !name))) {
    throw new Error('execute.depends_on_env must be a list of environment variable names');
  }
  const kernel = page.kernelspec ?? page.jupyter?.kernelspec;
  if (kernel !== undefined && !object(kernel)) throw new Error('kernelspec must be an object');
  if (kernel?.language && !['python', 'python3', 'ipython3'].includes(kernel.language)) throw new Error(`Unsupported execution language: ${kernel.language}`);
  if (kernel?.name && !['python', 'python3', 'ipython3'].includes(kernel.name)) {
    throw new Error(`Unsupported kernelspec.name: ${kernel.name}; nbclient uses the selected Pixi Python interpreter`);
  }
  const custom = page.options ?? page.site ?? {};
  return { ...execute, dependencies, presentation: custom.presentation ?? page.presentation, thebe: custom.thebe ?? page.thebe };
}

async function dependencyDigest(root, roots) {
  const files = new Map();
  const seen = new Set();
  async function scan(path) {
    if (seen.has(path)) return;
    seen.add(path);
    const info = await stat(path);
    if (info.isDirectory()) {
      for (const item of await readdir(path, { withFileTypes: true })) {
        if (item.isSymbolicLink() || ignored.has(item.name)) continue;
        await scan(join(path, item.name));
      }
    } else if (info.isFile()) {
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(path)) hash.update(chunk);
      files.set(relativePath(root, path), hash.digest('hex'));
    }
  }
  for (const path of roots) await scan(path);
  return digest(JSON.stringify([...files.keys()].sort().map(path => [path, files.get(path)])));
}

function pool(root, concurrency) {
  const key = `${root}:${concurrency}`;
  if (pools.has(key)) return pools.get(key);
  let active = 0;
  const queue = [];
  const run = async callback => {
    if (active >= concurrency) await new Promise(resolve => queue.push(resolve));
    else active++;
    try { return await callback(); }
    finally {
      if (queue.length) queue.shift()();
      else active--;
    }
  };
  pools.set(key, run);
  return run;
}

/**
 * nbclient execution for MyST's document transform. Cache entries contain
 * successful outputs and live outside MyST's public site assets.
 */
export function createDocumentExecution({ root = process.cwd(), python = 'python', timeout = 30,
  cwd, pixi, runtime, skip = false, concurrency = 1, cacheDir, dependencies, deadline,
  runDocument = executeDocument } = {}) {
  root = resolve(asPath(root));
  const workdir = cwd && resolve(root, asPath(cwd));
  if (!Number.isFinite(timeout) || timeout <= 0) throw new Error('Execution timeout must be positive seconds');
  if (typeof skip !== 'boolean') throw new Error('Execution skip must be a boolean');
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) throw new Error('Execution concurrency must be a positive integer');
  if (dependencies !== undefined && (!Array.isArray(dependencies)
      || dependencies.some(path => !(path instanceof URL) && (typeof path !== 'string' || !path.trim())))) {
    throw new Error('Execution dependencies must be a list of file or directory paths');
  }
  const directory = resolve(root, asPath(cacheDir) ?? '.astro/nbclient');
  const projectInputs = (dependencies ?? []).map(path => resolve(root, asPath(path)));
  const pixiIdentity = pixi && { feature: pixi.feature, manifest: relativePath(root, resolve(root, asPath(pixi.manifest))) };
  const projectPython = isAbsolute(python) && [root, workdir].filter(Boolean).some(path => python.startsWith(path + sep));
  const interpreter = projectPython ? { path: relativePath(root, python) } : python;
  const memory = new Map();
  const limited = pool(root, concurrency);
  return {
    name: 'nbclient document execution',
    transforms: [{ name: 'nbclient-execution', stage: 'document', plugin: () => async (tree, file) => {
      const page = await readPageMetadata(file.path);
      let policy;
      try { policy = settings(page, { skip }); }
      catch (error) { file.fail(error.message); }
      tree.data = { ...tree.data, astroNotebook: { presentation: policy.presentation, thebe: policy.thebe } };
      const items = [];
      const targets = new Map();
      const pagePath = relativePath(root, file.path);
      visit(tree, ['block', 'inlineExpression'], node => {
        if (node.type === 'block' && node.kind !== 'notebook-code') return;
        const code = node.type === 'block' ? node.children?.find(child => child.type === 'code') : node;
        if (!code) file.fail('Notebook block has no executable source');
        if (code.lang && !['python', 'python3', 'ipython3', 'pycon'].includes(code.lang)) file.fail(`Unsupported execution language: ${code.lang}`);
        const tags = node.data?.astroNotebookTags ?? node.data?.tags ?? [];
        if (policy.skip || tags.includes('skip-execution')) {
          if (node.type === 'inlineExpression') file.fail('Inline expressions need execution; remove execute.skip or the {eval} roles');
          const outputs = node.children?.find(child => child.type === 'outputs');
          if (outputs) outputs.children = [];
          return;
        }
        const id = digest(JSON.stringify([pagePath, items.length, code.value])).slice(0, 32);
        items.push({ id, kind: node.type === 'inlineExpression' ? 'expression' : 'cell', source: code.value, tags, origin: code.data?.origin });
        targets.set(id, node);
      });
      if (!items.length) return;
      const pageDirectory = dirname(resolve(file.path));
      const executionCwd = page.kernelspec || page.jupyter?.kernelspec ? pageDirectory : workdir ?? pageDirectory;
      const inputs = [...projectInputs, ...(policy.dependencies ?? []).map(path => resolve(pageDirectory, path))];
      tree.data.astroExecutionInputs = inputs.map(path => relativePath(root, path));
      const useCache = policy.cache && (dependencies !== undefined || policy.dependencies !== undefined);
      const validResponse = result => {
        const expected = items.filter(item => item.kind === 'cell');
        return Array.isArray(result?.notebook?.cells) && result.notebook.cells.length === expected.length
          && result.notebook.cells.every((cell, index) => cell.id === expected[index].id && Array.isArray(cell.outputs))
          && object(result.expressions) && items.filter(item => item.kind === 'expression').every(item => result.expressions[item.id]?.data);
      };
      const run = async () => {
        const computed = await limited(() => runDocument(items, { python, timeout, cwd: executionCwd, pixi, deadline }));
        if (!validResponse(computed)) throw new Error('Invalid nbclient execution response');
        return computed;
      };
      const load = async key => {
        const cachePath = join(directory, `${key}.json`);
        try {
          const cached = JSON.parse(await readFile(cachePath, 'utf8'));
          if (cached.key === key && validResponse(cached.response)) return cached.response;
        } catch (error) { if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error; }
        const result = await run();
        await mkdir(directory, { recursive: true });
        const temporary = `${cachePath}.${randomUUID()}.tmp`;
        try { await writeFile(temporary, JSON.stringify({ key, response: result })); await rename(temporary, cachePath); }
        finally { await rm(temporary, { force: true }); }
        const entries = (await readdir(directory)).filter(name => /^[0-9a-f]{64}\.json$/.test(name));
        if (entries.length > 128) {
          const dated = await Promise.all(entries.map(async name => ({ name, time: (await stat(join(directory, name))).mtimeMs })));
          for (const entry of dated.sort((a, b) => a.time - b.time).slice(0, dated.length - 128)) await rm(join(directory, entry.name), { force: true });
        }
        return result;
      };
      let response, key;
      try {
        if (!useCache) response = await run();
        else {
          key = digest(JSON.stringify({ version: 3, adapterVersion, file: pagePath,
            items: items.map(({ origin, ...item }) => item), interpreter, runtime, platform: process.platform, arch: process.arch,
            cwd: relativePath(root, executionCwd), timeout, deadline, pixi: pixiIdentity, inputs: await dependencyDigest(root, inputs),
            environment: (policy.depends_on_env ?? []).map(name => [name, process.env[name] ?? null]) }));
          if (!memory.has(key)) memory.set(key, load(key));
          response = structuredClone(await memory.get(key));
          if (memory.size > 128) memory.delete(memory.keys().next().value);
        }
      } catch (error) {
        memory.delete(key);
        file.fail(`${error.cell?.origin?.file ?? file.path}: ${error.message}`, error.cell?.origin?.position);
      }
      for (const item of items.filter(item => item.kind === 'expression')) {
        const result = response.expressions[item.id];
        if (!result) file.fail(`Missing computed inline expression: ${item.source}`);
        targets.get(item.id).result = { status: 'ok', data: result.data, metadata: result.metadata };
      }
      for (const cell of response.notebook.cells) {
        const block = targets.get(cell.id);
        if (!block || block.type !== 'block') file.fail(`Unexpected computed cell: ${cell.id}`);
        let outputs = block.children.find(child => child.type === 'outputs');
        if (!outputs) { outputs = { type: 'outputs', children: [] }; block.children.push(outputs); }
        outputs.children = cell.outputs.map((bundle, index) => ({ type: 'output', children: [], jupyter_data: bundle,
          ...(outputs.identifier ? { identifier: `${outputs.identifier}-${index}` } : {}) }));
      }
    } }],
  };
}
