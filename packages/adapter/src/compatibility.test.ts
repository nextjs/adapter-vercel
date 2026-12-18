import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import type { NextAdapter } from 'next';
import { AdapterOutputType, PHASE_PRODUCTION_BUILD } from 'next/constants';
import { afterEach, describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const packageDir = path.resolve(__dirname, '..');
const entrypointPath = path.join(packageDir, 'dist/index.js');
const { defaultConfig } = require('next/dist/server/config-shared');

type BuildContext = Parameters<NonNullable<NextAdapter['onBuildComplete']>>[0];
type CapabilitiesContext = Parameters<
  NonNullable<NextAdapter['getCapabilities']>
>[0];
type ModifyConfigArgs = Parameters<NonNullable<NextAdapter['modifyConfig']>>;

const defaultRsc = {
  header: 'rsc',
  prefetchHeader: 'next-router-prefetch',
  prefetchSegmentHeader: 'next-router-segment-prefetch',
  prefetchSegmentDirSuffix: '.segments',
  prefetchSegmentSuffix: '.segment.rsc',
  varyHeader: 'rsc, next-router-state-tree',
  contentTypeHeader: 'text/x-component',
};

type SnapshotEntry =
  | { kind: 'symlink'; target: string }
  | { kind: 'json'; value: unknown; mode?: number }
  | { kind: 'file'; bytes: Buffer; mode?: number };

type OutputSnapshot = {
  entries: Record<string, SnapshotEntry>;
  dirModes: Record<string, number>;
};

async function snapshotOutput(outputDir: string): Promise<OutputSnapshot> {
  const entries: Record<string, SnapshotEntry> = {};
  const dirModes: Record<string, number> = {};

  async function walk(dir: string) {
    const items = (await fs.readdir(dir, { withFileTypes: true })).sort(
      (a, b) => a.name.localeCompare(b.name)
    );
    for (const item of items) {
      const fullPath = path.join(dir, item.name);
      const relPath = path
        .relative(outputDir, fullPath)
        .split(path.sep)
        .join('/');
      const stat = await fs.lstat(fullPath);
      const mode =
        process.platform !== 'win32' ? stat.mode & 0o7777 : undefined;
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
        if (relPath.endsWith('.json')) {
          entries[relPath] = {
            kind: 'json',
            value: JSON.parse(bytes.toString('utf8')),
            mode,
          };
        } else {
          entries[relPath] = { kind: 'file', bytes, mode };
        }
      }
    }
  }

  await walk(outputDir);
  return { entries, dirModes };
}

function getEntrypointAdapter(): Required<
  Pick<NextAdapter, 'getCapabilities' | 'modifyConfig' | 'onBuildComplete'>
> & { name: string } {
  for (const mod of [
    entrypointPath,
    path.join(packageDir, 'dist/typescript.js'),
    path.join(packageDir, 'dist/go/index.js'),
  ]) {
    delete require.cache[require.resolve(mod)];
  }
  return require(entrypointPath);
}

async function runWithMode<T>(
  mode: 'ts' | 'go',
  fn: (adapter: ReturnType<typeof getEntrypointAdapter>) => Promise<T> | T
): Promise<T> {
  const prevGo = process.env.NEXT_USE_GO_BUILDER;
  const prevBinary = process.env.NEXT_ADAPTER_GO_BINARY;
  if (mode === 'go') {
    process.env.NEXT_USE_GO_BUILDER = '1';
    delete process.env.NEXT_ADAPTER_GO_BINARY;
  } else {
    delete process.env.NEXT_USE_GO_BUILDER;
    // Fail loudly if the TypeScript path ever tries to execute the Go binary.
    process.env.NEXT_ADAPTER_GO_BINARY = '/missing/go-adapter-must-not-run';
  }
  try {
    return await fn(getEntrypointAdapter());
  } finally {
    if (prevGo === undefined) delete process.env.NEXT_USE_GO_BUILDER;
    else process.env.NEXT_USE_GO_BUILDER = prevGo;
    if (prevBinary === undefined) delete process.env.NEXT_ADAPTER_GO_BINARY;
    else process.env.NEXT_ADAPTER_GO_BINARY = prevBinary;
  }
}

async function isSameFile(a: string, b: string) {
  return (await fs.stat(a)).ino === (await fs.stat(b)).ino;
}

type FixtureHelpers = {
  repoRoot: string;
  projectDir: string;
  distDir: string;
  outputDir: string;
  write: (relPath: string, content?: string | Buffer) => Promise<string>;
  createBaseContext: (basePath?: string) => Promise<BuildContext>;
  compareOnBuildComplete: (
    ctx: BuildContext,
    opts?: {
      verifyAfterRun?: (args: {
        mode: 'ts' | 'go';
        outputDir: string;
        distDir: string;
      }) => Promise<void>;
    }
  ) => Promise<OutputSnapshot>;
  compareRejection: (
    ctx: BuildContext,
    expectedMessage: RegExp | string
  ) => Promise<void>;
};

