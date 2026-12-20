import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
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

describe('node handler route captures', () => {
  const originalCwd = process.cwd();
  const originalNodeEnv = process.env.NODE_ENV;
  const projectDirs: string[] = [];

  afterEach(async () => {
    process.chdir(originalCwd);

    if (originalNodeEnv === undefined) {
      delete process.env.NODE_ENV;
    } else {
      process.env.NODE_ENV = originalNodeEnv;
    }

    await Promise.all(
      projectDirs
        .splice(0)
        .map((projectDir) =>
          fs.rm(projectDir, { recursive: true, force: true })
        )
    );
  });

  async function setupRoute({
    routePage,
    namedRegex,
    routeKeys,
  }: {
    routePage: string;
    namedRegex: string;
    routeKeys: Record<string, string>;
  }) {
    const projectDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'adapter-node-handler-')
    );
    projectDirs.push(projectDir);

    const distDir = path.join(projectDir, '.next');
    await fs.mkdir(path.join(distDir, 'server', 'app', routePage), {
      recursive: true,
    });
    await fs.mkdir(path.join(projectDir, 'node_modules', 'next'), {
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
      path.join(projectDir, 'node_modules', 'next', 'package.json'),
      JSON.stringify({ name: 'next', main: 'setup-node-env.js' })
    );
    await fs.writeFile(
      path.join(projectDir, 'node_modules', 'next', 'setup-node-env.js'),
      ''
    );

    const launcherPath = path.join(projectDir, 'launcher.cjs');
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

describe('node handler proxy loading', () => {
  const originalCwd = process.cwd();
  const originalNodeEnv = process.env.NODE_ENV;
  const projectDirs: string[] = [];

  afterEach(async () => {
    process.chdir(originalCwd);
    delete (globalThis as { __proxyLoads?: number }).__proxyLoads;

    if (originalNodeEnv === undefined) {
      delete process.env.NODE_ENV;
    } else {
      process.env.NODE_ENV = originalNodeEnv;
    }

    await Promise.all(
      projectDirs
        .splice(0)
        .map((projectDir) =>
          fs.rm(projectDir, { recursive: true, force: true })
        )
    );
  });

  async function setupProxy(proxySource: string) {
    const projectDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'adapter-node-handler-proxy-')
    );
    projectDirs.push(projectDir);

    await fs.mkdir(path.join(projectDir, '.next', 'server'), {
      recursive: true,
    });
    await fs.mkdir(path.join(projectDir, 'node_modules', 'next'), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(projectDir, '.next', 'server', 'middleware.js'),
      proxySource
    );
    await fs.writeFile(
      path.join(projectDir, 'node_modules', 'next', 'package.json'),
      JSON.stringify({ name: 'next', main: 'setup-node-env.js' })
    );
    await fs.writeFile(
      path.join(projectDir, 'node_modules', 'next', 'setup-node-env.js'),
      ''
    );

    const launcherPath = path.join(projectDir, 'launcher.cjs');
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

  it('does not poison proxy cache on missing handler and observes exports.handler updates', async () => {
    const loadLauncher = await setupProxy(
      `const exp = {};
      module.exports = exp;
      globalThis.__setProxyHandler = (fn) => { exp.handler = fn; };`
    );

    const handler = loadLauncher();
    const setProxyHandler = (
      globalThis as {
        __setProxyHandler?: (fn: () => Promise<Response>) => void;
      }
    ).__setProxyHandler;

    try {
      await expect(
        handler(new Request('https://example.test/'))
      ).rejects.toThrow(TypeError);

      setProxyHandler?.(async () => new Response('v1'));
      expect(
        await (await handler(new Request('https://example.test/'))).text()
      ).toBe('v1');

      setProxyHandler?.(async () => new Response('v2'));
      expect(
        await (await handler(new Request('https://example.test/'))).text()
      ).toBe('v2');
    } finally {
      delete (globalThis as { __setProxyHandler?: unknown }).__setProxyHandler;
    }
  });

  it('reads .then only once when resolving a thenable proxy module', async () => {
    const loadLauncher = await setupProxy(
      `let initDone = false;
      let requestReads = 0;
      module.exports = {
        get then() {
          if (!initDone) {
            initDone = true;
            return undefined;
          }
          requestReads++;
          if (requestReads === 1) {
            return (resolve) => resolve({ handler: async () => new Response('thenable-ok') });
          }
          return undefined;
        },
      };`
    );

    const handler = loadLauncher();
    expect(
      await (await handler(new Request('https://example.test/'))).text()
    ).toBe('thenable-ok');
    expect(
      await (await handler(new Request('https://example.test/'))).text()
    ).toBe('thenable-ok');
  });
});

describe('node handler basePath without x-matched-path', () => {
  const originalCwd = process.cwd();
  const originalNodeEnv = process.env.NODE_ENV;
  const projectDirs: string[] = [];
  const basePath = '/docs';

  afterEach(async () => {
    process.chdir(originalCwd);

    if (originalNodeEnv === undefined) {
      delete process.env.NODE_ENV;
    } else {
      process.env.NODE_ENV = originalNodeEnv;
    }

    await Promise.all(
      projectDirs
        .splice(0)
        .map((projectDir) =>
          fs.rm(projectDir, { recursive: true, force: true })
        )
    );
  });

  // Each app entry maps a route (as Next.js reports it, without basePath) to
  // its entry file under `.next/server/app`, e.g. `/foo` -> `/foo/route`.
  async function setupApp(entries: Record<string, string>) {
    const projectDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'adapter-node-handler-base-path-')
    );
    projectDirs.push(projectDir);

    const distDir = path.join(projectDir, '.next');
    await fs.mkdir(path.join(projectDir, 'node_modules', 'next'), {
      recursive: true,
    });

    const appPathRoutes: Record<string, string> = {};
    for (const [route, entry] of Object.entries(entries)) {
      appPathRoutes[entry] = route;
      const entryFile = path.join(distDir, 'server', 'app', `${entry}.js`);
      await fs.mkdir(path.dirname(entryFile), { recursive: true });
      await fs.writeFile(
        entryFile,
        `module.exports.handler = async (req, res) => {
          res.statusCode = 200;
          res.end(JSON.stringify({ entry: ${JSON.stringify(entry)}, url: req.url }));
        };`
      );
    }

    await fs.writeFile(
      path.join(distDir, 'routes-manifest.json'),
      JSON.stringify({
        staticRoutes: Object.keys(entries).map((page) => ({
          page,
          regex: `^${page}(?:/)?$`,
          namedRegex: `^${page}(?:/)?$`,
          routeKeys: {},
        })),
        dynamicRoutes: [],
      })
    );
    await fs.writeFile(
      path.join(distDir, 'app-path-routes-manifest.json'),
      JSON.stringify(appPathRoutes)
    );
    await fs.writeFile(
      path.join(projectDir, 'node_modules', 'next', 'package.json'),
      JSON.stringify({ name: 'next', main: 'setup-node-env.js' })
    );
    await fs.writeFile(
      path.join(projectDir, 'node_modules', 'next', 'setup-node-env.js'),
      ''
    );

    const launcherPath = path.join(projectDir, 'launcher.cjs');
    await fs.writeFile(
      launcherPath,
      getHandlerSource({
        projectRelativeDistDir: '.next',
        prerenderFallbackFalseMap: {},
        nextConfig: { basePath },
      })
    );

    const launcher = require(launcherPath) as LauncherModule;

    return async function invoke({
      url,
      matchedPath,
    }: {
      url: string;
      matchedPath?: string;
    }): Promise<{ entry: string; url: string }> {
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

      await launcher({ url, method: 'POST', headers }, response, {});

      expect(response.statusCode).toBe(200);
      if (response.body === undefined) {
        throw new Error('The entry stub did not write a response body.');
      }
      return JSON.parse(response.body) as { entry: string; url: string };
    };
  }

  it('resolves an app route from a basePath-prefixed URL', async () => {
    const invoke = await setupApp({ '/api/queue': '/api/queue/route' });

    const invocation = await invoke({ url: `${basePath}/api/queue` });

    expect(invocation.entry).toBe('/api/queue/route');
    expect(invocation.url).toBe(`${basePath}/api/queue`);
  });

  it('resolves the root page from the bare basePath', async () => {
    const invoke = await setupApp({ '/': '/page' });

    const invocation = await invoke({ url: basePath });

    expect(invocation.entry).toBe('/page');
  });

  it('keeps x-matched-path as the source of truth when present', async () => {
    const invoke = await setupApp({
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
    const invoke = await setupApp({
      [`${basePath}-archive`]: `${basePath}-archive/route`,
    });

    const invocation = await invoke({ url: `${basePath}-archive` });

    expect(invocation.entry).toBe(`${basePath}-archive/route`);
  });
});

describe('node handler hot-path matching and caching', () => {
  const originalCwd = process.cwd();
  const originalNodeEnv = process.env.NODE_ENV;
  const projectDirs: string[] = [];

  afterEach(async () => {
    process.chdir(originalCwd);

    if (originalNodeEnv === undefined) {
      delete process.env.NODE_ENV;
    } else {
      process.env.NODE_ENV = originalNodeEnv;
    }

    await Promise.all(
      projectDirs
        .splice(0)
        .map((projectDir) =>
          fs.rm(projectDir, { recursive: true, force: true })
        )
    );
  });

  it('decodes non-ASCII mojibake x-matched-path headers and preserves ASCII fast path', async () => {
    const projectDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'adapter-node-handler-utf8-')
    );
    projectDirs.push(projectDir);

    const distDir = path.join(projectDir, '.next');
    const utf8Route = '/café';
    const asciiRoute = '/api/health';

    await fs.mkdir(path.join(distDir, 'server', 'app', utf8Route), {
      recursive: true,
    });
    await fs.mkdir(path.join(distDir, 'server', 'app', asciiRoute), {
      recursive: true,
    });
    await fs.mkdir(path.join(projectDir, 'node_modules', 'next'), {
      recursive: true,
    });

    await fs.writeFile(
      path.join(distDir, 'routes-manifest.json'),
      JSON.stringify({
        staticRoutes: [
          { page: utf8Route, regex: '^/café(?:/)?$' },
          { page: asciiRoute, regex: '^/api/health(?:/)?$' },
        ],
        dynamicRoutes: [],
      })
    );
    await fs.writeFile(
      path.join(distDir, 'app-path-routes-manifest.json'),
      JSON.stringify({
        [`${utf8Route}/route`]: utf8Route,
        [`${asciiRoute}/route`]: asciiRoute,
      })
    );

    for (const r of [utf8Route, asciiRoute]) {
      await fs.writeFile(
        path.join(distDir, 'server', 'app', r, 'route.js'),
        `let calls = 0;
        module.exports.handler = async (_req, res) => {
          calls++;
          res.statusCode = 200;
          res.end(JSON.stringify({ route: ${JSON.stringify(r)}, calls }));
        };`
      );
    }

    await fs.writeFile(
      path.join(projectDir, 'node_modules', 'next', 'package.json'),
      JSON.stringify({ name: 'next', main: 'setup-node-env.js' })
    );
    await fs.writeFile(
      path.join(projectDir, 'node_modules', 'next', 'setup-node-env.js'),
      ''
    );

    const launcherPath = path.join(projectDir, 'launcher.cjs');
    await fs.writeFile(
      launcherPath,
      getHandlerSource({
        projectRelativeDistDir: '.next',
        prerenderFallbackFalseMap: {},
        nextConfig: {},
      })
    );

    const launcher = require(launcherPath) as LauncherModule;

    async function call(url: string, matchedPath: string) {
      const response = {
        statusCode: 0,
        body: undefined as string | undefined,
        setHeader() {},
        end(body?: string) {
          this.body = body;
        },
      };
      await launcher(
        {
          url,
          method: 'GET',
          headers: { host: 'example.test', 'x-matched-path': matchedPath },
        },
        response,
        {}
      );
      expect(response.statusCode).toBe(200);
      if (response.body === undefined) {
        throw new Error('The route stub did not write a response body.');
      }
      return JSON.parse(response.body) as { route: string; calls: number };
    }

    // Encode UTF-8 bytes of "/café" as Latin-1 mojibake (how Node HTTP/1 headers arrive)
    const mojibakeUtf8 = Buffer.from(utf8Route, 'utf8').toString('latin1');
    expect(await call('/caf%C3%A9', mojibakeUtf8)).toEqual({
      route: utf8Route,
      calls: 1,
    });
    expect(await call('/api/health', asciiRoute)).toEqual({
      route: asciiRoute,
      calls: 1,
    });

    // Clear Node's require cache and remove the route file so the second call
    // can only succeed via the launcher's loadedModules cache.
    const asciiRouteFile = path.join(
      distDir,
      'server',
      'app',
      asciiRoute,
      'route.js'
    );
    delete require.cache[require.resolve(asciiRouteFile)];
    await fs.rm(asciiRouteFile);

    // Also confirm the warm cached dispatch skips the extra await microtask hop.
    const warmResponse = {
      statusCode: 0,
      body: undefined as string | undefined,
      setHeader() {},
      end(body?: string) {
        this.body = body;
      },
    };
    const warmPending = launcher(
      {
        url: '/api/health',
        method: 'GET',
        headers: { host: 'example.test', 'x-matched-path': asciiRoute },
      },
      warmResponse,
      {}
    );
    expect(warmResponse.body).toBe(
      JSON.stringify({ route: asciiRoute, calls: 2 })
    );
    await warmPending;
    expect(warmResponse.statusCode).toBe(200);
  });

  it('respects prerenderFallbackFalseMap when falling through to regex matching', async () => {
    const projectDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'adapter-node-handler-fallback-false-')
    );
    projectDirs.push(projectDir);

    const distDir = path.join(projectDir, '.next');
    await fs.mkdir(path.join(distDir, 'server', 'app', 'items', '[id]'), {
      recursive: true,
    });
    await fs.mkdir(path.join(distDir, 'server', 'app', '[...slug]'), {
      recursive: true,
    });
    await fs.mkdir(path.join(projectDir, 'node_modules', 'next'), {
      recursive: true,
    });

    await fs.writeFile(
      path.join(distDir, 'routes-manifest.json'),
      JSON.stringify({
        staticRoutes: [],
        dynamicRoutes: [
          {
            page: '/items/[id]',
            regex: '^/items/([^/]+?)(?:/)?$',
            namedRegex: '^/items/(?<nxtPid>[^/]+?)(?:/)?$',
            routeKeys: { nxtPid: 'nxtPid' },
          },
          {
            page: '/[...slug]',
            regex: '^/(.+?)(?:/)?$',
            namedRegex: '^/(?<nxtPslug>.+?)(?:/)?$',
            routeKeys: { nxtPslug: 'nxtPslug' },
          },
        ],
      })
    );
    await fs.writeFile(
      path.join(distDir, 'app-path-routes-manifest.json'),
      JSON.stringify({
        '/items/[id]/route': '/items/[id]',
        '/[...slug]/route': '/[...slug]',
      })
    );
    await fs.writeFile(
      path.join(distDir, 'server', 'app', 'items', '[id]', 'route.js'),
      `module.exports.handler = async (_req, res) => {
        res.statusCode = 200;
        res.end('items');
      };`
    );
    await fs.writeFile(
      path.join(distDir, 'server', 'app', '[...slug]', 'route.js'),
      `module.exports.handler = async (_req, res) => {
        res.statusCode = 200;
        res.end('catchall');
      };`
    );
    await fs.writeFile(
      path.join(projectDir, 'node_modules', 'next', 'package.json'),
      JSON.stringify({ name: 'next', main: 'setup-node-env.js' })
    );
    await fs.writeFile(
      path.join(projectDir, 'node_modules', 'next', 'setup-node-env.js'),
      ''
    );

    const launcherPath = path.join(projectDir, 'launcher.cjs');
    await fs.writeFile(
      launcherPath,
      getHandlerSource({
        projectRelativeDistDir: '.next',
        prerenderFallbackFalseMap: {
          '/items/[id]': ['/items/allowed'],
        },
        nextConfig: {},
      })
    );

    const launcher = require(launcherPath) as LauncherModule;

    async function call(pathname: string) {
      const response = {
        statusCode: 0,
        body: undefined as string | undefined,
        setHeader() {},
        end(body?: string) {
          this.body = body;
        },
      };
      await launcher(
        {
          url: pathname,
          method: 'GET',
          headers: { host: 'example.test', 'x-matched-path': pathname },
        },
        response,
        {}
      );
      expect(response.statusCode).toBe(200);
      return response.body;
    }

    expect(await call('/items/allowed')).toBe('items');
    expect(await call('/items/blocked')).toBe('catchall');
  });

  it('matches /index to static root route and ignores null prerenderFallbackFalseMap entries', async () => {
    const projectDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'adapter-node-handler-index-nullfb-')
    );
    projectDirs.push(projectDir);

    const distDir = path.join(projectDir, '.next');
    await fs.mkdir(path.join(distDir, 'server', 'app', 'items', '[id]'), {
      recursive: true,
    });
    await fs.mkdir(path.join(distDir, 'server', 'app', '[...slug]'), {
      recursive: true,
    });
    await fs.mkdir(path.join(projectDir, 'node_modules', 'next'), {
      recursive: true,
    });

    await fs.writeFile(
      path.join(distDir, 'routes-manifest.json'),
      JSON.stringify({
        staticRoutes: [{ page: '/', regex: '^/(?:/)?$' }],
        dynamicRoutes: [
          {
            page: '/items/[id]',
            regex: '^/items/([^/]+?)(?:/)?$',
            namedRegex: '^/items/(?<nxtPid>[^/]+?)(?:/)?$',
            routeKeys: { nxtPid: 'nxtPid' },
          },
          {
            page: '/[...slug]',
            regex: '^/(.+?)(?:/)?$',
            namedRegex: '^/(?<nxtPslug>.+?)(?:/)?$',
            routeKeys: { nxtPslug: 'nxtPslug' },
          },
        ],
      })
    );
    await fs.writeFile(
      path.join(distDir, 'app-path-routes-manifest.json'),
      JSON.stringify({
        '/page': '/',
        '/items/[id]/route': '/items/[id]',
        '/[...slug]/route': '/[...slug]',
      })
    );
    await fs.writeFile(
      path.join(distDir, 'server', 'app', 'page.js'),
      `module.exports.handler = async (_req, res) => { res.statusCode = 200; res.end('root'); };`
    );
    await fs.writeFile(
      path.join(distDir, 'server', 'app', 'items', '[id]', 'route.js'),
      `module.exports.handler = async (_req, res) => { res.statusCode = 200; res.end('items'); };`
    );
    await fs.writeFile(
      path.join(distDir, 'server', 'app', '[...slug]', 'route.js'),
      `module.exports.handler = async (_req, res) => { res.statusCode = 200; res.end('catchall'); };`
    );
    await fs.writeFile(
      path.join(projectDir, 'node_modules', 'next', 'package.json'),
      JSON.stringify({ name: 'next', main: 'setup-node-env.js' })
    );
    await fs.writeFile(
      path.join(projectDir, 'node_modules', 'next', 'setup-node-env.js'),
      ''
    );

    const launcherPath = path.join(projectDir, 'launcher.cjs');
    await fs.writeFile(
      launcherPath,
      getHandlerSource({
        projectRelativeDistDir: '.next',
        prerenderFallbackFalseMap: {
          '/items/[id]': null as unknown as string[],
        },
        nextConfig: {},
      })
    );

    const launcher = require(launcherPath) as LauncherModule;

    async function call(pathname: string) {
      const response = {
        statusCode: 0,
        body: undefined as string | undefined,
        setHeader() {},
        end(body?: string) {
          this.body = body;
        },
      };
      await launcher(
        {
          url: pathname,
          method: 'GET',
          headers: { host: 'example.test', 'x-matched-path': pathname },
        },
        response,
        {}
      );
      expect(response.statusCode).toBe(200);
      return response.body;
    }

    expect(await call('/index')).toBe('root');
    expect(await call('/items/anything')).toBe('items');
  });

  it('does not grow loadedModules on unnormalized fallback paths or cache invalid route exports', async () => {
    const projectDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'adapter-node-handler-cache-safety-')
    );
    projectDirs.push(projectDir);

    const distDir = path.join(projectDir, '.next');
    await fs.mkdir(path.join(distDir, 'server', 'app', 'api', 'health'), {
      recursive: true,
    });
    await fs.mkdir(path.join(distDir, 'server', 'app', 'flaky'), {
      recursive: true,
    });
    await fs.mkdir(path.join(distDir, 'server', 'app', 'thenable'), {
      recursive: true,
    });
    await fs.mkdir(path.join(projectDir, 'node_modules', 'next'), {
      recursive: true,
    });

    await fs.writeFile(
      path.join(distDir, 'routes-manifest.json'),
      JSON.stringify({
        staticRoutes: [
          { page: '/api/health', regex: '^/api/health(?:/)?$' },
          { page: '/flaky', regex: '^/flaky(?:/)?$' },
          { page: '/thenable', regex: '^/thenable(?:/)?$' },
        ],
        dynamicRoutes: [],
      })
    );
    await fs.writeFile(
      path.join(distDir, 'app-path-routes-manifest.json'),
      JSON.stringify({
        '/api/health/route': '/api/health',
        '/flaky/route': '/flaky',
        '/thenable/route': '/thenable',
      })
    );
    await fs.writeFile(
      path.join(distDir, 'server', 'app', 'api', 'health', 'route.js'),
      `module.exports.handler = async (_req, res) => { res.statusCode = 200; res.end('ok'); };`
    );
    const flakyRouteFile = path.join(
      distDir,
      'server',
      'app',
      'flaky',
      'route.js'
    );
    await fs.writeFile(flakyRouteFile, `module.exports = {};`);
    await fs.writeFile(
      path.join(distDir, 'server', 'app', 'thenable', 'route.js'),
      `let reads = 0;
      module.exports = {
        get then() {
          reads++;
          if (reads === 1) {
            return (resolve) => resolve({
              handler: async (_req, res) => { res.statusCode = 200; res.end('thenable-route'); },
            });
          }
          return undefined;
        },
      };`
    );
    await fs.writeFile(
      path.join(projectDir, 'node_modules', 'next', 'package.json'),
      JSON.stringify({ name: 'next', main: 'setup-node-env.js' })
    );
    await fs.writeFile(
      path.join(projectDir, 'node_modules', 'next', 'setup-node-env.js'),
      ''
    );

    const launcherSource = getHandlerSource({
      projectRelativeDistDir: '.next',
      prerenderFallbackFalseMap: {},
      nextConfig: {},
    }).replace(
      /const loadedModules = (?:\/\* @__PURE__ \*\/ )?new Map\(\);/,
      'const loadedModules = new Map(); globalThis.__testLoadedModules = loadedModules;'
    );
    const launcherPath = path.join(projectDir, 'launcher.cjs');
    await fs.writeFile(launcherPath, launcherSource);

    const launcher = require(launcherPath) as LauncherModule;

    async function call(url: string, matchedPath?: string) {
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
      await launcher({ url, method: 'GET', headers }, response, {});
      return response;
    }

    try {
      // Manifest-matched route is cached once.
      expect((await call('/api/health', '/api/health')).body).toBe('ok');
      const loadedModules = (
        globalThis as { __testLoadedModules?: Map<string, unknown> }
      ).__testLoadedModules;
      expect(loadedModules?.size).toBe(1);

      // Unnormalized fallback aliases still serve 200 without growing loadedModules.
      expect((await call('/api///health/route')).body).toBe('ok');
      expect((await call('/api////health/route')).body).toBe('ok');
      expect((await call('/api/health', '/seg/../api/health/route')).body).toBe(
        'ok'
      );
      expect(loadedModules?.size).toBe(1);

      // Invalid module export without handler is not cached and recovers once fixed.
      await expect(call('/flaky', '/flaky')).rejects.toThrow(TypeError);
      expect(loadedModules?.size).toBe(1);
      delete require.cache[require.resolve(flakyRouteFile)];
      await fs.writeFile(
        flakyRouteFile,
        `module.exports.handler = async (_req, res) => { res.statusCode = 200; res.end('recovered'); };`
      );
      expect((await call('/flaky', '/flaky')).body).toBe('recovered');
      expect(loadedModules?.size).toBe(2);

      // One-shot thenable route reads .then only once and caches resolved module.
      expect((await call('/thenable', '/thenable')).body).toBe(
        'thenable-route'
      );
      expect((await call('/thenable', '/thenable')).body).toBe(
        'thenable-route'
      );
      expect(loadedModules?.size).toBe(3);
    } finally {
      delete (globalThis as { __testLoadedModules?: unknown })
        .__testLoadedModules;
    }
  });

  it('normalizes .rsc suffixes, i18n locales, trailing slashes, and /_next/data paths', async () => {
    const projectDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'adapter-node-handler-normalization-')
    );
    projectDirs.push(projectDir);

    const distDir = path.join(projectDir, '.next');
    const routes = ['/', '/foo', '/foo.rsc-other', '/items/[id]', '/[...slug]'];
    const appManifest: Record<string, string> = {};

    for (const r of routes) {
      const entry = r === '/' ? '/page' : `${r}/page`;
      appManifest[entry] = r;
      const entryFile = path.join(distDir, 'server', 'app', `${entry}.js`);
      await fs.mkdir(path.dirname(entryFile), { recursive: true });
      await fs.writeFile(
        entryFile,
        `module.exports.handler = async (_req, res, ctx) => {
          res.statusCode = 200;
          res.end(JSON.stringify({ route: ${JSON.stringify(r)}, locale: ctx.requestMeta.locale }));
        };`
      );
    }

    await fs.mkdir(path.join(projectDir, 'node_modules', 'next'), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(distDir, 'routes-manifest.json'),
      JSON.stringify({
        staticRoutes: [
          { page: '/', regex: '^/(?:/)?$' },
          { page: '/foo', regex: '^/foo(?:/)?$' },
          { page: '/foo.rsc-other', regex: '^/foo\\.rsc-other(?:/)?$' },
        ],
        dynamicRoutes: [
          {
            page: '/items/[id]',
            regex: '^/items/([^/]+?)(?:/)?$',
            namedRegex: '^/items/(?<nxtPid>[^/]+?)(?:/)?$',
            routeKeys: { nxtPid: 'nxtPid' },
          },
          {
            page: '/[...slug]',
            regex: '^/(.+?)(?:/)?$',
            namedRegex: '^/(?<nxtPslug>.+?)(?:/)?$',
            routeKeys: { nxtPslug: 'nxtPslug' },
          },
        ],
        i18n: {
          locales: ['en-US', 'fr'],
          defaultLocale: 'en-US',
        },
      })
    );
    await fs.writeFile(
      path.join(distDir, 'app-path-routes-manifest.json'),
      JSON.stringify(appManifest)
    );
    await fs.writeFile(
      path.join(projectDir, 'node_modules', 'next', 'package.json'),
      JSON.stringify({ name: 'next', main: 'setup-node-env.js' })
    );
    await fs.writeFile(
      path.join(projectDir, 'node_modules', 'next', 'setup-node-env.js'),
      ''
    );

    const launcherPath = path.join(projectDir, 'launcher.cjs');
    await fs.writeFile(
      launcherPath,
      getHandlerSource({
        projectRelativeDistDir: '.next',
        prerenderFallbackFalseMap: {
          '/items/[id]': ['/items/en-only', '/fr/items/fr-only'],
        },
        nextConfig: {},
      })
    );

    const launcher = require(launcherPath) as LauncherModule;

    async function call(matchedPath: string) {
      const response = {
        statusCode: 0,
        body: undefined as string | undefined,
        setHeader() {},
        end(body?: string) {
          this.body = body;
        },
      };
      await launcher(
        {
          url: '/',
          method: 'GET',
          headers: { host: 'example.test', 'x-matched-path': matchedPath },
        },
        response,
        {}
      );
      expect(response.statusCode).toBe(200);
      if (response.body === undefined) {
        throw new Error('The route stub did not write a response body.');
      }
      return JSON.parse(response.body) as { route: string; locale?: string };
    }

    // .rsc and segment prefetch suffix normalization
    expect(await call('/foo.rsc')).toEqual({ route: '/foo' });
    expect(await call('/foo.segments/x.segment.rsc')).toEqual({
      route: '/foo',
    });
    expect(await call('/foo.segments/a/b.segment.rsc')).toEqual({
      route: '/foo',
    });
    expect(await call('/foo.rsc.segments/x.segment.rsc')).toEqual({
      route: '/foo',
    });
    expect(await call('/.rsc')).toEqual({ route: '/' });
    expect(await call('/foo.rsc-other')).toEqual({ route: '/foo.rsc-other' });

    // Trailing slash and empty pathname normalization
    expect(await call('/foo/')).toEqual({ route: '/foo' });
    expect(await call('/')).toEqual({ route: '/' });
    expect(await call('//')).toEqual({ route: '/' });
    expect(await call('')).toEqual({ route: '/' });

    // i18n locale stripping via precomputed lowercasedLocales
    expect(await call('/en-us/foo')).toEqual({
      route: '/foo',
      locale: 'en-US',
    });
    expect(await call('/EN-US/foo/')).toEqual({
      route: '/foo',
      locale: 'en-US',
    });
    expect(await call('/fr/foo.rsc')).toEqual({ route: '/foo', locale: 'fr' });
    expect(await call('/fr/foo.segments/nav.segment.rsc')).toEqual({
      route: '/foo',
      locale: 'fr',
    });
    expect(await call('/fr')).toEqual({ route: '/', locale: 'fr' });
    expect(await call('/fr/')).toEqual({ route: '/', locale: 'fr' });
    expect(await call('/fr/items/fr-only.rsc')).toEqual({
      route: '/items/[id]',
      locale: 'fr',
    });
    expect(await call('/fr/items/blocked')).toEqual({
      route: '/[...slug]',
      locale: 'fr',
    });
    expect(await call('/de/foo')).toEqual({ route: '/[...slug]' });

    // /_next/data normalization combined with /index.json and i18n
    expect(await call('/_next/data/build-id/index.json')).toEqual({
      route: '/',
    });
    expect(await call('/_next/data/build-id/en-us/foo.json')).toEqual({
      route: '/foo',
      locale: 'en-US',
    });
  });
});
