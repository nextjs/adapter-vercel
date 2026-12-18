import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import minimatch from 'minimatch';
import type { NextAdapter } from 'next';
import { AdapterOutputType } from 'next/constants';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { matchFunctionPatterns } from '../test/native-operations';

const require = createRequire(import.meta.url);
const packageDir = path.resolve(__dirname, '..');
const entrypointPath = path.join(packageDir, 'dist/index.js');
const { defaultConfig } = require('next/dist/server/config-shared');

type BuildContext = Parameters<NonNullable<NextAdapter['onBuildComplete']>>[0];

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

// Deterministic mulberry32 PRNG for reproducible CI fuzzing.
function createRng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state |= 0;
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(rng: () => number, values: readonly T[]): T {
  return values[Math.floor(rng() * values.length)];
}

function maybe(rng: () => number, probability = 0.5): boolean {
  return rng() < probability;
}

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
        entries[relPath] = relPath.endsWith('.json')
          ? { kind: 'json', value: JSON.parse(bytes.toString('utf8')), mode }
          : { kind: 'file', bytes, mode };
      }
    }
  }

  await walk(outputDir);
  return { entries, dirModes };
}

function loadEntrypoint(): Required<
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

async function runMode<T>(
  mode: 'ts' | 'go',
  fn: (adapter: ReturnType<typeof loadEntrypoint>) => Promise<T> | T
): Promise<T> {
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
    return await fn(loadEntrypoint());
  } finally {
    if (prevGo === undefined) delete process.env.NEXT_USE_GO_BUILDER;
    else process.env.NEXT_USE_GO_BUILDER = prevGo;
    if (prevBin === undefined) delete process.env.NEXT_ADAPTER_GO_BINARY;
    else process.env.NEXT_ADAPTER_GO_BINARY = prevBin;
  }
}