async function withDualFixture(
  fn: (helpers: FixtureHelpers) => Promise<void>,
  projectRelativeDir = ''
) {
  const repoRoot = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'adapter-compat-'))
  );
  const projectDir = path.join(repoRoot, projectRelativeDir);
  const distDir = path.join(projectDir, '.next');
  const outputDir = path.join(distDir, 'output');
  await fs.mkdir(distDir, { recursive: true });

  const write = async (
    relPath: string,
    content: string | Buffer = 'module.exports = {};'
  ) => {
    const filePath = path.join(projectDir, relPath);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, content);
    return filePath;
  };

  try {
    await fs.symlink(
      path.join(packageDir, 'node_modules'),
      path.join(projectDir, 'node_modules'),
      'junction'
    );
    await write(
      'package.json',
      JSON.stringify({ name: 'compat-app', engines: { node: '22.x' } })
    );
    await write(
      '.next/routes-manifest.json',
      '{"version":3,"headers":[{"source":"/a","headers":[{"key":"x","value":"1"}]}],"deploymentId":"dpl_123","dynamicRoutes":[],"staticRoutes":[]}'
    );

    const defaultChunk = await write(
      '.next/static/chunks/default-main.js',
      'console.log("chunk");'
    );

    const createBaseContext = async (basePath = ''): Promise<BuildContext> => ({
      config: { ...structuredClone(defaultConfig), basePath },
      projectDir,
      repoRoot,
      distDir,
      nextVersion: '16.6.0-canary.18',
      buildId: 'compat-build-1',
      routing: {
        beforeMiddleware: [],
        middlewareMatchers: [],
        beforeFiles: [],
        afterFiles: [],
        fallback: [],
        dynamicRoutes: [],
        onMatch: [],
        shouldNormalizeNextData: false,
        rsc: { ...defaultRsc },
      },
      outputs: {
        appPages: [],
        appRoutes: [],
        pages: [],
        pagesApi: [],
        staticFiles: [
          {
            id: 'default-chunk',
            type: AdapterOutputType.STATIC_FILE,
            pathname: `${basePath}/_next/static/chunks/default-main.js`,
            filePath: defaultChunk,
          },
        ],
        prerenders: [],
      },
    });

    const compareOnBuildComplete: FixtureHelpers['compareOnBuildComplete'] =
      async (ctx, opts) => {
        // Clone before running TS so in-place mutations (like assetsHashes)
        // cannot leak into the Go run while preserving alias identity per run.
        const tsCtx = structuredClone(ctx);
        const goCtx = structuredClone(ctx);

        await runWithMode('ts', (adapter) => adapter.onBuildComplete(tsCtx));
        const tsSnapshot = await snapshotOutput(outputDir);
        const tsDeterministicManifest = await fs
          .readFile(path.join(distDir, 'routes-manifest-deterministic.json'))
          .catch(() => undefined);
        if (opts?.verifyAfterRun) {
          await opts.verifyAfterRun({ mode: 'ts', outputDir, distDir });
        }

        await fs.rm(outputDir, { recursive: true, force: true });
        await fs
          .rm(path.join(distDir, 'routes-manifest-deterministic.json'), {
            force: true,
          })
          .catch(() => {});

        await runWithMode('go', (adapter) => adapter.onBuildComplete(goCtx));
        const goSnapshot = await snapshotOutput(outputDir);
        const goDeterministicManifest = await fs
          .readFile(path.join(distDir, 'routes-manifest-deterministic.json'))
          .catch(() => undefined);
        if (opts?.verifyAfterRun) {
          await opts.verifyAfterRun({ mode: 'go', outputDir, distDir });
        }

        expect(goSnapshot).toEqual(tsSnapshot);
        expect(goDeterministicManifest).toEqual(tsDeterministicManifest);
        return goSnapshot;
      };

    const compareRejection: FixtureHelpers['compareRejection'] = async (
      ctx,
      expectedMessage
    ) => {
      const tsCtx = structuredClone(ctx);
      const goCtx = structuredClone(ctx);
      await expect(
        runWithMode('ts', (adapter) => adapter.onBuildComplete(tsCtx))
      ).rejects.toThrow(expectedMessage);
      await fs.rm(outputDir, { recursive: true, force: true });
      await expect(
        runWithMode('go', (adapter) => adapter.onBuildComplete(goCtx))
      ).rejects.toThrow(expectedMessage);
    };

    await fn({
      repoRoot,
      projectDir,
      distDir,
      outputDir,
      write,
      createBaseContext,
      compareOnBuildComplete,
      compareRejection,
    });
  } finally {
    await fs.rm(repoRoot, { recursive: true, force: true });
  }
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('dual-adapter compatibility: getCapabilities and afterCacheBypass', () => {
  const cases = [
    {
      name: 'cacheComponents disabled with default pattern',
      cacheComponents: false,
      htmlLimitedBots: 'Googlebot|Discordbot',
      expectPolicy: false,
      expectWarning: false,
    },
    {
      name: 'cacheComponents disabled with oversized pattern',
      cacheComponents: false,
      htmlLimitedBots: 'x'.repeat(5121),
      expectPolicy: false,
      expectWarning: false,
    },
    {
      name: 'cacheComponents enabled with empty pattern',
      cacheComponents: true,
      htmlLimitedBots: '',
      expectPolicy: true,
      expectWarning: false,
    },
    {
      name: 'cacheComponents enabled with custom pattern',
      cacheComponents: true,
      htmlLimitedBots: 'MyBot|Discordbot',
      expectPolicy: true,
      expectWarning: false,
    },
    {
      name: 'cacheComponents enabled at exact 5120 ASCII byte limit',
      cacheComponents: true,
      htmlLimitedBots: 'x'.repeat(5120),
      expectPolicy: true,
      expectWarning: false,
    },
    {
      name: 'cacheComponents enabled above 5120 ASCII byte limit',
      cacheComponents: true,
      htmlLimitedBots: 'x'.repeat(5121),
      expectPolicy: false,
      expectWarning: true,
    },
    {
      name: 'cacheComponents enabled at exact 5120 UTF-8 byte limit',
      cacheComponents: true,
      htmlLimitedBots: 'é'.repeat(2560),
      expectPolicy: true,
      expectWarning: false,
    },
    {
      name: 'cacheComponents enabled above 5120 UTF-8 byte limit',
      cacheComponents: true,
      htmlLimitedBots: `${'é'.repeat(2560)}x`,
      expectPolicy: false,
      expectWarning: true,
    },
  ];

  it.each(cases)(
    'matches getCapabilities, warnings, and config.json afterCacheBypass for $name',
    async ({
      cacheComponents,
      htmlLimitedBots,
      expectPolicy,
      expectWarning,
    }) => {
      await withDualFixture(
        async ({ createBaseContext, compareOnBuildComplete }) => {
          const ctx = await createBaseContext();
          ctx.config.cacheComponents = cacheComponents;
          ctx.config.htmlLimitedBots = htmlLimitedBots;
          ctx.config.configFileName = 'next.config.ts';

          const captureCapabilities = async (mode: 'ts' | 'go') => {
            const warnings: string[] = [];
            const spy = vi
              .spyOn(console, 'warn')
              .mockImplementation((...args) => {
                warnings.push(args.map(String).join(' '));
              });
            try {
              const caps = await runWithMode(mode, (adapter) =>
                adapter.getCapabilities({
                  config: structuredClone(ctx.config),
                } as CapabilitiesContext)
              );
              return { caps, warnings };
            } finally {
              spy.mockRestore();
            }
          };

          const tsCaps = await captureCapabilities('ts');
          const goCaps = await captureCapabilities('go');
          expect(goCaps).toEqual(tsCaps);
          expect(goCaps.caps).toEqual({
            supportsHtmlLimitedBotPrerenders: expectPolicy,
            supportsPrerenderMethodBypass: true,
            minimalModeOnly: true,
          });
          expect(goCaps.warnings.length).toBe(expectWarning ? 1 : 0);

          const snapshot = await compareOnBuildComplete(ctx);
          const configEntry = snapshot.entries['config.json'];
          expect(configEntry?.kind).toBe('json');
          const configJson =
            configEntry?.kind === 'json'
              ? (configEntry.value as Record<string, unknown>)
              : {};
          if (expectPolicy) {
            expect(configJson.afterCacheBypass).toEqual([
              {
                name: 'HTML Limited Bots',
                hasAll: [
                  {
                    type: 'request.header',
                    key: 'user-agent',
                    value: { re: htmlLimitedBots },
                  },
                  {
                    type: 'cache.response.header',
                    key: 'x-next-prelude-metadata',
                    value: { eq: '0' },
                  },
                ],
              },
            ]);
          } else {
            expect(configJson).not.toHaveProperty('afterCacheBypass');
          }
        }
      );
    }
  );
});

