import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { getHandlerSource } from './node-handler';

const require = createRequire(import.meta.url);

type Invocation = {
  url: string;
  requestMeta: {
    initURL?: string;
    minimalMode?: boolean;
  };
};

type LauncherModule = (
  req: {
    url: string;
    method: string;
    headers: Record<string, string>;
  },
  res: {
    statusCode: number;
    body?: string;
    setHeader: (key: string, value: string) => void;
    end: (body?: string) => void;
  },
  internalMetadata: Record<string, unknown>
) => Promise<void>;

async function setupProject() {
  const projectDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'adapter-node-handler-')
  );
  // Requiring the launcher changes both the working directory and NODE_ENV.
  const cwd = process.cwd();
  vi.stubEnv('NODE_ENV', 'test');
  onTestFinished(async () => {
    process.chdir(cwd);
    vi.unstubAllEnvs();
    await fs.rm(projectDir, { recursive: true, force: true });
  });

  const nextDir = path.join(projectDir, 'node_modules', 'next');
  await fs.mkdir(nextDir, { recursive: true });
  await fs.writeFile(path.join(nextDir, 'setup-node-env.js'), '');
  return {
    distDir: path.join(projectDir, '.next'),
    launcherPath: path.join(projectDir, 'launcher.cjs'),
  };
}