async function withDualWorkspace(
  fn: (helpers: {
    repoRoot: string;
    projectDir: string;
    distDir: string;
    outputDir: string;
    write: (relPath: string, content?: string | Buffer) => Promise<string>;
    createBaseContext: (basePath?: string) => Promise<BuildContext>;
    compare: (ctx: BuildContext) => Promise<OutputSnapshot>;
  }) => Promise<void>,
  options: { projectRelativeDir?: string; linkNodeModules?: boolean } = {}
) {
  const { projectRelativeDir = '', linkNodeModules = true } = options;
  const repoRoot = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'adapter-fuzz-'))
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
    if (linkNodeModules) {
      await fs.symlink(
        path.join(packageDir, 'node_modules'),
        path.join(projectDir, 'node_modules'),
        'junction'
      );
    }
    await write(
      'package.json',
      JSON.stringify({ name: 'fuzz-app', engines: { node: '22.x' } })
    );
    await write(
      '.next/routes-manifest.json',
      '{"version":3,"headers":[],"staticRoutes":[],"dynamicRoutes":[]}'
    );
    const defaultStatic = await write(
      '.next/static/chunks/default-main.js',
      'console.log("ok");'
    );

    const createBaseContext = async (basePath = ''): Promise<BuildContext> => ({
      config: { ...structuredClone(defaultConfig), basePath },
      projectDir,
      repoRoot,
      distDir,
      nextVersion: '16.6.0-canary.18',
      buildId: 'fuzz-build',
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
            filePath: defaultStatic,
          },
        ],
        prerenders: [],
      },
    });

    const compare = async (ctx: BuildContext): Promise<OutputSnapshot> => {
      const tsCtx = structuredClone(ctx);
      const goCtx = structuredClone(ctx);
      const manifestPath = path.join(
        distDir,
        'routes-manifest-deterministic.json'
      );

      await fs.rm(outputDir, { recursive: true, force: true });
      await fs.rm(manifestPath, { force: true }).catch(() => {});

      await runMode('ts', (adapter) => adapter.onBuildComplete(tsCtx));
      const tsSnapshot = await snapshotOutput(outputDir);
      const tsManifest = await fs.readFile(manifestPath).catch(() => undefined);

      await fs.rm(outputDir, { recursive: true, force: true });
      await fs.rm(manifestPath, { force: true }).catch(() => {});

      await runMode('go', (adapter) => adapter.onBuildComplete(goCtx));
      const goSnapshot = await snapshotOutput(outputDir);
      const goManifest = await fs.readFile(manifestPath).catch(() => undefined);

      expect(goSnapshot).toEqual(tsSnapshot);
      expect(goManifest).toEqual(tsManifest);
      return goSnapshot;
    };

    await fn({
      repoRoot,
      projectDir,
      distDir,
      outputDir,
      write,
      createBaseContext,
      compare,
    });
  } finally {
    await fs.rm(repoRoot, { recursive: true, force: true });
  }
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('dual-adapter parity regressions', () => {
  it('matches hyphenated BCP-47 i18n locales in 404/500 and all i18n routes', async () => {
    await withDualWorkspace(async ({ createBaseContext, compare }) => {
      for (const basePath of ['', '/docs']) {
        const ctx = await createBaseContext(basePath);
        ctx.config.trailingSlash = basePath !== '';
        ctx.config.i18n = {
          locales: ['en-US', 'fr-CA', 'zh-Hans', 'en.US'],
          defaultLocale: 'en-US',
          domains: [
            {
              domain: 'fr.example.com',
              defaultLocale: 'fr-CA',
              locales: ['zh-Hans'],
            },
          ],
        };
        const snapshot = await compare(ctx);
        const cfg = snapshot.entries['config.json'];
        expect(cfg?.kind).toBe('json');
        if (cfg?.kind === 'json') {
          const routes = (
            cfg.value as { routes: Array<{ src?: string; status?: number }> }
          ).routes;
          const r404 = routes.find(
            (r) => r.status === 404 && r.src?.includes('[/]?404/?')
          );
          const r500 = routes.find(
            (r) => r.status === 500 && r.src?.includes('[/]?500/?')
          );
          expect(r404?.src).toContain('en-US|fr-CA|zh-Hans|en\\.US');
          expect(r500?.src).toContain('en-US|fr-CA|zh-Hans|en\\.US');
        }
      }
    });
  });

  it('defers function rule validation errors until a rule actually matches and tolerates comment/empty patterns', async () => {
    await withDualWorkspace(async ({ write, createBaseContext, compare }) => {
      await write('app/api/ok/route.ts');
      const fnFile = await write('.next/server/ok.js');

      vi.stubEnv(
        'NEXT_ADAPTER_VERCEL_CONFIG',
        JSON.stringify({
          functions: {
            '#comment': { maxDuration: 10 },
            ' ': { maxDuration: 10 },
            '': { maxDuration: 10 },
            'pages/never-matched.ts': {
              triggers: [],
              experimentalTriggers: [],
            },
            'app/api/ok/route.ts': { maxDuration: 42 },
          },
        })
      );

      const ctx = await createBaseContext();
      ctx.outputs.appRoutes = [
        {
          id: 'ok',
          type: AdapterOutputType.APP_ROUTE,
          runtime: 'nodejs',
          pathname: '/api/ok',
          sourcePage: '/api/ok/route',
          filePath: fnFile,
          assets: {},
          assetsHashes: {},
          config: {},
        },
      ];
      const snapshot = await compare(ctx);
      expect(
        snapshot.entries['functions/api/ok.func/.vc-config.json']
      ).toMatchObject({
        kind: 'json',
        value: expect.objectContaining({ maxDuration: 42 }),
      });

      // When an invalid trigger rule DOES match, both adapters reject.
      vi.stubEnv(
        'NEXT_ADAPTER_VERCEL_CONFIG',
        JSON.stringify({
          functions: {
            'app/api/ok/route.ts': {
              triggers: [],
              experimentalTriggers: [],
            },
          },
        })
      );
      await expect(
        runMode('ts', (adapter) =>
          adapter.onBuildComplete(structuredClone(ctx))
        )
      ).rejects.toThrow(/cannot set both/);
      await expect(
        runMode('go', (adapter) =>
          adapter.onBuildComplete(structuredClone(ctx))
        )
      ).rejects.toThrow(/cannot set both/);
    });
  });

  it('does not require resolving @next/env when projectDir has no .env files', async () => {
    await withDualWorkspace(
      async ({ write, createBaseContext, compare }) => {
        await write('app/page.tsx');
        const ctx = await createBaseContext();
        ctx.outputs.appPages = [
          {
            id: 'p1',
            type: AdapterOutputType.APP_PAGE,
            runtime: 'nodejs',
            pathname: '/',
            sourcePage: '/page',
            filePath: await write('.next/server/p1.js'),
            assets: {},
            assetsHashes: {},
            config: {},
          },
        ];
        await compare(ctx);
      },
      { linkNodeModules: false }
    );
  });

  it('does not strip Go route params on dynamicRoutes without route.source when a root Go route exists', async () => {
    await withDualWorkspace(async ({ write, createBaseContext, compare }) => {
      const packager = await write(
        'pkg.cjs',
        `exports.version = 2; exports.prepareGoFunction = async () => ({ handler: 'registry.example.com/go@sha256:abc' });`
      );
      vi.stubEnv('NEXT_ADAPTER_VERCEL_GO_PACKAGER_PATH', packager);
      await write('app/route.go', 'package main');
      const ctx = await createBaseContext();
      ctx.outputs.appRoutes = [
        {
          id: 'go-root',
          type: AdapterOutputType.APP_ROUTE,
          runtime: 'go' as never,
          pathname: '/',
          sourcePage: '/route',
          filePath: await write('.next/server/go-root', 'bin'),
          assets: {},
          assetsHashes: {},
          config: {},
        },
      ];
      ctx.routing.dynamicRoutes = [
        {
          sourceRegex: '^/items/([^/]+)$',
          destination: '/items/[id]?nxtPid=$1&keep=1',
        },
      ];
      await compare(ctx);
    });
  });

  it('matches omitted pageExtensions, undefined assetsHashes entries, manifest canonicalization, static root HTML override, workflow reserved keys/EISDIR, template safety, onMatch nulls, and lossy UTF-8 postponed fallbacks', async () => {
    await withDualWorkspace(
      async ({ projectDir, write, createBaseContext, compare }) => {
        vi.stubEnv(
          'NEXT_ADAPTER_VERCEL_CONFIG',
          JSON.stringify({ functions: { 'app/**': { maxDuration: 55 } } })
        );

        // Non-canonical JSON manifest with integer-index keys, floats, escapes, duplicates.
        await write(
          '.next/routes-manifest.json',
          '{"b":1,"2":2,"1":3,"01":4,"float":1.0,"sci":1e2,"esc":"\\u0061\\/b","dup":1,"dup":2,"onMatchHeaders":[{"x":1}],"deploymentId":"dpl_99","staticRoutes":[],"dynamicRoutes":[]}'
        );

        // Workflow directory at config.json (EISDIR caught in TS) and workflow config leaking reserved keys.
        await write('app/.well-known/workflow/v1/step/route.ts');
        await write(
          'app/.well-known/workflow/v1/config.json',
          JSON.stringify({
            steps: {
              maxDuration: 60,
              useWebApi: true,
              fileHashes: { leaked: 'nope' },
            },
          })
        );
        await write('app/api/generated/steps/route.ts');
        await fs.mkdir(path.join(projectDir, 'app/api/generated/config.json'), {
          recursive: true,
        });

        const ctx = await createBaseContext('/x');
        // Omitted pageExtensions must match TS's `config.pageExtensions || []`.
        delete (ctx.config as { pageExtensions?: string[] }).pageExtensions;

        const fnFile = await write('.next/server/fn.js');
        const assetA = await write('.next/server/a.js');
        const assetB = await write('.next/server/b.js');
        const invalidUtf8Html = await write(
          '.next/server/invalid.html',
          Buffer.from([0x3c, 0x68, 0x31, 0x3e, 0xff, 0xfe, 0xe2, 0x82, 0x28])
        );
        const rootHtml = await write('.next/server/root.html', '<h1>root</h1>');

        ctx.outputs.appPages = [
          {
            id: 'placeholder-page',
            type: AdapterOutputType.APP_PAGE,
            runtime: 'nodejs',
            pathname: '/x__GO_BASE_PATH__',
            sourcePage: '/placeholder/page',
            filePath: fnFile,
            assets: { 'a.js': assetA, 'b.js': assetB },
            assetsHashes: {
              'a.js': 'hash-a',
              'b.js': undefined as unknown as string,
            },
            config: {},
          },
          {
            id: 'non-prefixed-page',
            type: AdapterOutputType.APP_PAGE,
            runtime: 'nodejs',
            pathname: '/other/page',
            sourcePage: '/other/page',
            filePath: fnFile,
            assets: {},
            assetsHashes: {},
            config: {},
          },
        ];
        ctx.outputs.appRoutes = [
          {
            id: 'wf-step',
            type: AdapterOutputType.APP_ROUTE,
            runtime: 'nodejs',
            pathname: '/x/.well-known/workflow/v1/step',
            sourcePage: '/.well-known/workflow/v1/step/route',
            filePath: fnFile,
            assets: {},
            config: {},
          } as BuildContext['outputs']['appRoutes'][number],
          {
            id: 'wf-eisdir',
            type: AdapterOutputType.APP_ROUTE,
            runtime: 'nodejs',
            pathname: '/x/api/generated/steps',
            sourcePage: '/api/generated/steps/route',
            filePath: fnFile,
            assets: {},
            assetsHashes: {},
            config: {},
          },
        ];
        ctx.outputs.staticFiles.push({
          id: 'root-html',
          type: AdapterOutputType.STATIC_FILE,
          pathname: '/',
          filePath: rootHtml,
        });
        ctx.outputs.prerenders = [
          {
            id: 'pr-placeholder',
            type: AdapterOutputType.PRERENDER,
            pathname: '/x/item',
            parentOutputId: 'placeholder-page',
            parentFallbackMode: false,
            groupId: 1,
            config: {},
            fallback: { filePath: invalidUtf8Html, postponedState: 'state-é' },
          },
          {
            id: 'pr-nonprefixed',
            type: AdapterOutputType.PRERENDER,
            pathname: '/other/page/1',
            parentOutputId: 'non-prefixed-page',
            parentFallbackMode: false,
            groupId: 2,
            config: {},
            fallback: { filePath: rootHtml },
          },
        ];
        ctx.routing.onMatch = [
          {
            sourceRegex: '^/om$',
            headers: null as unknown as Record<string, string>,
            has: null as unknown as undefined,
            missing: null as unknown as undefined,
          },
        ];

        await compare(ctx);
      }
    );
  });
});