describe('dual-adapter compatibility: modifyConfig', () => {
  it.each([
    {
      name: 'production build with CI, immutable assets, salt, skew fallback, and preview toolbar',
      phase: PHASE_PRODUCTION_BUILD,
      env: {
        CI: '1',
        VERCEL_IMMUTABLE_STATIC_FILES_ENABLED: '1',
        VERCEL_HASH_SALT: 'salt-1',
        VERCEL_SKEW_PROTECTION_ENABLED: '1',
        VERCEL_DEPLOYMENT_ID: 'dpl_fallback',
        VERCEL_PREVIEW_COMMENTS_ENABLED: '1',
        VERCEL_PREVIEW_COMMENTS_OPT_IN: '1',
        VERCEL_ENV: 'preview',
      },
      initialConfig: {
        experimental: { outputHashSalt: 'base-' },
      },
    },
    {
      name: 'production build toolbar on production env without skew protection',
      phase: PHASE_PRODUCTION_BUILD,
      env: {
        VERCEL_IMMUTABLE_STATIC_FILES_ENABLED: '0',
        VERCEL_PREVIEW_COMMENTS_ENABLED: '1',
        VERCEL_PREVIEW_COMMENTS_OPT_IN: '0',
        VERCEL_SKEW_PROTECTION_ENABLED: '0',
        VERCEL_ENV: 'production',
      },
      initialConfig: {
        deploymentId: 'existing-id',
        experimental: { supportsImmutableAssets: false },
      },
    },
    {
      name: 'non-production phase leaves build-only settings untouched',
      phase: 'phase-development-server',
      env: {
        CI: '1',
        VERCEL_IMMUTABLE_STATIC_FILES_ENABLED: '1',
        VERCEL_SKEW_PROTECTION_ENABLED: '1',
        VERCEL_DEPLOYMENT_ID: 'dpl_dev',
        VERCEL_PREVIEW_COMMENTS_ENABLED: '1',
      },
      initialConfig: {
        experimental: {},
      },
    },
  ])(
    'produces identical config, env mutations, and generated scripts for $name',
    async ({ phase, env, initialConfig }) => {
      await withDualFixture(async ({ projectDir }) => {
        const runModify = async (mode: 'ts' | 'go', subDir: string) => {
          const dir = path.join(projectDir, subDir);
          await fs.mkdir(dir, { recursive: true });
          const savedEnv: Record<string, string | undefined> = {};
          const keys = [
            'CI',
            'TURBO_ENGINE_READ_CONCURRENCY',
            'VERCEL_IMMUTABLE_STATIC_FILES_ENABLED',
            'VERCEL_HASH_SALT',
            'VERCEL_SKEW_PROTECTION_ENABLED',
            'VERCEL_DEPLOYMENT_ID',
            'NEXT_DEPLOYMENT_ID',
            'VERCEL_PREVIEW_COMMENTS_ENABLED',
            'VERCEL_PREVIEW_COMMENTS_OPT_IN',
            'VERCEL_ENV',
          ];
          for (const key of keys) {
            savedEnv[key] = process.env[key];
            if (key in env) {
              process.env[key] = env[key as keyof typeof env];
            } else {
              delete process.env[key];
            }
          }
          try {
            const config = {
              ...structuredClone(defaultConfig),
              ...structuredClone(initialConfig),
              experimental: {
                ...structuredClone(defaultConfig.experimental),
                ...structuredClone(initialConfig.experimental),
              },
            };
            const result = await runWithMode(mode, (adapter) =>
              adapter.modifyConfig(config as ModifyConfigArgs[0], {
                phase: phase as ModifyConfigArgs[1]['phase'],
                nextVersion: '16.6.0-canary.18',
                projectDir: dir,
              })
            );
            const toolbarScript = await fs
              .readFile(
                path.join(dir, '.vercel/adapter-toolbar-script.js'),
                'utf8'
              )
              .catch(() => undefined);
            return {
              result,
              turboConcurrency: process.env.TURBO_ENGINE_READ_CONCURRENCY,
              toolbarScript,
            };
          } finally {
            for (const key of keys) {
              if (savedEnv[key] === undefined) delete process.env[key];
              else process.env[key] = savedEnv[key];
            }
          }
        };

        const tsOut = await runModify('ts', 'run-ts');
        const goOut = await runModify('go', 'run-go');
        expect(goOut).toEqual(tsOut);
      });
    }
  );
});