describe('node handler route captures', () => {
  async function setupRoute({
    routePage,
    namedRegex,
    routeKeys,
  }: {
    routePage: string;
    namedRegex: string;
    routeKeys: Record<string, string>;
  }) {
    const { distDir, launcherPath } = await setupProject();
    await fs.mkdir(path.join(distDir, 'server', 'app', routePage), {
      recursive: true,
    });

    await fs.writeFile(
      path.join(distDir, 'routes-manifest.json'),
      JSON.stringify({
        staticRoutes: [],
        dynamicRoutes: [
          {
            page: routePage,
            regex: namedRegex,
            namedRegex,
            routeKeys,
          },
        ],
      })
    );
    await fs.writeFile(
      path.join(distDir, 'app-path-routes-manifest.json'),
      JSON.stringify({
        [`${routePage}/page`]: routePage,
      })
    );
    await fs.writeFile(
      path.join(distDir, 'server', 'app', routePage, 'page.js'),
      `module.exports.handler = async (req, res, ctx) => {
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ url: req.url, requestMeta: ctx.requestMeta }));
      };`
    );

    await fs.writeFile(
      launcherPath,
      getHandlerSource({
        projectRelativeDistDir: '.next',
        prerenderFallbackFalseMap: {},
        nextConfig: {},
      })
    );

    const launcher = require(launcherPath) as LauncherModule;

    return async function invoke({
      url,
      matchedPath,
    }: {
      url: string;
      matchedPath: string;
    }): Promise<Invocation> {
      const response = {
        statusCode: 0,
        body: undefined as string | undefined,
        headers: {} as Record<string, string>,
        setHeader(key: string, value: string) {
          this.headers[key] = value;
        },
        end(body?: string) {
          this.body = body;
        },
      };

      await launcher(
        {
          url,
          method: 'GET',
          headers: {
            host: 'example.test',
            'x-matched-path': matchedPath,
          },
        },
        response,
        {}
      );

      expect(response.statusCode).toBe(200);
      if (response.body === undefined) {
        throw new Error('The page stub did not write a response body.');
      }
      return JSON.parse(response.body) as Invocation;
    };
  }

  function setupOptionalCatchallRoute() {
    return setupRoute({
      routePage: '/[locale]/[[...filterSlugs]]',
      namedRegex: '^/(?<nxtPlocale>[^/]+?)(?:/(?<nxtPfilterSlugs>.+?))?(?:/)?$',
      routeKeys: {
        nxtPlocale: 'nxtPlocale',
        nxtPfilterSlugs: 'nxtPfilterSlugs',
      },
    });
  }

  it('recovers concrete parent params without synthesizing an omitted optional catch-all', async () => {
    const invoke = await setupOptionalCatchallRoute();

    const invocation = await invoke({
      url: '/en/[[...filterSlugs]]',
      matchedPath: '/en/[[...filterSlugs]]',
    });

    expect(invocation.url).toBe('/en/[[...filterSlugs]]?nxtPlocale=en');
    expect(invocation.requestMeta.initURL).toBe(
      'https://example.test/en/[[...filterSlugs]]'
    );
  });

  it.each([
    ['/en?nxtPfilterSlugs=', '/en?nxtPfilterSlugs=&nxtPlocale=en'],
    [
      '/en/one?nxtPfilterSlugs=one',
      '/en/one?nxtPfilterSlugs=one&nxtPlocale=en',
    ],
    [
      '/en/two/three?nxtPfilterSlugs=two%2Fthree',
      '/en/two/three?nxtPfilterSlugs=two%2Fthree&nxtPlocale=en',
    ],
  ])(
    'preserves an existing optional catch-all query value for %s',
    async (url, expected) => {
      const invoke = await setupOptionalCatchallRoute();

      const invocation = await invoke({
        url,
        matchedPath: '/en/[[...filterSlugs]]',
      });

      expect(invocation.url).toBe(expected);
      expect(invocation.requestMeta.initURL).toBe(`https://example.test${url}`);
    }
  );

  it('does not synthesize over a public query parameter with the route param name', async () => {
    const invoke = await setupOptionalCatchallRoute();

    const invocation = await invoke({
      url: '/en/[[...filterSlugs]]?filterSlugs=books',
      matchedPath: '/en/[[...filterSlugs]]',
    });

    expect(invocation.url).toBe(
      '/en/[[...filterSlugs]]?filterSlugs=books&nxtPlocale=en'
    );
  });

  it('preserves a platform-supplied placeholder query parameter', async () => {
    const invoke = await setupOptionalCatchallRoute();

    const invocation = await invoke({
      url: '/en/[[...filterSlugs]]?nxtPfilterSlugs=[[...filterSlugs]]',
      matchedPath: '/en/[[...filterSlugs]]',
    });

    expect(invocation.url).toBe(
      '/en/[[...filterSlugs]]?nxtPfilterSlugs=%5B%5B...filterSlugs%5D%5D&nxtPlocale=en'
    );
  });

  it('leaves other template-looking catch-all values in place', async () => {
    const invoke = await setupOptionalCatchallRoute();

    const invocation = await invoke({
      url: '/en/[[...other]]',
      matchedPath: '/en/[[...other]]',
    });

    expect(invocation.url).toBe(
      '/en/[[...other]]?nxtPlocale=en&nxtPfilterSlugs=%5B%5B...other%5D%5D'
    );
  });

  it('uses routeKeys to identify a cleaned capture name', async () => {
    const invoke = await setupRoute({
      routePage: '/[locale]/[[...filter-slugs]]',
      namedRegex: '^/(?<nxtPlocale>[^/]+?)(?:/(?<nxtPfilterslugs>.+?))?(?:/)?$',
      routeKeys: {
        nxtPlocale: 'nxtPlocale',
        nxtPfilterslugs: 'nxtPfilter-slugs',
      },
    });

    const invocation = await invoke({
      url: '/en/[[...filter-slugs]]',
      matchedPath: '/en/[[...filter-slugs]]',
    });

    expect(invocation.url).toBe('/en/[[...filter-slugs]]?nxtPlocale=en');
  });

  it.each([
    [
      'required',
      '/[locale]/[slug]',
      '^/(?<nxtPlocale>[^/]+?)/(?<nxtPslug>[^/]+?)(?:/)?$',
      '/en/[slug]',
      '/en/[slug]?nxtPlocale=en&nxtPslug=%5Bslug%5D',
    ],
    [
      'repeated',
      '/[locale]/[...slug]',
      '^/(?<nxtPlocale>[^/]+?)/(?<nxtPslug>.+?)(?:/)?$',
      '/en/[...slug]',
      '/en/[...slug]?nxtPlocale=en&nxtPslug=%5B...slug%5D',
    ],
  ])(
    'preserves %s template captures for fallback generation',
    async (_name, routePage, namedRegex, matchedPath, expected) => {
      const invoke = await setupRoute({
        routePage,
        namedRegex,
        routeKeys: {
          nxtPlocale: 'nxtPlocale',
          nxtPslug: 'nxtPslug',
        },
      });

      const invocation = await invoke({ url: matchedPath, matchedPath });

      expect(invocation.url).toBe(expected);
    }
  );

  it('does not add captures for an exact route-template match', async () => {
    const invoke = await setupOptionalCatchallRoute();
    const url =
      '/[locale]/[[...filterSlugs]]?nxtPlocale=other&nxtPfilterSlugs=two%2Fthree';

    const invocation = await invoke({
      url,
      matchedPath: '/[locale]/[[...filterSlugs]]',
    });

    expect(invocation.url).toBe(url);
  });
});

// Wrap the fixture's exports so repeated reads of .then fail the request.
function thenableModule(maxReads: number) {
  return `
    const resolved = module.exports;
    let reads = 0;
    module.exports = {
      get then() {
        if (++reads > ${maxReads}) throw new Error('Unexpected .then read');
        return resolve => resolve(resolved);
      },
    };`;
}

