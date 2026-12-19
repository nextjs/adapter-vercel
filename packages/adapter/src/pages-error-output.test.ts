import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { AdapterOutputType } from 'next/constants';
import { expect, it, vi } from 'vitest';
import { type FuncOutputs, handleNodeOutputs } from './outputs';

const require = createRequire(import.meta.url);

type Launcher = (
  req: { url: string; headers: Record<string, string> },
  res: { end(body: string): void },
  metadata: object
) => Promise<void>;

it('dispatches the dedicated error output without changing ordinary catch-all matching', async () => {
  const cwd = process.cwd();
  const version = process.env.NODE_ENV;
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'adapter-pages-error-'));
  try {
    const distDir = path.join(root, '.next');
    const out = path.join(root, 'output');
    const nodeModules = path.join(root, 'node_modules', 'next');
    await fs.mkdir(path.join(distDir, 'server', 'pages'), { recursive: true });
    await fs.mkdir(nodeModules, { recursive: true });
    await fs.writeFile(path.join(nodeModules, 'setup-node-env.js'), '');
    await fs.writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({ engines: { node: '22.x' } })
    );
    const manifest = {
      staticRoutes: [],
      dynamicRoutes: [{ page: '/[...slug]', regex: '^/(.+?)$' }],
      i18n: { defaultLocale: 'en', locales: ['en', 'de'] },
    };
    await fs.writeFile(
      path.join(distDir, 'routes-manifest.json'),
      JSON.stringify(manifest)
    );
    const outputs: FuncOutputs = await Promise.all(
      ['/_error', '/[...slug]'].map(async (page) => {
        const filePath = path.join(distDir, 'server', 'pages', `${page}.js`);
        await fs.writeFile(
          filePath,
          `exports.handler = (req, res, { requestMeta }) => res.end(JSON.stringify({ page: ${JSON.stringify(page)}, locale: requestMeta.locale }));`
        );
        return {
          id: page,
          type: AdapterOutputType.PAGES,
          runtime: 'nodejs',
          pathname: `/base${page}`,
          sourcePage: page,
          filePath,
          assets: {},
          assetsHashes: {},
          config: {},
        };
      })
    );
    await handleNodeOutputs(outputs, {
      config: { basePath: '/base' },
      distDir,
      repoRoot: root,
      projectDir: root,
      nextVersion: '16.4.6',
      prerenderFallbackFalseMap: {},
      vercelOutputDir: out,
    });
    const handlers: Record<string, Launcher> = {};
    const hashes: string[] = [];
    for (const output of outputs) {
      const dir = path.join(out, 'functions', `${output.pathname}.func`);
      const config = JSON.parse(
        await fs.readFile(path.join(dir, '.vc-config.json'), 'utf8')
      );
      hashes.push(config.fileHashes[config.handler]);
      for (const [dest, source] of Object.entries(
        config.filePathMap as Record<string, string>
      )) {
        const file = path.join(dir, dest);
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.copyFile(path.join(root, source), file);
      }
      // Model the function's manifest after bundling with a catch-all candidate.
      await fs.writeFile(
        path.join(dir, '.next', 'routes-manifest.json'),
        JSON.stringify(manifest)
      );
      handlers[output.sourcePage] = require(path.join(dir, config.handler));
    }
    expect(hashes[0]).not.toBe(hashes[1]);

    async function invoke(page: string, url: string, matchedPath: string) {
      const end = vi.fn();
      await handlers[page](
        { url, headers: { 'x-matched-path': matchedPath } },
        { end },
        {}
      );
      expect(end).toHaveBeenCalledOnce();
      return JSON.parse(end.mock.calls[0][0]);
    }
    expect(await invoke('/_error', '/base/de/broken', '/de/_error')).toEqual({
      page: '/_error',
      locale: 'de',
    });
    expect(await invoke('/[...slug]', '/base/de/broken', '/de/broken')).toEqual(
      { page: '/[...slug]', locale: 'de' }
    );
    expect(await invoke('/[...slug]', '/base/de/_error', '/de/_error')).toEqual(
      { page: '/[...slug]', locale: 'de' }
    );
  } finally {
    process.chdir(cwd);
    if (version === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = version;
    await fs.rm(root, { recursive: true, force: true });
  }
});