describe('dual-adapter compatibility: routing, images, error pages, and config.json', () => {
  it.each([
    {
      name: 'all redirect statuses, headers, rewrites, onMatch, images, and 404/500 pages',
      basePath: '',
      trailingSlash: false,
      i18n: undefined,
      errorPages: ['404', '500'] as const,
      shouldNormalizeNextData: true,
    },
    {
      name: 'basePath with trailingSlash, _not-found precedence, and custom images',
      basePath: '/portal',
      trailingSlash: true,
      i18n: undefined,
      errorPages: ['_not-found'] as const,
      shouldNormalizeNextData: false,
    },
    {
      name: 'i18n domains with http/https, localeDetection enabled, and 404/500',
      basePath: '',
      trailingSlash: false,
      i18n: {
        locales: ['en', 'fr', 'de'],
        defaultLocale: 'en',
        domains: [
          { domain: 'example.com', defaultLocale: 'en' },
          {
            domain: 'example.de',
            defaultLocale: 'de',
            locales: ['fr'],
            http: true,
          },
        ],
      },
      errorPages: ['404', '500'] as const,
      shouldNormalizeNextData: true,
    },
    {
      name: 'i18n with basePath, trailingSlash, localeDetection disabled, and no 404/500 (fallback to _error)',
      basePath: '/app',
      trailingSlash: true,
      i18n: {
        locales: ['en', 'ja'],
        defaultLocale: 'en',
        localeDetection: false as const,
      },
      errorPages: [] as const,
      shouldNormalizeNextData: true,
    },
  ])(
    'matches full routing and config.json output for $name',
    async ({
      basePath,
      trailingSlash,
      i18n,
      errorPages,
      shouldNormalizeNextData,
    }) => {
      await withDualFixture(
        async ({ write, createBaseContext, compareOnBuildComplete }) => {
          const ctx = await createBaseContext(basePath);
          ctx.config.trailingSlash = trailingSlash;
          if (i18n) ctx.config.i18n = i18n;
          ctx.config.images = {
            ...ctx.config.images,
            deviceSizes: [640, 1080],
            imageSizes: [16, 32],
            formats: ['image/avif', 'image/webp'],
            qualities: [75, 90],
            minimumCacheTTL: 120,
            dangerouslyAllowSVG: true,
            remotePatterns: [
              {
                protocol: 'https',
                hostname: 'cdn.example.com',
                pathname: '/img/**',
              },
            ],
            localPatterns: [{ pathname: '/assets/**' }],
          };

          await write('app/page.tsx');
          await write('pages/legacy.tsx');
          const appPageFile = await write('.next/server/app/page.js');
          const legacyPageFile = await write('.next/server/pages/legacy.js');
          const staticHtml = await write(
            '.next/server/pages/about.html',
            '<html>about</html>'
          );

          ctx.outputs.appPages = [
            {
              id: 'app-index',
              type: AdapterOutputType.APP_PAGE,
              runtime: 'nodejs',
              pathname: basePath || '/',
              sourcePage: '/page',
              filePath: appPageFile,
              assets: {},
              assetsHashes: {},
              config: {},
            },
          ];
          ctx.outputs.pages = [
            {
              id: 'legacy',
              type: AdapterOutputType.PAGES,
              runtime: 'nodejs',
              pathname: `${basePath}/legacy`,
              sourcePage: '/legacy',
              filePath: legacyPageFile,
              assets: {},
              assetsHashes: {},
              config: {},
            },
          ];
          ctx.outputs.staticFiles.push({
            id: 'about-html',
            type: AdapterOutputType.STATIC_FILE,
            pathname: `${basePath}/about`,
            filePath: staticHtml,
            immutableHash: 'imm-about',
          });

          for (const errPage of errorPages) {
            const errFile = await write(
              `.next/server/pages/${errPage}.html`,
              `<html>${errPage}</html>`
            );
            ctx.outputs.staticFiles.push({
              id: `static-${errPage}`,
              type: AdapterOutputType.STATIC_FILE,
              pathname: `${basePath}/${errPage}`,
              filePath: errFile,
            });
          }

          ctx.routing = {
            ...ctx.routing,
            shouldNormalizeNextData,
            beforeMiddleware: [
              {
                sourceRegex: '^/prio-redir$',
                status: 308,
                headers: { Location: '/target' },
                priority: true,
              },
              {
                sourceRegex: '^/redir-301$',
                status: 301,
                headers: { Location: '/moved' },
                has: [{ type: 'query', key: 'go' }],
              },
              {
                sourceRegex: '^/redir-302$',
                status: 302,
                headers: { Location: '/temp' },
              },
              {
                sourceRegex: '^/redir-303$',
                status: 303,
                headers: { Location: '/see-other' },
              },
              {
                sourceRegex: '^/redir-307$',
                status: 307,
                headers: { Location: '/temp-307' },
                missing: [{ type: 'cookie', key: 'bypass' }],
              },
              {
                sourceRegex: '^/prio-hdr$',
                headers: { 'x-prio': '1' },
                priority: true,
              },
              {
                sourceRegex: '^/norm-hdr$',
                headers: { 'x-norm': '2' },
              },
            ],
            beforeFiles: [
              {
                sourceRegex: '^/before-rw(?:\\/)?$',
                destination: '/legacy?a=1&nxtPfoo=bar&nxtIbar=baz#sec',
              },
              {
                sourceRegex: '^/before-hdr$',
                headers: { 'x-bf': 'yes' },
              },
            ],
            afterFiles: [
              {
                sourceRegex: '^/after-rw(?:\\/)?$',
                destination: '/legacy?keep=yes&nxtPslug=x',
              },
              {
                sourceRegex: '^/after-ext(?:\\/)?$',
                destination: 'https://external.example.com/path?q=1',
              },
            ],
            fallback: [
              {
                sourceRegex: '^/fb(?:\\/)?$',
                destination: '/legacy',
              },
            ],
            dynamicRoutes: [
              {
                sourceRegex:
                  '^/_next/data/compat-build-1/posts/([^/]+)\\.json$',
                destination: '/_next/data/compat-build-1/posts/[id].json?id=$1',
              },
              {
                sourceRegex: '^/posts/([^/]+)$',
                destination: '/posts/[id]?id=$1',
              },
            ],
            onMatch: [
              {
                sourceRegex: '^/legacy$',
                headers: { 'x-on-match': '1' },
              },
              {
                sourceRegex: '^/on-match-dest$',
                destination: '/legacy',
                headers: { 'x-on-match-dest': '1' },
              },
            ],
          };

          const snapshot = await compareOnBuildComplete(ctx);
          const configJson = snapshot.entries['config.json'];
          expect(configJson?.kind).toBe('json');
          if (configJson?.kind === 'json') {
            const routes = (
              configJson.value as { routes: Array<{ src?: string }> }
            ).routes;
            // Verify /index.action removal (#196) on both adapters.
            expect(routes.some((r) => r.src?.includes('index(\\.action'))).toBe(
              false
            );
            expect(routes.some((r) => r.src?.endsWith('/index\\.rsc'))).toBe(
              true
            );
          }
        }
      );
    }
  );
});

