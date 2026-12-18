import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';

const workspaceRoot = path.resolve(__dirname, '../../..');
const packageDir = path.resolve(__dirname, '..');
const entrypointPath = path.join(packageDir, 'dist/index.js');
const execFileAsync = promisify(execFile);

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs
      .splice(0)
      .map((dir) => fs.rm(dir, { recursive: true, force: true }))
  );
});

async function writeDualBuildAdapter(projectDir: string) {
  const adapterPath = path.join(projectDir, 'dual-parity-adapter.cjs');
  await fs.writeFile(
    adapterPath,
    `
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const entrypoint = require(${JSON.stringify(entrypointPath)});

async function snapshotTree(root) {
  const entries = {};
  const dirModes = {};
  async function walk(dir) {
    const items = (await fs.readdir(dir, { withFileTypes: true })).sort((a, b) =>
      a.name.localeCompare(b.name)
    );
    for (const item of items) {
      const fullPath = path.join(dir, item.name);
      const relPath = path.relative(root, fullPath).split(path.sep).join('/');
      const stat = await fs.lstat(fullPath);
      const mode = process.platform !== 'win32' ? stat.mode & 0o7777 : undefined;
      if (item.isSymbolicLink()) {
        entries[relPath] = {
          kind: 'symlink',
          target: (await fs.readlink(fullPath)).split(path.sep).join('/'),
        };
      } else if (item.isDirectory()) {
        if (mode !== undefined) dirModes[relPath] = mode;
        await walk(fullPath);
      } else {
        const bytes = await fs.readFile(fullPath);
        entries[relPath] = relPath.endsWith('.json')
          ? { kind: 'json', value: JSON.parse(bytes.toString('utf8')), mode }
          : { kind: 'file', bytes, mode };
      }
    }
  }
  await walk(root);
  return { entries, dirModes };
}

async function runMode(mode, fn) {
  const prevGo = process.env.NEXT_USE_GO_BUILDER;
  const prevBin = process.env.NEXT_ADAPTER_GO_BINARY;
  if (mode === 'go') {
    process.env.NEXT_USE_GO_BUILDER = '1';
    delete process.env.NEXT_ADAPTER_GO_BINARY;
  } else {
    delete process.env.NEXT_USE_GO_BUILDER;
    process.env.NEXT_ADAPTER_GO_BINARY = '/missing/go-adapter-must-not-run';
  }
  try {
    return await fn();
  } finally {
    if (prevGo === undefined) delete process.env.NEXT_USE_GO_BUILDER;
    else process.env.NEXT_USE_GO_BUILDER = prevGo;
    if (prevBin === undefined) delete process.env.NEXT_ADAPTER_GO_BINARY;
    else process.env.NEXT_ADAPTER_GO_BINARY = prevBin;
  }
}

function cloneConfigForHook(config) {
  return {
    ...config,
    experimental: config.experimental ? { ...config.experimental } : config.experimental,
    ...(Array.isArray(config.instrumentationClientInject)
      ? { instrumentationClientInject: [...config.instrumentationClientInject] }
      : {}),
    ...(Array.isArray(config.instrumentationInject)
      ? { instrumentationInject: [...config.instrumentationInject] }
      : {}),
  };
}

let capabilityParityChecked = 0;
let modifyConfigParityChecked = 0;

module.exports = {
  name: 'Dual TS/Go Parity Adapter',
  getCapabilities(ctx) {
    const capture = (mode) => {
      const warnings = [];
      const origWarn = console.warn;
      console.warn = (...args) => {
        warnings.push(args.map(String).join(' '));
        origWarn(...args);
      };
      try {
        const prevGo = process.env.NEXT_USE_GO_BUILDER;
        const prevBin = process.env.NEXT_ADAPTER_GO_BINARY;
        if (mode === 'go') {
          process.env.NEXT_USE_GO_BUILDER = '1';
          delete process.env.NEXT_ADAPTER_GO_BINARY;
        } else {
          delete process.env.NEXT_USE_GO_BUILDER;
          process.env.NEXT_ADAPTER_GO_BINARY = '/missing/go-adapter-must-not-run';
        }
        try {
          return {
            caps: entrypoint.getCapabilities({ config: cloneConfigForHook(ctx.config) }),
            warnings,
          };
        } finally {
          if (prevGo === undefined) delete process.env.NEXT_USE_GO_BUILDER;
          else process.env.NEXT_USE_GO_BUILDER = prevGo;
          if (prevBin === undefined) delete process.env.NEXT_ADAPTER_GO_BINARY;
          else process.env.NEXT_ADAPTER_GO_BINARY = prevBin;
        }
      } finally {
        console.warn = origWarn;
      }
    };
    const ts = capture('ts');
    const go = capture('go');
    assert.deepEqual(go, ts);
    capabilityParityChecked++;
    return go.caps;
  },
  async modifyConfig(config, ctx) {
    const tsConfig = await runMode('ts', () =>
      entrypoint.modifyConfig(cloneConfigForHook(config), ctx)
    );
    const goConfig = await runMode('go', () =>
      entrypoint.modifyConfig(cloneConfigForHook(config), ctx)
    );
    assert.deepEqual(goConfig, tsConfig);
    modifyConfigParityChecked++;
    return goConfig;
  },
  async onBuildComplete(ctx) {
    const tsCtx = JSON.parse(JSON.stringify(ctx));
    const goCtx = JSON.parse(JSON.stringify(ctx));
    const outputDir = path.join(ctx.distDir, 'output');
    const manifestPath = path.join(ctx.distDir, 'routes-manifest-deterministic.json');

    await runMode('ts', () => entrypoint.onBuildComplete(tsCtx));
    const tsTree = await snapshotTree(outputDir);
    const tsManifest = await fs.readFile(manifestPath).catch(() => null);

    await fs.rm(outputDir, { recursive: true, force: true });
    await fs.rm(manifestPath, { force: true }).catch(() => {});

    await runMode('go', () => entrypoint.onBuildComplete(goCtx));
    const goTree = await snapshotTree(outputDir);
    const goManifest = await fs.readFile(manifestPath).catch(() => null);

    assert.deepEqual(goTree, tsTree);
    assert.deepEqual(goManifest, tsManifest);

    await fs.writeFile(
      path.join(ctx.distDir, 'dual-parity-report.json'),
      JSON.stringify({
        passed: true,
        entries: Object.keys(goTree.entries).length,
        functions: Object.keys(goTree.entries).filter((k) =>
          k.endsWith('/.vc-config.json')
        ).length,
        prerenders: Object.keys(goTree.entries).filter((k) =>
          k.endsWith('.prerender-config.json')
        ).length,
        capabilityParityChecked,
        modifyConfigParityChecked,
        nextVersion: ctx.nextVersion,
      })
    );
  },
};
`
  );
  return adapterPath;
}