describe('node handler proxy loading', () => {
  afterEach(() => {
    delete (globalThis as { __proxyLoads?: number }).__proxyLoads;
  });

  async function setupProxy(proxySource: string) {
    const { distDir, launcherPath } = await setupProject();
    await fs.mkdir(path.join(distDir, 'server'), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(distDir, 'server', 'middleware.js'),
      proxySource
    );

    await fs.writeFile(
      launcherPath,
      getHandlerSource({
        projectRelativeDistDir: '.next',
        prerenderFallbackFalseMap: {},
        isMiddleware: true,
      })
    );

    return () =>
      require(launcherPath) as (request: Request) => Promise<Response>;
  }

  it('loads the proxy when the function initializes', async () => {
    const loadLauncher = await setupProxy(
      `globalThis.__proxyLoads = (globalThis.__proxyLoads || 0) + 1;
      module.exports.handler = async () => new Response('from proxy');`
    );

    const handler = loadLauncher();
    expect((globalThis as { __proxyLoads?: number }).__proxyLoads).toBe(1);

    const response = await handler(new Request('https://example.test/'));
    expect(await response.text()).toBe('from proxy');
    expect((globalThis as { __proxyLoads?: number }).__proxyLoads).toBe(1);
  });

  it('reports a proxy that fails to load on the request instead of on initialization', async () => {
    const loadLauncher = await setupProxy(
      `throw new Error('proxy failed to load');`
    );

    const handler = loadLauncher();

    await expect(handler(new Request('https://example.test/'))).rejects.toThrow(
      'proxy failed to load'
    );
  });

  it('reports an async proxy that fails to load on the request', async () => {
    const loadLauncher = await setupProxy(
      `module.exports = Promise.reject(new Error('async proxy failed to load'));`
    );

    const handler = loadLauncher();

    await expect(handler(new Request('https://example.test/'))).rejects.toThrow(
      'async proxy failed to load'
    );
  });

  it('accepts a proxy exported directly as a function', async () => {
    const loadLauncher = await setupProxy(
      `module.exports = () => new Response('ok');`
    );
    const handler = loadLauncher();
    const response = await handler(new Request('https://example.test/'));
    expect(await response.text()).toBe('ok');
  });

  it('retries invalid proxy exports and reads the current handler on each request', async () => {
    const loadLauncher = await setupProxy('module.exports = {};');
    const handler = loadLauncher();
    const request = () => handler(new Request('https://example.test/'));
    await expect(request()).rejects.toThrow(TypeError);

    const file = require.resolve(path.resolve('.next/server/middleware.js'));
    delete require.cache[file];
    const proxy = require(file);
    proxy.handler = () => new Response('v1');
    expect(await (await request()).text()).toBe('v1');
    proxy.handler = () => new Response('v2');
    expect(await (await request()).text()).toBe('v2');
  });

  it('resolves a thenable proxy once across requests', async () => {
    // One read at preload and one on the first request.
    const loadLauncher = await setupProxy(`
      module.exports.handler = () => new Response('ok');
      ${thenableModule(2)}
    `);
    const handler = loadLauncher();
    for (let i = 0; i < 2; i++) {
      const response = await handler(new Request('https://example.test/'));
      expect(await response.text()).toBe('ok');
    }
  });
});