describe('dual-adapter compatibility: static files, public files, and hard-linking', () => {
  it('matches hard-linking, duplicate destinations, shared files, public overwrites, and symlinks', async () => {
    await withDualFixture(
      async ({
        write,
        projectDir,
        createBaseContext,
        compareOnBuildComplete,
      }) => {
        const ctx = await createBaseContext();

        // Public folder with regular file, nested file, binary data, symlink, and a directory that a static output overwrites.
        await write('public/robots.txt', 'User-agent: *\n');
        await write(
          'public/bin/data.bin',
          Buffer.from([0, 1, 2, 255, 254, 128])
        );
        await write(
          'public/feed/stale.txt',
          'directory entry replaced by static file'
        );
        if (process.platform !== 'win32') {
          await fs.symlink(
            'robots.txt',
            path.join(projectDir, 'public/robots-link.txt')
          );
        }

        const dupErrorHtml = await write(
          '.next/server/pages/en/404.html',
          '<html>404</html>'
        );
        const sharedRsc = await write(
          '.next/server/rsc-placeholder.json',
          '{}'
        );
        const feedBody = await write('.next/server/app/feed.body', '<rss/>');

        ctx.outputs.staticFiles.push(
          // Duplicate destinations listed 3 times concurrently (Next.js i18n error pages).
          {
            id: 'err-1',
            type: AdapterOutputType.STATIC_FILE,
            pathname: '/en/404',
            filePath: dupErrorHtml,
          },
          {
            id: 'err-2',
            type: AdapterOutputType.STATIC_FILE,
            pathname: '/en/404',
            filePath: dupErrorHtml,
          },
          {
            id: 'err-3',
            type: AdapterOutputType.STATIC_FILE,
            pathname: '/en/404',
            filePath: dupErrorHtml,
          },
          // One source file linked to multiple destinations.
          {
            id: 'about-rsc',
            type: AdapterOutputType.STATIC_FILE,
            pathname: '/about.rsc',
            filePath: sharedRsc,
          },
          {
            id: 'contact-rsc',
            type: AdapterOutputType.STATIC_FILE,
            pathname: '/contact.rsc',
            filePath: sharedRsc,
          },
          // Overwrites directory copied from public/feed/.
          {
            id: 'feed',
            type: AdapterOutputType.STATIC_FILE,
            pathname: '/feed',
            filePath: feedBody,
          }
        );

        await compareOnBuildComplete(ctx, {
          verifyAfterRun: async ({ outputDir }) => {
            expect(
              await isSameFile(
                path.join(outputDir, 'static/en/404.html'),
                dupErrorHtml
              )
            ).toBe(true);
            expect(
              await isSameFile(
                path.join(outputDir, 'static/about.rsc'),
                sharedRsc
              )
            ).toBe(true);
            expect(
              await isSameFile(
                path.join(outputDir, 'static/contact.rsc'),
                sharedRsc
              )
            ).toBe(true);
            expect(
              await isSameFile(path.join(outputDir, 'static/feed'), feedBody)
            ).toBe(true);
            // Public files remain copies, not hard links.
            expect(
              await isSameFile(
                path.join(outputDir, 'static/robots.txt'),
                path.join(projectDir, 'public/robots.txt')
              )
            ).toBe(false);
          },
        });
      }
    );
  });
});

describe('dual-adapter compatibility: Node, Edge, metadata routes, and monorepo functions', () => {
  it('matches Node functions with metadata route file parent (ENOTDIR), Pages _error merging, .env files, missing hashes, and Edge WASM/assets', async () => {
    await withDualFixture(
      async ({ write, createBaseContext, compareOnBuildComplete }) => {
        vi.stubEnv('VERCEL_FUNCTION_REGIONS', 'fra1,iad1');
        vi.stubEnv(
          'NEXT_ADAPTER_VERCEL_CONFIG',
          JSON.stringify({
            functions: {
              'app/**': { memory: 1536, maxDuration: 30 },
              'pages/api/**': { maxDuration: 15 },
            },
          })
        );
        const ctx = await createBaseContext();

        // Metadata file as parent of generated route (/favicon.ico/route -> ENOTDIR in isDirectory).
        await write('app/favicon.ico', Buffer.from([0, 0, 1, 0]));
        await write('pages/home.tsx');
        await write('pages/_error.tsx');
        await write('pages/api/no-hashes.ts');
        await write('.env', 'A=1\n');
        await write('.env.production.local', 'B=2\n');

        const faviconRouteFile = await write(
          '.next/server/app/favicon.ico/route.js'
        );
        const homeFile = await write('.next/server/pages/home.js');
        const errorFile = await write('.next/server/pages/_error.js');
        const errorAsset = await write('.next/server/chunks/error-dep.js');
        const noHashFile = await write('.next/server/pages/api/no-hashes.js');
        const edgeFile = await write(
          '.next/server/edge.js',
          `globalThis.ok = 1;\n//# sourceMappingURL=data:application/json;base64,${Buffer.from('{}').toString('base64')}\n`
        );
        const edgeChunk = await write(
          '.next/server/edge-chunk.js',
          'globalThis.chunk = 2;'
        );
        const edgeBinary = await write(
          '.next/server/font.ttf',
          Buffer.from([1, 2, 3, 4])
        );
        const edgeWasmNamed = await write(
          '.next/server/og.wasm',
          Buffer.from([0, 97, 115, 109])
        );
        const edgeWasmOther = await write(
          '.next/server/plain.wasm',
          Buffer.from([0, 97, 115, 109, 1])
        );
        const edgeMwFile = await write(
          '.next/server/edge-mw.js',
          'globalThis.mw = true;'
        );

        ctx.outputs.appRoutes = [
          {
            id: 'favicon',
            type: AdapterOutputType.APP_ROUTE,
            runtime: 'nodejs',
            pathname: '/favicon.ico',
            sourcePage: '/favicon.ico/route',
            filePath: faviconRouteFile,
            assets: {},
            assetsHashes: {},
            config: {},
          },
          {
            id: 'edge-route',
            type: AdapterOutputType.APP_ROUTE,
            runtime: 'edge',
            pathname: '/api/edge-wasm',
            sourcePage: '/api/edge-wasm/route',
            filePath: edgeFile,
            assets: {
              'chunk.js': edgeChunk,
              'font.ttf': edgeBinary,
            },
            wasmAssets: {
              wasm_og: edgeWasmNamed,
              plain_mod: edgeWasmOther,
            },
            config: {
              preferredRegion: ['home', 'sfo1'],
              env: { EDGE_FLAG: 'enabled' },
            },
          },
        ];
        ctx.outputs.pages = [
          {
            id: 'home',
            type: AdapterOutputType.PAGES,
            runtime: 'nodejs',
            pathname: '/home',
            sourcePage: '/home',
            filePath: homeFile,
            assets: {},
            assetsHashes: {},
            config: {},
          },
          {
            id: '_error',
            type: AdapterOutputType.PAGES,
            runtime: 'nodejs',
            pathname: '/_error',
            sourcePage: '/_error',
            filePath: errorFile,
            assets: { 'chunks/error-dep.js': errorAsset },
            assetsHashes: { 'chunks/error-dep.js': 'err-dep-hash' },
            config: {},
          },
        ];
        ctx.outputs.pagesApi = [
          {
            id: 'no-hashes',
            type: AdapterOutputType.PAGES_API,
            runtime: 'nodejs',
            pathname: '/api/no-hashes',
            sourcePage: '/api/no-hashes',
            filePath: noHashFile,
            assets: {},
            config: { maxDuration: 45 },
          } as BuildContext['outputs']['pagesApi'][number],
        ];
        ctx.outputs.middleware = {
          id: 'middleware',
          type: AdapterOutputType.MIDDLEWARE,
          runtime: 'edge',
          pathname: '/middleware',
          sourcePage: 'middleware',
          filePath: edgeMwFile,
          assets: {},
          config: {
            matchers: [{ sourceRegex: '^/api/.*$', source: '/api/:path*' }],
            preferredRegion: 'global',
          },
        };

        const snapshot = await compareOnBuildComplete(ctx);
        expect(
          snapshot.entries['functions/favicon.ico.func/.vc-config.json']
        ).toBeDefined();
        expect(
          snapshot.entries['functions/api/no-hashes.func/.vc-config.json']
        ).toMatchObject({
          kind: 'json',
          value: expect.objectContaining({ maxDuration: 45 }),
        });
        const noHashCfg =
          snapshot.entries['functions/api/no-hashes.func/.vc-config.json'];
        if (noHashCfg?.kind === 'json') {
          expect(noHashCfg.value).not.toHaveProperty('fileHashes');
        }
        expect(
          snapshot.entries['functions/middleware.func/.vc-config.json']
        ).toMatchObject({
          kind: 'json',
          value: expect.objectContaining({ regions: 'all' }),
        });
      },
      'apps/web'
    );
  });
});