describe('seeded differential fuzzing (TypeScript vs Go)', () => {
  const fuzzSeed = Number(process.env.NEXT_ADAPTER_FUZZ_SEED || 20261218);
  const fullBuildIterations = Number(
    process.env.NEXT_ADAPTER_FUZZ_ITERATIONS || 80
  );

  it(`matches across ${fullBuildIterations} randomized full builds (seed=${fuzzSeed})`, async () => {
    const rng = createRng(fuzzSeed);

    for (let i = 0; i < fullBuildIterations; i++) {
      const iterSeed = Math.floor(rng() * 0xffffffff);
      const r = createRng(iterSeed);
      const projectRelativeDir = pick(r, ['', 'apps/web']);

      await withDualWorkspace(
        async ({ projectDir, write, createBaseContext, compare }) => {
          const basePath = pick(r, ['', '/docs', '/a/b', '/']);
          const ctx = await createBaseContext(basePath === '/' ? '' : basePath);
          ctx.config.basePath = basePath;
          ctx.config.trailingSlash = maybe(r, 0.5);
          ctx.buildId = pick(r, [
            'build-1',
            'v1.2+3-beta',
            'id[0]_a.b',
            'plain123',
          ]);
          ctx.routing.shouldNormalizeNextData = maybe(r, 0.5);

          // Randomize pageExtensions including omitted and empty.
          const pageExtChoice = pick(r, [
            'default',
            'omitted',
            'empty',
            'custom',
          ] as const);
          if (pageExtChoice === 'omitted') {
            delete (ctx.config as { pageExtensions?: string[] }).pageExtensions;
          } else if (pageExtChoice === 'empty') {
            ctx.config.pageExtensions = [];
          } else if (pageExtChoice === 'custom') {
            ctx.config.pageExtensions = ['ts', 'tsx', 'mdx'];
          }

          if (maybe(r, 0.5)) {
            const locales = pick(r, [
              ['en', 'de'],
              ['en-US', 'fr-CA', 'nl-NL'],
              ['en.US', 'zh-Hans', 'ja'],
            ]);
            ctx.config.i18n = {
              locales,
              defaultLocale: locales[0],
              ...(maybe(r, 0.4) ? { localeDetection: false } : {}),
              ...(maybe(r, 0.45)
                ? {
                    domains: [
                      {
                        domain: 'd1.example.com',
                        defaultLocale: locales[1],
                        locales: [locales[0]],
                        http: maybe(r, 0.5),
                      },
                    ],
                  }
                : {}),
            };
          }

          if (maybe(r, 0.45)) {
            ctx.config.cacheComponents = true;
            ctx.config.htmlLimitedBots = pick(r, [
              '',
              'Googlebot|Discordbot',
              'x'.repeat(5120),
              'x'.repeat(5121),
              'é'.repeat(2560),
              `${'é'.repeat(2560)}x`,
            ]);
          }

          if (maybe(r, 0.4)) {
            ctx.config.images = {
              ...ctx.config.images,
              deviceSizes: [640, 1200],
              imageSizes: [16, 32],
              formats: maybe(r, 0.5)
                ? ['image/avif', 'image/webp']
                : ['image/webp'],
              remotePatterns: [
                {
                  protocol: maybe(r, 0.5) ? 'https' : 'http',
                  hostname: '**.example.com',
                  pathname: '/img/**',
                },
              ],
              localPatterns: [{ pathname: '/assets/**' }],
            };
          }

          // Randomize routes-manifest.json formatting & key ordering.
          if (maybe(r, 0.4)) {
            await write(
              '.next/routes-manifest.json',
              pick(r, [
                '{"version":3,"2":"two","1":"one","headers":[{"a":1}],"deploymentId":"dpl","staticRoutes":[],"dynamicRoutes":[]}',
                '{"version":3,"float":1.0,"sci":1e2,"esc":"\\u0061\\/b","onMatchHeaders":[{"x":1}],"staticRoutes":[],"dynamicRoutes":[]}',
                '{"version":3,"headers":[],"staticRoutes":[],"dynamicRoutes":[]}',
              ])
            );
          }

          // Randomize vercel.json function rules & env vars.
          if (maybe(r, 0.5)) {
            const functions: Record<string, unknown> = {
              'app/**': { maxDuration: pick(r, [10, 30]), memory: 1024 },
              'pages/**': { maxDuration: 20 },
            };
            if (maybe(r, 0.35)) functions['#comment'] = { maxDuration: 5 };
            if (maybe(r, 0.35)) {
              functions['pages/unmatched-rule.ts'] = {
                triggers: [],
                experimentalTriggers: [],
              };
            }
            vi.stubEnv(
              'NEXT_ADAPTER_VERCEL_CONFIG',
              JSON.stringify({ functions })
            );
          } else {
            vi.stubEnv('NEXT_ADAPTER_VERCEL_CONFIG', '{}');
          }

          if (maybe(r, 0.35)) {
            vi.stubEnv(
              'VERCEL_FUNCTION_REGIONS',
              pick(r, ['iad1,fra1', 'sfo1'])
            );
          }

          // Optional src/ layout & .env files & public files.
          const srcPrefix = maybe(r, 0.35) ? 'src/' : '';
          if (maybe(r, 0.25)) {
            await write('.env', `SEED=${iterSeed}\n`);
          }
          if (maybe(r, 0.4)) {
            await write('public/robots.txt', 'Allow: /\n');
            if (process.platform !== 'win32' && maybe(r, 0.5)) {
              await fs.symlink(
                'robots.txt',
                path.join(projectDir, 'public/robots-link.txt')
              );
            }
          }

          const pathPrefix = basePath === '/' ? '' : basePath;
          const fnFile = await write('.next/server/fn.js');
          const edgeFile = await write(
            '.next/server/edge.js',
            'globalThis.edge = 1;\n//# sourceMappingURL=data:application/json;base64,e30=\n'
          );
          const sharedAsset = await write('.next/server/shared.js');
          const extraAsset = await write('.next/server/extra.js');
          const htmlFile = await write(
            '.next/server/page.html',
            '<html><body>ok</body></html>'
          );
          const rscFile = await write(
            '.next/server/page.rsc',
            '0:["$@1",[]]\n'
          );

          const sharedHashes: Record<string, string> = {
            'shared.js': 'hash-shared',
          };
          const useSharedHashes = maybe(r, 0.3);

          // App pages
          if (maybe(r, 0.7)) {
            await write(`${srcPrefix}app/blog/page.tsx`);
            const hashes = useSharedHashes
              ? sharedHashes
              : {
                  'shared.js': 'hash-shared',
                  ...(maybe(r, 0.3)
                    ? { 'extra.js': undefined as unknown as string }
                    : {}),
                };
            ctx.outputs.appPages.push({
              id: 'app-blog',
              type: AdapterOutputType.APP_PAGE,
              runtime: 'nodejs',
              pathname: `${pathPrefix}/blog`,
              sourcePage: '/blog/page',
              filePath: fnFile,
              assets: { 'shared.js': sharedAsset, 'extra.js': extraAsset },
              ...(maybe(r, 0.8) ? { assetsHashes: hashes } : {}),
              config: maybe(r, 0.5)
                ? { maxDuration: pick(r, [0, 15, 60]) }
                : {},
            } as BuildContext['outputs']['appPages'][number]);
          }

          // App routes (Node, Edge, or Go)
          let hasGoOutput = false;
          if (maybe(r, 0.65)) {
            const rt = pick(r, ['nodejs', 'edge', 'go'] as const);
            if (rt === 'go') {
              hasGoOutput = true;
              const packager = await write(
                'go-packager.cjs',
                `exports.version = 2; exports.prepareGoFunction = async () => ({ handler: 'registry.example.com/go@sha256:1234' });`
              );
              vi.stubEnv('NEXT_ADAPTER_VERCEL_GO_PACKAGER_PATH', packager);
              const goAppPrefix = srcPrefix ? 'src/app' : 'app';
              await write(
                `${goAppPrefix}/api/go-route/route.go`,
                'package main'
              );
              ctx.outputs.appRoutes.push({
                id: 'go-route',
                type: AdapterOutputType.APP_ROUTE,
                runtime: 'go' as never,
                pathname: `${pathPrefix}/api/go-route`,
                sourcePage: '/api/go-route/route',
                filePath: await write('.next/server/go-bin', 'bin'),
                assets: {},
                assetsHashes: {},
                config: maybe(r, 0.5) ? { maxDuration: 25 } : {},
              });
            } else if (rt === 'edge') {
              ctx.outputs.appRoutes.push({
                id: 'edge-route',
                type: AdapterOutputType.APP_ROUTE,
                runtime: 'edge',
                pathname: `${pathPrefix}/api/edge`,
                sourcePage: '/api/edge/route',
                filePath: edgeFile,
                assets: { 'shared.js': sharedAsset },
                config: {
                  preferredRegion: pick(r, [
                    undefined,
                    'global',
                    'auto',
                    ['home', 'iad1'],
                    [],
                  ]),
                  env: { MODE: 'edge' },
                },
              });
            } else {
              await write(`${srcPrefix}app/api/node/route.ts`);
              ctx.outputs.appRoutes.push({
                id: 'node-route',
                type: AdapterOutputType.APP_ROUTE,
                runtime: 'nodejs',
                pathname: `${pathPrefix}/api/node`,
                sourcePage: '/api/node/route',
                filePath: fnFile,
                assets: { 'shared.js': sharedAsset },
                ...(maybe(r, 0.75)
                  ? {
                      assetsHashes: useSharedHashes
                        ? sharedHashes
                        : { 'shared.js': 'hash-shared' },
                    }
                  : {}),
                config: {},
              } as BuildContext['outputs']['appRoutes'][number]);
            }
          }

          // Pages + optional 404/500/_not-found
          if (maybe(r, 0.6)) {
            await write(`${srcPrefix}pages/home.tsx`);
            ctx.outputs.pages.push({
              id: 'pages-home',
              type: AdapterOutputType.PAGES,
              runtime: 'nodejs',
              pathname: `${pathPrefix}/home`,
              sourcePage: '/home',
              filePath: fnFile,
              assets: {},
              assetsHashes: {},
              config: {},
            });
          }

          if (maybe(r, 0.55)) {
            const errKind = pick(r, ['404', '500', '_not-found'] as const);
            if (maybe(r, 0.5)) {
              ctx.outputs.staticFiles.push({
                id: `st-${errKind}`,
                type: AdapterOutputType.STATIC_FILE,
                pathname: `${pathPrefix}/${errKind}`,
                filePath: htmlFile,
                ...(maybe(r, 0.4) ? { immutableHash: `imm-${errKind}` } : {}),
              });
            } else {
              await write(`${srcPrefix}pages/${errKind}.tsx`);
              ctx.outputs.pages.push({
                id: `pg-${errKind}`,
                type: AdapterOutputType.PAGES,
                runtime: 'nodejs',
                pathname: `${pathPrefix}/${errKind}`,
                sourcePage: `/${errKind}`,
                filePath: fnFile,
                assets: { 'extra.js': extraAsset },
                assetsHashes: { 'extra.js': 'hash-extra' },
                config: {},
              });
            }
          }

          // Middleware
          if (maybe(r, 0.45)) {
            const mwRt = pick(r, ['nodejs', 'edge'] as const);
            ctx.outputs.middleware = {
              id: 'middleware',
              type: AdapterOutputType.MIDDLEWARE,
              runtime: mwRt,
              pathname: '/middleware',
              sourcePage: 'middleware',
              filePath: mwRt === 'edge' ? edgeFile : fnFile,
              assets: {},
              ...(mwRt === 'nodejs' ? { assetsHashes: {} } : {}),
              config: {
                matchers: maybe(r, 0.8)
                  ? [
                      {
                        sourceRegex: '^/mw/.*$',
                        source: maybe(r, 0.5) ? '/mw/:path*' : undefined,
                        ...(maybe(r, 0.4)
                          ? { has: [{ type: 'header' as const, key: 'x-mw' }] }
                          : {}),
                      },
                    ]
                  : [],
              },
            };
          }

          // Prerenders (when app-blog exists)
          if (ctx.outputs.appPages.length > 0 && maybe(r, 0.7)) {
            const count = 1 + Math.floor(r() * 3);
            for (let p = 0; p < count; p++) {
              const isRsc = maybe(r, 0.4);
              const rt = pick(r, [
                undefined,
                'page',
                'shell',
                'route',
              ] as const);
              const resp = pick(r, [
                undefined,
                'complete',
                'initial',
                'empty',
              ] as const);
              const comp = pick(r, [
                undefined,
                'static',
                'blocking',
                'dynamic',
                'resuming',
              ] as const);
              const hasFile = maybe(r, 0.7);
              const hasPostponed = maybe(r, 0.45);
              ctx.outputs.prerenders.push({
                id: `pr-${p}`,
                type: AdapterOutputType.PRERENDER,
                pathname: `${pathPrefix}/blog/post-${p}${isRsc ? '.rsc' : ''}`,
                parentOutputId: 'app-blog',
                parentFallbackMode: pick(r, [
                  undefined,
                  false,
                  true,
                  'blocking',
                ] as const),
                groupId: p + 1,
                ...(rt !== undefined ? { routeType: rt } : {}),
                ...(resp !== undefined ? { response: resp } : {}),
                ...(comp !== undefined ? { compute: comp } : {}),
                ...(maybe(r, 0.5) ? { htmlSize: pick(r, [0, 256]) } : {}),
                config: {
                  ...(maybe(r, 0.5)
                    ? { allowQuery: pick(r, [[], ['slug']]) }
                    : {}),
                  ...(maybe(r, 0.4)
                    ? { partialFallback: pick(r, [false, true]) }
                    : {}),
                },
                ...(hasFile || hasPostponed
                  ? {
                      fallback: {
                        ...(hasFile
                          ? { filePath: isRsc ? rscFile : htmlFile }
                          : {}),
                        ...(hasPostponed
                          ? { postponedState: 'Doppelgänger-state' }
                          : {}),
                        ...(maybe(r, 0.5)
                          ? { initialRevalidate: pick(r, [0, 60, false]) }
                          : {}),
                        initialHeaders: { 'x-pr': `${p}` },
                      },
                    }
                  : {}),
                ...(maybe(r, 0.3)
                  ? { pprChain: { headers: { 'next-resume': '1' } } }
                  : {}),
              } as BuildContext['outputs']['prerenders'][number]);
            }
          }

          // Random routing rules
          for (const phase of [
            'beforeMiddleware',
            'beforeFiles',
            'afterFiles',
            'fallback',
          ] as const) {
            if (!maybe(r, 0.55)) continue;
            if (
              (phase === 'beforeMiddleware' || phase === 'beforeFiles') &&
              maybe(r, 0.5)
            ) {
              if (maybe(r, 0.5)) {
                ctx.routing[phase].push({
                  sourceRegex: `^/rd-${phase}$`,
                  status: pick(r, [301, 302, 303, 307, 308]),
                  headers: { Location: '/target' },
                  priority: maybe(r, 0.5),
                });
              } else {
                ctx.routing[phase].push({
                  sourceRegex: `^/hd-${phase}$`,
                  headers: { 'x-hdr': phase },
                  priority: maybe(r, 0.5),
                });
              }
            } else if (phase !== 'beforeMiddleware') {
              ctx.routing[phase].push({
                sourceRegex: pick(r, [
                  `^/rw-${phase}(?:\\/)?$`,
                  `^/rw-${phase}\\/?(?:\\/)?$`,
                  `^/rw-${phase}\\/(?:\\/)?$`,
                  `^/rw-${phase}$`,
                ]),
                destination: pick(r, [
                  '/dest',
                  '/dest?keep=1&nxtPslug=a&nxtIfoo=b#frag',
                  'https://example.com/ext?q=1',
                  '/dest#only-hash',
                  '?only=query',
                ]),
              });
            }
          }

          if (maybe(r, 0.6)) {
            ctx.routing.dynamicRoutes.push({
              ...(maybe(r, 0.7)
                ? {
                    source: hasGoOutput ? '/api/go-route' : '/posts/[id]',
                  }
                : {}),
              sourceRegex: hasGoOutput
                ? '^/api/go-route(?:/([^/]+))?$'
                : '^/posts/([^/]+)$',
              destination: hasGoOutput
                ? '/api/go-route?nxtPid=$1&keep=1'
                : '/posts/[id]?nxtPid=$1&keep=1',
            } as BuildContext['routing']['dynamicRoutes'][number]);
          }

          if (maybe(r, 0.45)) {
            ctx.routing.onMatch.push({
              sourceRegex: '^/on-match$',
              headers: { 'x-hit': '1' },
              ...(maybe(r, 0.5) ? { destination: '/home' } : {}),
            });
          }

          try {
            await compare(ctx);
          } catch (error) {
            throw new Error(
              `Fuzz iteration ${i} (seed=${iterSeed}, basePath=${JSON.stringify(basePath)}) diverged: ${error instanceof Error ? error.message : String(error)}`,
              { cause: error }
            );
          }
        },
        { projectRelativeDir }
      );
      vi.unstubAllEnvs();
    }
  }, 120_000);

  it('fuzzes function pattern matching against minimatch across 30,000+ glob/path pairs', () => {
    const rng = createRng(fuzzSeed + 1);
    const patTokens = [
      'app',
      'pages',
      'api',
      'route.ts',
      'index.js',
      '*',
      '**',
      '?',
      '??',
      '.hidden',
      'a',
      'b',
      '[a-z]',
      '[!a]',
      '{a,b}',
      '{.a,b}',
      '!(a)',
      '+(a|b)',
      '*(a|b)',
      '?(a|b)',
      '@(a|b)',
      'a\\*b',
      'a.b',
      '😀',
      '😀*',
      '.',
      '..',
    ];
    const srcTokens = [
      'app',
      'pages',
      'api',
      'route.ts',
      'index.js',
      '.hidden',
      '.a',
      'a',
      'b',
      'ab',
      'a*b',
      'a.b',
      '😀',
      '😀a',
      '.',
      '..',
      '',
      'x',
      'a\nb',
    ];

    const patterns = new Set<string>([
      '',
      ' ',
      '#comment',
      '\\#comment',
      '!',
      '!!',
      '! ',
      '!#foo',
      'app/**',
      'app/**/',
      'app/**/route.ts',
      '**/a',
      '!**',
      '!app/**',
      'app/{a,b}/**',
      'app/[id]/route.ts',
      'app/(group)/route.ts',
      'app/!(foo|bar)/**',
      'a/**/b/**/c',
    ]);
    for (let i = 0; i < 200; i++) {
      const segs = 1 + Math.floor(rng() * 4);
      let pattern = Array.from({ length: segs }, () =>
        pick(rng, patTokens)
      ).join('/');
      if (maybe(rng, 0.2)) pattern = `!${pattern}`;
      if (maybe(rng, 0.1)) pattern = `/${pattern}`;
      if (maybe(rng, 0.1)) pattern = `${pattern}/`;
      patterns.add(pattern);
    }

    const sources = new Set<string>([
      '',
      '/',
      '//',
      '.',
      '..',
      ' ',
      '#comment',
      'app',
      'app/',
      'app//',
      'app/api/route.ts',
      'app/api/route.ts/',
      'app/.hidden/route.ts',
      'app/😀/route.ts',
    ]);
    for (let i = 0; i < 140; i++) {
      const segs = 1 + Math.floor(rng() * 4);
      let source = Array.from({ length: segs }, () =>
        pick(rng, srcTokens)
      ).join('/');
      if (maybe(rng, 0.1)) source = `/${source}`;
      if (maybe(rng, 0.1)) source = `${source}/`;
      sources.add(source);
    }

    const patternList = [...patterns];
    const sourceList = [...sources];
    const actual = matchFunctionPatterns(patternList, sourceList);
    const expected = patternList.flatMap((pattern) =>
      sourceList.map(
        (source) => source === pattern || minimatch(source, pattern)
      )
    );
    expect(actual).toEqual(expected);
  });

  it('fuzzes Edge inline sourcemap stripping across 250+ adversarial JS inputs', async () => {
    const rng = createRng(fuzzSeed + 2);
    const wsChars = [
      '',
      ' ',
      '\t',
      '\v',
      '\f',
      '\u00a0',
      '\u1680',
      '\u2000',
      '\u202f',
      '\u205f',
      '\u3000',
      '\ufeff',
      '\r',
      '\n',
      '\u2028',
      '\u2029',
    ];
    const nonWsChars = ['\u0085', '\u180e', '\u200b', '!', '$', '`'];
    const prefixes = ['//#', '//@', '/*#', '/*@'];
    const mimes = [
      '',
      'application/json',
      'text/json',
      'application/json;charset=utf-8',
      'application/json;charset=',
      'application/xml',
    ];
    const encodings = ['', ';base64', ';utf8'];
    const datas = [
      'AAAA',
      'e30=',
      'e30= */',
      'AA AA*/',
      'not!valid',
      '',
      'AA\u0085BB',
      'A+B/C=',
    ];
    const separators = ['\n', '\r\n', '\r', '\u2028', '\u2029', '\n\n'];

    const samples: string[] = [
      'const a = 1;\r\n//# sourceMappingURL=data:application/json;base64,e30=\r\nconst b = 2;',
      'const a = 1;\n\n//# sourceMappingURL=data:application/json;base64,e30=\n',
      '/*# sourceMappingURL=data:application/json;charset=;base64,e30= */',
      '/*# sourceMappingURL=data:;base64,e30= */',
      'const x = "//# sourceMappingURL=data:application/json;base64,e30=";\n//# sourceMappingURL=data:application/json;base64,e30=',
      '//# sourceMappingURL=data:application/json;base64,BAD!\n//# sourceMappingURL=data:application/json;base64,e30=',
      '\r//# sourceMappingURL=data:application/json;base64,e30=\r',
      '//# sourceMappingURL=data:application/json;base64,*/',
    ];
    for (let i = 0; i < 250; i++) {
      const lines: string[] = [];
      const count = 1 + Math.floor(rng() * 3);
      for (let j = 0; j < count; j++) {
        if (maybe(rng, 0.4)) lines.push(`const v${j} = ${j};`);
        const lead =
          pick(rng, wsChars) + (maybe(rng, 0.4) ? pick(rng, wsChars) : '');
        const mid =
          pick(rng, wsChars.slice(1)) +
          (maybe(rng, 0.3) ? pick(rng, wsChars) : '');
        const data =
          pick(rng, datas) + (maybe(rng, 0.2) ? pick(rng, nonWsChars) : '');
        lines.push(
          `${lead}${pick(rng, prefixes)}${mid}sourceMappingURL=data:${pick(rng, mimes)}${pick(rng, encodings)},${data}`
        );
      }
      samples.push(lines.join(pick(rng, separators)));
    }

    await withDualWorkspace(async ({ write, createBaseContext, compare }) => {
      const ctx = await createBaseContext();
      const assets: Record<string, string> = {};
      for (let i = 0; i < samples.length; i++) {
        assets[`chunk-${i}.js`] = await write(
          `.next/server/edge-chunk-${i}.js`,
          samples[i]
        );
      }
      ctx.outputs.appRoutes = [
        {
          id: 'edge-fuzz',
          type: AdapterOutputType.APP_ROUTE,
          runtime: 'edge',
          pathname: '/api/edge-fuzz',
          sourcePage: '/api/edge-fuzz/route',
          filePath: await write(
            '.next/server/edge-entry.js',
            'globalThis.ok=1;'
          ),
          assets,
          config: {},
        },
      ];
      await compare(ctx);
    });
  });
});
