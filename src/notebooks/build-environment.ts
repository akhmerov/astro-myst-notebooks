import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { constants, createReadStream, rmSync } from 'node:fs';
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, posix, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { lock } from 'proper-lockfile';
import type { InteractiveOptions } from './types.js';

const run = promisify(execFile);
const digest = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
type Artifact = { path: string; sha256: string };
const mountPacker = fileURLToPath(new URL('./pack-mounts.py', import.meta.url));

async function fileDigest(path: string) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

async function artifacts(root: string, directory = root): Promise<Artifact[]> {
  const result: Artifact[] = [];
  for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a,b) => a.name.localeCompare(b.name))) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) result.push(...await artifacts(root, path));
    else if (entry.isFile()) result.push({ path: relative(root, path), sha256: await fileDigest(path) });
    else throw new Error(`Unsupported browser artifact: ${relative(root, path)}`);
  }
  return result;
}

async function prepareMounts(options: InteractiveOptions) {
  const mounts = [];
  const destinations = new Set<string>();
  for (const { source, target } of options.mounts ?? []) {
    const path = resolve(fileURLToPath(source));
    if (!target.startsWith('/') || /[:\\\0]/.test(target) || target.split('/').includes('..')) {
      throw new Error(`Browser mount target must be an absolute POSIX directory without '..': ${target}`);
    }
    const directory = posix.resolve(target);
    // Xeus reserves this prefix for its own content manager.
    if (directory === '/files' || directory.startsWith('/files/')) {
      throw new Error(`Browser mount target is reserved by JupyterLite: ${target}`);
    }
    const info = await lstat(path).catch(() => { throw new Error(`Cannot read browser mount source: ${path}`); });
    let files: Artifact[];
    if (info.isDirectory()) files = await artifacts(path);
    else if (info.isFile()) files = [{ path: basename(path), sha256: await fileDigest(path) }];
    else throw new Error(`Browser mount source must be a regular file or directory: ${path}`);
    for (const file of files) {
      const destination = posix.join(directory, file.path);
      if (destination === '/files' || destination.startsWith('/files/')) {
        throw new Error(`Browser mount target is reserved by JupyterLite: ${destination}`);
      }
      if (options.wheel && (destination === '/opt/wheels' || destination.startsWith('/opt/wheels/') || '/opt/wheels'.startsWith(destination + '/'))) {
        throw new Error(`Browser mount overlaps the package wheel: ${destination}`);
      }
      if (destinations.has(destination)) throw new Error(`Overlapping browser mount files: ${destination}`);
      destinations.add(destination);
    }
    mounts.push({ source: path, target: directory, files });
  }
  for (const destination of destinations) {
    for (let parent = posix.dirname(destination); parent !== '/'; parent = posix.dirname(parent)) {
      if (destinations.has(parent)) throw new Error(`Overlapping browser mount files: ${parent} and ${destination}`);
    }
  }
  return mounts;
}

/** Copy a verified base while holding the cache lock, before mounting any files. */
async function stageBase({ cache, key, refresh, command, args, environment, cwd, stage, log }: {
  cache: string; key: string; refresh?: boolean; command: string; args: string[];
  environment: URL; cwd: string; stage: string; log: (message: string) => void;
}) {
  await mkdir(cache, { recursive: true });
  const unlock = await lock(cache, { stale: 30000, retries: { retries: 300, minTimeout: 250, maxTimeout: 1000 } });
  const current = join(cache, 'current');
  try {
    let verified = false;
    if (!refresh) {
      try {
        const saved = JSON.parse(await readFile(join(current, 'build.json'), 'utf8'));
        verified = saved.key === key &&
          JSON.stringify(saved.artifacts) === JSON.stringify(await artifacts(join(current, 'xeus')));
      } catch { /* Missing or incomplete bases are rebuilt below. */ }
    }
    if (verified) log('[notebooks] Reusing browser environment');
    else {
      log('[notebooks] Building Xeus browser environment');
      const build = await mkdtemp(join(cache, '.base-'));
      let recovered = true;
      try {
        const site = join(build, 'site');
        const lite = join(build, 'lite');
        await mkdir(lite);
        await run(command, [...args, 'build', `--XeusAddon.environment_file=${fileURLToPath(environment)}`,
          `--output-dir=${site}`, `--lite-dir=${lite}`], { cwd, maxBuffer: 20 * 1024 * 1024 });
        const xeus = join(site, 'xeus');
        if (!(await stat(xeus)).isDirectory()) throw new Error('Xeus build did not produce an environment directory');
        const candidate = join(build, 'candidate');
        await mkdir(candidate);
        await rename(xeus, join(candidate, 'xeus'));
        await writeFile(join(candidate, 'build.json'), JSON.stringify({ key, artifacts: await artifacts(join(candidate, 'xeus')) }));
        const previous = join(build, 'previous');
        let hadBase = false;
        try { await rename(current, previous); hadBase = true; } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
        try { await rename(candidate, current); }
        catch (error) {
          if (hadBase) {
            recovered = false;
            await rename(previous, current);
            recovered = true;
          }
          throw error;
        }
      } finally {
        if (recovered) await rm(build, { recursive: true, force: true });
      }
    }
    // The staged copy belongs to this Astro invocation for its entire life.
    // Reflinks are used when supported and leave even the editable manifests independent.
    await cp(join(current, 'xeus'), join(stage, 'xeus'), { recursive: true, mode: constants.COPYFILE_FICLONE });
  } finally { await unlock(); }
}