describe('dual-adapter compatibility: prerenders (onMiss, initialMetadata, fallbacks, hard-links, PPR)', () => {
  it('matches the complete onMiss/initialMetadata matrix, postponed state, symlinks, duplicates, and hard-linked fallbacks', async () => {
    await withDualFixture(
      async ({ write, createBaseContext, compareOnBuildComplete }) => {
        const ctx = await createBaseContext();
        await write('app/blog/page.tsx');
        await write('app/api/data/route.ts');

        const pageFile = await write('.next/server/app/blog/page.js');
        const routeFile = await write('.next/server/app/api/data/route.js');
        const sharedHtml = await write(
          '.next/server/app/blog.html',
          '<!doctype html><html><body>hello</body></html>'
        );
        const rscFile = await write(
          '.next/server/app/blog.rsc',
          '0:["$@1",[]]\n'
        );

        ctx.outputs.appPages = [
          {
            id: 'blog-parent',
            type: AdapterOutputType.APP_PAGE,
            runtime: 'nodejs',
            pathname: '/blog',
            sourcePage: '/blog/page',
            filePath: pageFile,
            assets: {},
            assetsHashes: {},
            config: {},
          },
        ];
        ctx.outputs.appRoutes = [
          {
            id: 'data-parent',
            type: AdapterOutputType.APP_ROUTE,
            runtime: 'nodejs',
            pathname: '/api/data',
            sourcePage: '/api/data/route',
            filePath: routeFile,
            assets: {},
            assetsHashes: {},
            config: {},
          },
        ];

        const postponedState = '46[["nav","Doppelgänger"]]';
        ctx.outputs.prerenders = [
          // 1. Complete static page with hard-linked HTML fallback + duplicate entry.
          {
            id: 'p-static-1',
            type: AdapterOutputType.PRERENDER,
            pathname: '/blog/static',
            parentOutputId: 'blog-parent',
            parentFallbackMode: false,
            groupId: 1,
            routeType: 'page',
            response: 'complete',
            compute: 'static',
            htmlSize: 512,
            config: {
              allowQuery: ['slug'],
              allowHeader: ['x-custom'],
              bypassToken: 'tok-1',
              bypassFor: [{ type: 'method', value: 'POST' }],
            },
            fallback: {
              filePath: sharedHtml,
              initialRevalidate: 60,
              initialExpiration: 3600,
              initialStatus: 200,
              initialHeaders: { 'content-type': 'text/html; charset=utf-8' },
            },
          },
          {
            id: 'p-static-1-dup',
            type: AdapterOutputType.PRERENDER,
            pathname: '/blog/static',
            parentOutputId: 'blog-parent',
            parentFallbackMode: false,
            groupId: 1,
            routeType: 'page',
            response: 'complete',
            compute: 'static',
            htmlSize: 512,
            config: {
              allowQuery: ['slug'],
              allowHeader: ['x-custom'],
              bypassToken: 'tok-1',
              bypassFor: [{ type: 'method', value: 'POST' }],
            },
            fallback: {
              filePath: sharedHtml,
              initialRevalidate: 60,
              initialExpiration: 3600,
              initialStatus: 200,
              initialHeaders: { 'content-type': 'text/html; charset=utf-8' },
            },
          },
          // 2. Blocking compute -> onMiss: 'sync', shared fallback file with p-static-1.
          {
            id: 'p-blocking',
            type: AdapterOutputType.PRERENDER,
            pathname: '/blog/blocking',
            parentOutputId: 'blog-parent',
            groupId: 2,
            routeType: 'page',
            response: 'empty',
            compute: 'blocking',
            config: { allowQuery: [] },
            fallback: {
              filePath: sharedHtml,
              initialRevalidate: false,
              initialHeaders: { 'content-type': 'text/html; charset=utf-8' },
            },
          },
          // 3. Resuming compute with htmlSize: 0 and UTF-8 postponedState HTML fallback.
          {
            id: 'p-resuming',
            type: AdapterOutputType.PRERENDER,
            pathname: '/blog/ppr',
            parentOutputId: 'blog-parent',
            groupId: 3,
            routeType: 'shell',
            response: 'initial',
            compute: 'resuming',
            htmlSize: 0,
            config: { allowQuery: [], partialFallback: true },
            fallback: {
              filePath: sharedHtml,
              postponedState,
              initialRevalidate: 0,
            },
            pprChain: { headers: { 'next-resume': '1' } },
          },
          // 4. Dynamic compute RSC with postponedState and file.
          {
            id: 'p-dynamic-rsc',
            type: AdapterOutputType.PRERENDER,
            pathname: '/blog/ppr.rsc',
            parentOutputId: 'blog-parent',
            groupId: 3,
            routeType: 'shell',
            response: 'empty',
            compute: 'dynamic',
            config: { allowQuery: [] },
            fallback: {
              filePath: rscFile,
              postponedState,
            },
          },
          // 5. Postponed state without file and empty allowQuery.
          {
            id: 'p-state-only',
            type: AdapterOutputType.PRERENDER,
            pathname: '/blog/state-only.rsc',
            parentOutputId: 'blog-parent',
            groupId: 4,
            config: { allowQuery: [] },
            fallback: {
              postponedState,
            },
          },
          // 6. Route Handler prerender -> omits onMiss, preserves initialMetadata without htmlSize.
          {
            id: 'p-route-handler',
            type: AdapterOutputType.PRERENDER,
            pathname: '/api/data',
            parentOutputId: 'data-parent',
            groupId: 5,
            routeType: 'route',
            response: 'complete',
            compute: 'static',
            config: {},
          },
          // 7. Unclassified prerender -> omits both onMiss and initialMetadata.
          {
            id: 'p-unclassified',
            type: AdapterOutputType.PRERENDER,
            pathname: '/blog/legacy',
            parentOutputId: 'blog-parent',
            groupId: 6,
            config: {},
          },
        ];

        await compareOnBuildComplete(ctx, {
          verifyAfterRun: async ({ outputDir }) => {
            // Hard-linked fallbacks share inode with source file on both adapters.
            expect(
              await isSameFile(
                path.join(
                  outputDir,
                  'functions/blog/static.prerender-fallback.html'
                ),
                sharedHtml
              )
            ).toBe(true);
            expect(
              await isSameFile(
                path.join(
                  outputDir,
                  'functions/blog/blocking.prerender-fallback.html'
                ),
                sharedHtml
              )
            ).toBe(true);
            // Postponed fallback is newly synthesized, not linked to source.
            expect(
              await isSameFile(
                path.join(
                  outputDir,
                  'functions/blog/ppr.prerender-fallback.html'
                ),
                sharedHtml
              )
            ).toBe(false);
          },
        });
      }
    );
  });
});