async function setupProjectNodeModules(
  projectDir: string,
  packageName: 'next' | 'next-legacy'
) {
  const nextPackageJson = require.resolve(`${packageName}/package.json`);
  const nextDirectory = path.dirname(nextPackageJson);
  const nextRequire = createRequire(nextPackageJson);
  const modules = path.join(projectDir, 'node_modules');
  await fs.mkdir(path.join(modules, '@vercel'), { recursive: true });
  for (const name of ['next', 'react', 'react-dom']) {
    const directory =
      name === 'next'
        ? nextDirectory
        : path.dirname(nextRequire.resolve(`${name}/package.json`));
    await fs.symlink(directory, path.join(modules, name), 'junction');
  }
  await fs.symlink(
    path.dirname(require.resolve('@vercel/build-utils/package.json')),
    path.join(modules, '@vercel/build-utils'),
    'junction'
  );
  return nextRequire;
}

describe('real next build end-to-end dual-adapter compatibility', () => {
  it.each([
    { name: 'standard App + Pages + Edge API + ISR + proxy build', ppr: false },
    { name: 'Cache Components (PPR) build', ppr: true },
  ])(
    'produces identical .next/output trees for native-project ($name)',
    async ({ ppr }) => {
      const projectDir = await fs.mkdtemp(
        path.join(workspaceRoot, '.adapter-e2e-native-')
      );
      tempDirs.push(projectDir);
      await fs.cp(
        path.join(packageDir, 'test/fixtures/native-project'),
        projectDir,
        { recursive: true }
      );
      const nextRequire = await setupProjectNodeModules(projectDir, 'next');
      const adapterPath = await writeDualBuildAdapter(projectDir);

      await execFileAsync(
        process.execPath,
        [nextRequire.resolve('next/dist/bin/next'), 'build'],
        {
          cwd: projectDir,
          env: {
            ...process.env,
            NEXT_TELEMETRY_DISABLED: '1',
            NEXT_ADAPTER_PATH: adapterPath,
            NATIVE_PARITY_PPR: ppr ? '1' : '0',
            NATIVE_PARITY_PROJECT_ROOT: workspaceRoot,
          },
          timeout: 120_000,
          maxBuffer: 10 * 1024 * 1024,
        }
      ).catch((error) => {
        throw new Error(`${error.stdout}\n${error.stderr}`, { cause: error });
      });

      const report = JSON.parse(
        await fs.readFile(
          path.join(projectDir, '.next/dual-parity-report.json'),
          'utf8'
        )
      );
      expect(report.passed).toBe(true);
      expect(report.entries).toBeGreaterThan(10);
      expect(report.functions).toBeGreaterThan(0);
      expect(report.capabilityParityChecked).toBeGreaterThan(0);
      expect(report.modifyConfigParityChecked).toBeGreaterThan(0);
    },
    150_000
  );

  it.each([
    {
      name: 'current Next.js with default htmlLimitedBots + Cache Components',
      packageName: 'next' as const,
      cacheComponents: true,
      pattern: undefined,
      expectCapabilities: true,
    },
    {
      name: 'current Next.js with oversized UTF-8 htmlLimitedBots + Cache Components',
      packageName: 'next' as const,
      cacheComponents: true,
      pattern: `${'é'.repeat(2560)}x`,
      expectCapabilities: true,
    },
    {
      name: 'current Next.js without Cache Components',
      packageName: 'next' as const,
      cacheComponents: false,
      pattern: 'MyCustomBot|Discordbot',
      expectCapabilities: true,
    },
    {
      name: 'legacy Next.js (pre-getCapabilities) with Cache Components',
      packageName: 'next-legacy' as const,
      cacheComponents: true,
      pattern: 'MyCustomBot|Discordbot',
      expectCapabilities: false,
    },
  ])(
    'produces identical .next/output trees for html-limited-bots ($name)',
    async ({ packageName, cacheComponents, pattern, expectCapabilities }) => {
      const projectDir = await fs.mkdtemp(
        path.join(workspaceRoot, '.adapter-e2e-bots-')
      );
      tempDirs.push(projectDir);
      await fs.cp(
        path.join(packageDir, 'test/fixtures/html-limited-bots'),
        projectDir,
        { recursive: true }
      );
      await fs.writeFile(
        path.join(projectDir, 'package.json'),
        JSON.stringify({ private: true })
      );
      const nextRequire = await setupProjectNodeModules(
        projectDir,
        packageName
      );
      const adapterPath = await writeDualBuildAdapter(projectDir);
      await fs.writeFile(
        path.join(projectDir, 'next.config.js'),
        `
module.exports = {
  cacheComponents: ${cacheComponents},
  env: { TEST_CACHE_COMPONENTS: ${JSON.stringify(String(cacheComponents))} },
  ${pattern === undefined ? '' : `htmlLimitedBots: new RegExp(${JSON.stringify(pattern)}),`}
  adapterPath: ${JSON.stringify(adapterPath)},
  turbopack: { root: ${JSON.stringify(workspaceRoot)} },
  experimental: { cpus: 2 },
};
`
      );
      const buildEnv: NodeJS.ProcessEnv = {
        ...process.env,
        NEXT_TELEMETRY_DISABLED: '1',
      };
      if (packageName === 'next-legacy') {
        delete buildEnv.NEXT_TEST_NATIVE_DIR;
      }

      await execFileAsync(
        process.execPath,
        [nextRequire.resolve('next/dist/bin/next'), 'build'],
        {
          cwd: projectDir,
          env: buildEnv,
          timeout: 120_000,
          maxBuffer: 10 * 1024 * 1024,
        }
      ).catch((error) => {
        throw new Error(`${error.stdout}\n${error.stderr}`, { cause: error });
      });

      const report = JSON.parse(
        await fs.readFile(
          path.join(projectDir, '.next/dual-parity-report.json'),
          'utf8'
        )
      );
      expect(report.passed).toBe(true);
      expect(report.entries).toBeGreaterThan(5);
      expect(report.capabilityParityChecked).toBe(expectCapabilities ? 1 : 0);
      expect(report.modifyConfigParityChecked).toBeGreaterThan(0);
    },
    150_000
  );

  it('produces identical .next/output trees for a Pages Router i18n app with hyphenated locales, basePath, trailingSlash, and function rules', async () => {
    const projectDir = await fs.mkdtemp(
      path.join(workspaceRoot, '.adapter-e2e-i18n-')
    );
    tempDirs.push(projectDir);
    await fs.mkdir(path.join(projectDir, 'pages/api'), { recursive: true });
    await fs.writeFile(
      path.join(projectDir, 'package.json'),
      JSON.stringify({ private: true })
    );
    await fs.writeFile(
      path.join(projectDir, 'pages/index.js'),
      'export default function Home() { return <h1>Home</h1>; }\n'
    );
    await fs.writeFile(
      path.join(projectDir, 'pages/404.js'),
      'export default function NotFound() { return <h1>404</h1>; }\n'
    );
    await fs.writeFile(
      path.join(projectDir, 'pages/api/ping.js'),
      'export default function handler(req, res) { res.status(200).json({ ok: true }); }\n'
    );
    const nextRequire = await setupProjectNodeModules(projectDir, 'next');
    const adapterPath = await writeDualBuildAdapter(projectDir);
    await fs.writeFile(
      path.join(projectDir, 'next.config.js'),
      `
module.exports = {
  basePath: '/portal',
  trailingSlash: true,
  i18n: {
    locales: ['en-US', 'fr-CA', 'nl-NL'],
    defaultLocale: 'en-US',
    domains: [
      { domain: 'fr.example.com', defaultLocale: 'fr-CA', locales: ['nl-NL'] },
    ],
  },
  adapterPath: ${JSON.stringify(adapterPath)},
  turbopack: { root: ${JSON.stringify(workspaceRoot)} },
  experimental: { cpus: 2 },
};
`
    );

    await execFileAsync(
      process.execPath,
      [nextRequire.resolve('next/dist/bin/next'), 'build'],
      {
        cwd: projectDir,
        env: {
          ...process.env,
          NEXT_TELEMETRY_DISABLED: '1',
          NEXT_ADAPTER_VERCEL_CONFIG: JSON.stringify({
            functions: {
              'pages/api/**': { maxDuration: 25, memory: 1024 },
              '#comment': { maxDuration: 5 },
            },
          }),
        },
        timeout: 120_000,
        maxBuffer: 10 * 1024 * 1024,
      }
    ).catch((error) => {
      throw new Error(`${error.stdout}\n${error.stderr}`, { cause: error });
    });

    const report = JSON.parse(
      await fs.readFile(
        path.join(projectDir, '.next/dual-parity-report.json'),
        'utf8'
      )
    );
    expect(report.passed).toBe(true);
    expect(report.entries).toBeGreaterThan(5);
    expect(report.functions).toBeGreaterThan(0);
    expect(report.modifyConfigParityChecked).toBeGreaterThan(0);
  }, 150_000);
});