describe('node handler app routing', () => {
  const basePath = '/docs';

  // Each app entry maps a route (as Next.js reports it, without basePath) to
  // its entry file under `.next/server/app`, e.g. `/foo` -> `/foo/route`.
  async function setupApp(
    entries: Record<string, string>,
    {
      dynamicRoutes = {},
      prerenderFallbackFalseMap = {},
      locales,
    }: {
      dynamicRoutes?: Record<string, string>;
      prerenderFallbackFalseMap?: Record<string, string[]>;
      locales?: string[];
    } = {}
  ) {
    const { distDir, launcherPath } = await setupProject();
    const appFile = (entry: string) =>
      path.join(distDir, 'server', 'app', `${entry}.js`);
    const appPathRoutes: Record<string, string> = {};
    for (const [route, entry] of Object.entries(entries)) {
      appPathRoutes[entry] = route;
      const entryFile = appFile(entry);
      await fs.mkdir(path.dirname(entryFile), { recursive: true });
      await fs.writeFile(
        entryFile,
        `module.exports.handler = async (req, res, ctx) => {
          res.statusCode = 200;
          res.end(JSON.stringify({ entry: ${JSON.stringify(entry)}, url: req.url, locale: ctx.requestMeta.locale }));
        };`
      );
    }

    await fs.writeFile(
      path.join(distDir, 'routes-manifest.json'),
      JSON.stringify({
        staticRoutes: Object.keys(entries)
          .filter((page) => !dynamicRoutes[page])
          .map((page) => ({
            page,
            regex: `^${page}(?:/)?$`,
            namedRegex: `^${page}(?:/)?$`,
            routeKeys: {},
          })),
        dynamicRoutes: Object.entries(dynamicRoutes).map(([page, regex]) => ({
          page,
          regex,
        })),
        i18n: locales && { locales, defaultLocale: locales[0] },
      })
    );
    await fs.writeFile(
      path.join(distDir, 'app-path-routes-manifest.json'),
      JSON.stringify(appPathRoutes)
    );

    await fs.writeFile(
      launcherPath,
      getHandlerSource({
        projectRelativeDistDir: '.next',
        prerenderFallbackFalseMap,
        nextConfig: { basePath },
      })
    );

    const launcher = require(launcherPath) as LauncherModule;

    async function invoke({
      url,
      matchedPath,
    }: {
      url: string;
      matchedPath?: string;
    }) {
      const response = {
        statusCode: 0,
        body: undefined as string | undefined,
        setHeader() {},
        end(body?: string) {
          this.body = body;
        },
      };
      const headers: Record<string, string> = { host: 'example.test' };
      if (matchedPath !== undefined) {
        headers['x-matched-path'] = matchedPath;
      }

      const pending = launcher({ url, method: 'POST', headers }, response, {});
      const endedSynchronously = response.body !== undefined;
      await pending;

      expect(response.statusCode).toBe(200);
      if (response.body === undefined) {
        throw new Error('The entry stub did not write a response body.');
      }
      const result = JSON.parse(response.body) as {
        entry: string;
        url: string;
        locale?: string;
      };
      return { ...result, endedSynchronously };
    }
    return { invoke, appFile };
  }

  it('resolves an app route from a basePath-prefixed URL', async () => {
    const { invoke } = await setupApp({ '/api/queue': '/api/queue/route' });

    const invocation = await invoke({ url: `${basePath}/api/queue` });

    expect(invocation.entry).toBe('/api/queue/route');
    expect(invocation.url).toBe(`${basePath}/api/queue`);
  });

  it('resolves the root page from the bare basePath', async () => {
    const { invoke } = await setupApp({ '/': '/page' });

    const invocation = await invoke({ url: basePath });

    expect(invocation.entry).toBe('/page');
  });

  it('keeps x-matched-path as the source of truth when present', async () => {
    const { invoke } = await setupApp({
      '/api/queue': '/api/queue/route',
      [`${basePath}/api/queue`]: `${basePath}/api/queue/route`,
    });

    const invocation = await invoke({
      url: `${basePath}${basePath}/api/queue`,
      matchedPath: `${basePath}/api/queue`,
    });

    expect(invocation.entry).toBe(`${basePath}/api/queue/route`);
  });

  it('only strips the basePath at a segment boundary', async () => {
    const { invoke } = await setupApp({
      [`${basePath}-archive`]: `${basePath}-archive/route`,
    });

    const invocation = await invoke({ url: `${basePath}-archive` });

    expect(invocation.entry).toBe(`${basePath}-archive/route`);
  });

  const catchAll = { '/[...slug]': '^/(.+?)(?:/)?$' };
  const itemRoutes = { '/items/[id]': '^/items/([^/]+?)(?:/)?$', ...catchAll };
  const itemEntries = {
    '/items/[id]': '/items/[id]/route',
    '/[...slug]': '/[...slug]/route',
  };

  it.each<[string, string, string?]>([
    ['/foo.rsc', '/foo/page'],
    ['/foo.segments/x.segment.rsc', '/foo/page'],
    ['/foo.segments/a/b.segment.rsc', '/foo/page'],
    ['/foo.rsc.segments/x.segment.rsc', '/foo/page'],
    ['/.rsc', '/page'],
    ['/foo.rsc-other', '/foo.rsc-other/page'],
    ['/foo/', '/foo/page'],
    ['/', '/page'],
    ['//', '/page'],
    ['', '/page'],
    ['/index', '/page'],
    ['/en-us/foo', '/foo/page', 'en-US'],
    ['/EN-US/foo/', '/foo/page', 'en-US'],
    ['/fr/foo.rsc', '/foo/page', 'fr'],
    ['/fr/foo.segments/nav.segment.rsc', '/foo/page', 'fr'],
    ['/fr', '/page', 'fr'],
    ['/fr/', '/page', 'fr'],
    ['/de/foo', '/[...slug]/route'],
    ['/_next/data/build-id/index.json', '/page'],
    ['/_next/data/build-id/en-us/foo.json', '/foo/page', 'en-US'],
  ])('normalizes "%s" to %s', async (matchedPath, entry, locale) => {
    const { invoke } = await setupApp(
      {
        '/': '/page',
        '/foo': '/foo/page',
        '/foo.rsc-other': '/foo.rsc-other/page',
        '/[...slug]': '/[...slug]/route',
      },
      {
        dynamicRoutes: catchAll,
        locales: ['en-US', 'fr'],
      }
    );
    const result = await invoke({ url: '/', matchedPath });
    expect(result.entry).toBe(entry);
    expect(result.locale).toBe(locale);
  });

  it('prefers a literal /index over the root alias', async () => {
    const { invoke } = await setupApp({
      '/': '/page',
      '/index': '/index/page',
    });
    expect((await invoke({ url: '/index' })).entry).toBe('/index/page');
  });

  it('falls through to the next matching route for paths excluded by fallback: false', async () => {
    const { invoke } = await setupApp(itemEntries, {
      dynamicRoutes: itemRoutes,
      locales: ['en-US', 'fr'],
      prerenderFallbackFalseMap: {
        '/items/[id]': ['/items/allowed', '/fr/items/fr-only'],
      },
    });
    const match = (matchedPath: string) => invoke({ url: '/', matchedPath });
    expect((await match('/items/allowed')).entry).toBe('/items/[id]/route');
    expect((await match('/items/blocked')).entry).toBe('/[...slug]/route');
    expect(await match('/fr/items/fr-only.rsc')).toMatchObject({
      entry: '/items/[id]/route',
      locale: 'fr',
    });
    expect(await match('/fr/items/blocked')).toMatchObject({
      entry: '/[...slug]/route',
      locale: 'fr',
    });
  });

  it('ignores null fallback entries', async () => {
    const { invoke } = await setupApp(itemEntries, {
      dynamicRoutes: itemRoutes,
      prerenderFallbackFalseMap: {
        '/items/[id]': null as unknown as string[],
      },
    });
    expect((await invoke({ url: '/items/anything' })).entry).toBe(
      '/items/[id]/route'
    );
  });

  it('decodes UTF-8 header bytes without changing ASCII paths', async () => {
    const { invoke } = await setupApp({
      '/café': '/café/route',
      '/api/health': '/api/health/route',
    });
    const matchedPath = Buffer.from('/café').toString('latin1');
    expect((await invoke({ url: '/caf%C3%A9', matchedPath })).entry).toBe(
      '/café/route'
    );
    expect((await invoke({ url: '/', matchedPath: '/api/health' })).entry).toBe(
      '/api/health/route'
    );
  });

  it('dispatches warm manifest routes synchronously without requiring the file again', async () => {
    const { invoke, appFile } = await setupApp({
      '/api/health': '/api/health/route',
    });
    const request = { url: '/api/health', matchedPath: '/api/health' };
    await invoke(request);
    const file = require.resolve(appFile('/api/health/route'));
    delete require.cache[file];
    await fs.rm(file);
    expect(await invoke(request)).toMatchObject({
      entry: '/api/health/route',
      endedSynchronously: true,
    });
  });

  it('leaves unmatched path aliases to the Node require cache', async () => {
    const { invoke, appFile } = await setupApp({
      '/api/health': '/api/health/route',
    });
    await invoke({ url: '/api/health' });
    const file = require.resolve(appFile('/api/health/route'));
    for (const matchedPath of [
      '/api///health/route',
      '/api////health/route',
      '/seg/../api/health/route',
    ]) {
      const request = { url: '/', matchedPath };
      expect((await invoke(request)).entry).toBe('/api/health/route');
      delete require.cache[file];
      await invoke(request);
      expect(require.cache[file]).toBeDefined();
    }
  });

  it('retries a route that did not export a handler', async () => {
    const { invoke, appFile } = await setupApp({ '/flaky': '/flaky/route' });
    const file = require.resolve(appFile('/flaky/route'));
    delete require(file).handler;
    await expect(invoke({ url: '/flaky' })).rejects.toThrow(TypeError);
    delete require.cache[file];
    expect((await invoke({ url: '/flaky' })).entry).toBe('/flaky/route');
  });

  it('resolves a thenable route once across requests', async () => {
    const { invoke, appFile } = await setupApp({ '/async': '/async/route' });
    await fs.appendFile(appFile('/async/route'), thenableModule(1));
    await invoke({ url: '/async' });
    await invoke({ url: '/async' });
  });
});