describe('dual-adapter compatibility: hosted Go functions (packager protocol v2)', () => {
  it.each([
    { name: 'registry container + executable proxy.go', ociLayout: false },
    {
      name: 'staged OCI layout container + executable proxy.go',
      ociLayout: true,
    },
  ])(
    'matches mixed Go/Node/Edge outputs and packager lifecycle for $name',
    async ({ ociLayout }) => {
      await withDualFixture(
        async ({
          repoRoot,
          write,
          createBaseContext,
          compareOnBuildComplete,
        }) => {
          const ctx = await createBaseContext();
          await write('app/api/go-a/route.go', 'package main');
          await write('app/api/go-b/route.go', 'package main');
          await write('app/api/node/route.ts', 'export const GET = () => {}');
          await write('proxy.go', 'package main');

          const goBin = await write(
            '.next/server/go-route',
            'compiled-go-binary'
          );
          const proxyBin = await write(
            '.next/server/go-proxy',
            'compiled-go-proxy'
          );
          const launcherBin = await write('go-launcher', 'launcher-binary');
          const proxyAsset = await write('proxy-asset.txt', 'hello-proxy');
          await fs.chmod(proxyAsset, 0o640);
          const nodeFile = await write('.next/server/app/api/node/route.js');

          const layoutRoot = path.join(repoRoot, 'oci-layouts');
          const callsLog = path.join(repoRoot, 'packager-calls.jsonl');
          const packagerFile = path.join(repoRoot, 'packager.cjs');
          await fs.writeFile(
            packagerFile,
            `
          const fs = require('node:fs/promises');
          const path = require('node:path');
          const { createHash } = require('node:crypto');
          const record = (e) => fs.appendFile(${JSON.stringify(callsLog)}, JSON.stringify(e) + '\\n');
          exports.version = 2;
          exports.prepareGoFunction = async ({ userServerPath, type }) => {
            await record({ prepare: path.basename(userServerPath), type });
            if (type === 'middleware') {
              return {
                files: {
                  executable: { fsPath: ${JSON.stringify(launcherBin)}, mode: 0o755 },
                  'user-server': { fsPath: userServerPath, mode: 0o755 },
                },
              };
            }
            const data = await fs.readFile(userServerPath);
            const digest = createHash('sha256').update(data).digest('hex');
            if (${ociLayout}) {
              const dir = path.join(${JSON.stringify(layoutRoot)}, digest);
              await fs.mkdir(path.join(dir, 'blobs', 'sha256'), { recursive: true });
              await fs.writeFile(path.join(dir, 'oci-layout'), JSON.stringify({ imageLayoutVersion: '1.0.0' }));
              await fs.writeFile(path.join(dir, 'index.json'), JSON.stringify({ schemaVersion: 2 }));
              await fs.writeFile(path.join(dir, 'blobs', 'sha256', digest), data);
              return { handler: 'sha256:' + digest, image: { type: 'oci-layout', directory: dir } };
            }
            return { handler: 'registry.example.com/go@sha256:' + digest };
          };
          exports.close = async () => {
            await record({ close: true });
          };
        `
          );

          vi.stubEnv('NEXT_ADAPTER_VERCEL_GO_PACKAGER_PATH', packagerFile);
          vi.stubEnv(
            'NEXT_ADAPTER_VERCEL_CONFIG',
            JSON.stringify({
              functions: {
                'app/api/go-a/route.go': { maxDuration: 30, memory: 1024 },
              },
            })
          );

          ctx.outputs.appRoutes = [
            {
              id: 'go-a',
              type: AdapterOutputType.APP_ROUTE,
              runtime: 'go',
              pathname: '/api/go-a',
              sourcePage: '/api/go-a/route',
              filePath: goBin,
              assets: {},
              assetsHashes: {},
              config: { maxDuration: 45, preferredRegion: ['iad1'] },
            },
            {
              id: 'go-b',
              type: AdapterOutputType.APP_ROUTE,
              runtime: 'go',
              pathname: '/api/go-b',
              sourcePage: '/api/go-b/route',
              filePath: goBin,
              assets: {},
              assetsHashes: {},
              config: {},
            },
            {
              id: 'node-route',
              type: AdapterOutputType.APP_ROUTE,
              runtime: 'nodejs',
              pathname: '/api/node',
              sourcePage: '/api/node/route',
              filePath: nodeFile,
              assets: {},
              assetsHashes: {},
              config: {},
            },
          ] as unknown as BuildContext['outputs']['appRoutes'];
          ctx.outputs.middleware = {
            id: '/_middleware',
            type: AdapterOutputType.MIDDLEWARE,
            runtime: 'go',
            pathname: '/_middleware',
            sourcePage: '/proxy',
            filePath: proxyBin,
            assets: { 'data/proxy-asset.txt': proxyAsset },
            assetsHashes: {},
            config: {
              matchers: [
                {
                  source: '/api/:path*',
                  sourceRegex: '^/api/.*$',
                },
              ],
              maxDuration: 12,
            },
          } as unknown as BuildContext['outputs']['middleware'];
          ctx.routing.dynamicRoutes = [
            {
              source: '/api/go-a',
              sourceRegex: '^/api/go-a(?:/([^/]+))?$',
              destination: '/api/go-a?keep=1&nxtPid=$1&nxtIfoo=$1',
            } as BuildContext['routing']['dynamicRoutes'][number],
          ];

          const observedLogs: Record<'ts' | 'go', unknown[]> = {
            ts: [],
            go: [],
          };
          const snapshot = await compareOnBuildComplete(ctx, {
            verifyAfterRun: async ({ mode, outputDir }) => {
              const lines = (await fs.readFile(callsLog, 'utf8'))
                .trim()
                .split('\n')
                .map((line) => JSON.parse(line));
              observedLogs[mode] = lines;
              await fs.writeFile(callsLog, '');

              if (ociLayout) {
                const digest = createHash('sha256')
                  .update('compiled-go-binary')
                  .digest('hex');
                const blobA = path.join(
                  outputDir,
                  'functions/api/go-a.func/image/blobs/sha256',
                  digest
                );
                const blobB = path.join(
                  outputDir,
                  'functions/api/go-b.func/image/blobs/sha256',
                  digest
                );
                const stagedBlob = path.join(
                  layoutRoot,
                  digest,
                  'blobs/sha256',
                  digest
                );
                // Each function receives an independent copy of the staged OCI layout.
                expect(await isSameFile(blobA, blobB)).toBe(false);
                expect(await isSameFile(blobA, stagedBlob)).toBe(false);
              }
            },
          });

          expect(observedLogs.ts.at(-1)).toEqual({ close: true });
          expect(observedLogs.go.at(-1)).toEqual({ close: true });
          expect(observedLogs.go).toHaveLength(observedLogs.ts.length);
          expect(
            snapshot.entries['functions/api/go-a.func/.vc-config.json']
          ).toMatchObject({
            kind: 'json',
            value: expect.objectContaining({
              runtime: 'container',
              maxDuration: 45,
              memory: 1024,
              regions: ['iad1'],
            }),
          });
          expect(
            snapshot.entries['functions/_middleware.func/.vc-config.json']
          ).toMatchObject({
            kind: 'json',
            value: expect.objectContaining({
              runtime: 'executable',
              handler: 'executable',
              maxDuration: 12,
            }),
          });
        }
      );
    }
  );
});