/** Cache one base environment and package project files with each staged copy. */
export async function buildEnvironment(options: InteractiveOptions, { root, cache, python = 'python', log = console.info }: {
  root: URL; cache: URL; python?: string; log?: (message: string) => void;
}): Promise<{ directory: string; version: string; wheelPath?: string; dispose: () => Promise<void> }> {
  const environment = options.environment ?? new URL('environment.yml', root);
  const spec = await readFile(environment).catch(() => { throw new Error(`Missing browser environment ${fileURLToPath(environment)}. Run astro-myst-notebooks init, or set interactive.environment.`); });
  const mounts = await prepareMounts(options);
  const versions = (await run(python, ['-c', 'import importlib.metadata as m,json; print(json.dumps({p:m.version(p) for p in ["jupyterlite-core","jupyterlite-xeus","empack"]},sort_keys=True))'])).stdout.trim();
  const [command, ...args] = options.command ?? ['jupyter', 'lite'];
  if (!command) throw new Error('The browser build command must not be empty');
  const key = digest(JSON.stringify({ format: 3, spec: digest(spec), versions, command: [command, ...args] }));
  const directory = await mkdtemp(join(tmpdir(), 'notebooks-browser-'));
  const cleanupOnExit = () => { try { rmSync(directory, { recursive: true, force: true }); } catch { /* best effort during exit */ } };
  const dispose = async () => {
    process.off('exit', cleanupOnExit);
    await rm(directory, { recursive: true, force: true });
  };
  process.once('exit', cleanupOnExit);
  try {
    let wheelPath: string | undefined;
    if (options.wheel) {
      const wheels = join(directory, 'wheels');
      await mkdir(wheels);
      if (options.wheel.command) {
        const [wheelCommand, ...wheelArgs] = options.wheel.command;
        if (!wheelCommand) throw new Error('The wheel build command must not be empty');
        await run(wheelCommand, [...wheelArgs, '-d', wheels], { cwd: fileURLToPath(options.wheel.project), maxBuffer: 10 * 1024 * 1024 });
      } else {
        await run(python, ['-m', 'build', '--wheel', '--no-isolation', '--outdir', wheels, fileURLToPath(options.wheel.project)], { maxBuffer: 10 * 1024 * 1024 });
      }
      const names = (await readdir(wheels)).filter(name => name.endsWith('.whl'));
      if (names.length !== 1) throw new Error('The notebook build must produce exactly one wheel');
      const name = names[0]!;
      if (!name.endsWith('-none-any.whl')) throw new Error('Local browser wheels must be pure Python; put compiled packages in environment.yml');
      const wheel = join(wheels, name);
      await run(python, [mountPacker, '--normalize-wheel', wheel]);
      wheelPath = `/opt/wheels/${name}`;
      mounts.unshift({ source: wheel, target: '/opt/wheels', files: [{ path: name, sha256: await fileDigest(wheel) }] });
    }
    await stageBase({ cache: fileURLToPath(new URL('browser/base-v3/', cache)), key, refresh: options.refresh,
      command, args, environment, cwd: fileURLToPath(root), stage: directory, log });
    if (mounts.length) {
      const plan = join(directory, 'mounts.json');
      await writeFile(plan, JSON.stringify(mounts));
      await run(python, [mountPacker, join(directory, 'xeus'), plan]);
      await rm(plan);
    }
    await rm(join(directory, 'wheels'), { recursive: true, force: true });
    const version = digest(JSON.stringify(await artifacts(join(directory, 'xeus'))));
    return { directory, version, wheelPath, dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
}