describe('dual-adapter compatibility: error and rejection parity', () => {
  it('matches rejections for invalid runtimes, unsupported Go collections, prerender parents, and protocol v2 errors', async () => {
    await withDualFixture(
      async ({ repoRoot, write, createBaseContext, compareRejection }) => {
        const bin = await write('.next/server/go-bin', 'bin');
        const asset = await write('extra.txt', 'extra');
        await write('app/api/hello/route.go', 'package main');

        // 1. Unknown runtime.
        const unknownRuntime = await createBaseContext();
        unknownRuntime.outputs.appRoutes = [
          {
            id: 'unknown',
            type: AdapterOutputType.APP_ROUTE,
            runtime: 'python' as never,
            pathname: '/api/py',
            sourcePage: '/api/py/route',
            filePath: bin,
            assets: {},
            assetsHashes: {},
            config: {},
          },
        ];
        await compareRejection(
          unknownRuntime,
          'Unsupported Next.js adapter output runtime'
        );

        // 2. Go output in unsupported collection.
        const badCollection = await createBaseContext();
        badCollection.outputs.appPages = [
          {
            id: 'go-page',
            type: AdapterOutputType.APP_PAGE,
            runtime: 'go' as never,
            pathname: '/go',
            sourcePage: '/go/page',
            filePath: bin,
            assets: {},
            assetsHashes: {},
            config: {},
          },
        ];
        await compareRejection(
          badCollection,
          'Go appPages outputs are unsupported'
        );

        // 3. Go prerender parent.
        const goPrerender = await createBaseContext();
        goPrerender.outputs.appRoutes = [
          {
            id: 'go-route',
            type: AdapterOutputType.APP_ROUTE,
            runtime: 'go' as never,
            pathname: '/api/hello',
            sourcePage: '/api/hello/route',
            filePath: bin,
            assets: {},
            assetsHashes: {},
            config: {},
          },
        ];
        goPrerender.outputs.prerenders = [
          {
            id: 'p1',
            type: AdapterOutputType.PRERENDER,
            pathname: '/api/hello',
            parentOutputId: 'go-route',
            groupId: 1,
            config: {},
          },
        ];
        await compareRejection(goPrerender, 'cannot be prerender parents');

        // 4. v1 Go packager rejected.
        const v1Packager = path.join(repoRoot, 'v1-packager.cjs');
        await fs.writeFile(
          v1Packager,
          'exports.version = 1; exports.prepareGoFunction = () => ({});'
        );
        vi.stubEnv('NEXT_ADAPTER_VERCEL_GO_PACKAGER_PATH', v1Packager);
        const goCtx = await createBaseContext();
        goCtx.outputs.appRoutes = [
          {
            id: 'go-route',
            type: AdapterOutputType.APP_ROUTE,
            runtime: 'go' as never,
            pathname: '/api/hello',
            sourcePage: '/api/hello/route',
            filePath: bin,
            assets: {},
            assetsHashes: {},
            config: {},
          },
        ];
        await compareRejection(goCtx, 'expected protocol version 2');

        // 5. Container with separate assets rejected with go:embed hint.
        const v2Packager = path.join(repoRoot, 'v2-packager.cjs');
        await fs.writeFile(
          v2Packager,
          `exports.version = 2; exports.prepareGoFunction = async () => ({ handler: 'registry.example.com/go@sha256:abc' });`
        );
        vi.stubEnv('NEXT_ADAPTER_VERCEL_GO_PACKAGER_PATH', v2Packager);
        const goContainerWithAssets = await createBaseContext();
        goContainerWithAssets.outputs.appRoutes = [
          {
            id: 'go-route',
            type: AdapterOutputType.APP_ROUTE,
            runtime: 'go' as never,
            pathname: '/api/hello',
            sourcePage: '/api/hello/route',
            filePath: bin,
            assets: { 'data/extra.txt': asset },
            assetsHashes: {},
            config: {},
          },
        ];
        await compareRejection(
          goContainerWithAssets,
          /cannot include separate assets.*go:embed/
        );

        // 6. Missing prerender parent.
        const missingParent = await createBaseContext();
        missingParent.outputs.prerenders = [
          {
            id: 'orphan',
            type: AdapterOutputType.PRERENDER,
            pathname: '/orphan',
            parentOutputId: 'does-not-exist',
            groupId: 1,
            config: {},
          },
        ];
        await compareRejection(missingParent, /parent/i);
      }
    );
  });
});
