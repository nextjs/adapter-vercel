import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AdapterOutput } from 'next';
import { AdapterOutputType } from 'next/constants';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type FuncOutputs,
  getSourceFilePathFromPage,
  handleNodeOutputs,
  handlePrerenderOutputs,
  handleStaticOutputs,
} from '../../test/native-operations';

describe('getSourceFilePathFromPage', () => {
  let projectDir: string;

  beforeEach(async () => {
    projectDir = await fs.mkdtemp(path.join(os.tmpdir(), 'adapter-source-'));
  });

  afterEach(async () => {
    await fs.rm(projectDir, { recursive: true, force: true });
  });

  it('treats a generated route below a metadata file as unresolved', async () => {
    await fs.mkdir(path.join(projectDir, 'app'));
    await fs.writeFile(path.join(projectDir, 'app', 'favicon.ico'), '');

    await expect(
      getSourceFilePathFromPage({
        workPath: projectDir,
        page: '/favicon.ico/route',
        usesSrcDir: false,
      })
    ).resolves.toBe('');
  });

  it('still resolves an App Router directory entry', async () => {
    const source = path.posix.join('app', 'example', 'route.js');
    await fs.mkdir(path.dirname(path.join(projectDir, source)), {
      recursive: true,
    });
    await fs.writeFile(path.join(projectDir, source), '');

    await expect(
      getSourceFilePathFromPage({
        workPath: projectDir,
        page: '/example',
        usesSrcDir: false,
        allowExtensionless: false,
      })
    ).resolves.toBe(source);
  });
});

describe('handleNodeOutputs automatic fetch instrumentation', () => {
  let projectDir: string;
  let distDir: string;

  beforeEach(async () => {
    projectDir = await fs.mkdtemp(path.join(os.tmpdir(), 'adapter-node-'));
    distDir = path.join(projectDir, '.next');
    await fs.mkdir(distDir);
    await fs.writeFile(
      path.join(projectDir, 'package.json'),
      JSON.stringify({ engines: { node: '22.x' } })
    );
    await fs.writeFile(path.join(distDir, 'routes-manifest.json'), '{}');
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await fs.rm(projectDir, { recursive: true, force: true });
  });

  it.each([
    AdapterOutputType.PAGES,
    AdapterOutputType.APP_ROUTE,
    AdapterOutputType.MIDDLEWARE,
  ] as const)('serializes the current build flag for %s', async (type) => {
    const isMiddleware = type === AdapterOutputType.MIDDLEWARE;
    const output = {
      id: 'node-output',
      type,
      pathname: '/example',
      sourcePage: isMiddleware ? 'middleware' : '/example',
      filePath: path.join(distDir, 'example.js'),
      runtime: 'nodejs',
      assets: {},
      assetsHashes: {},
      config: {},
    } satisfies FuncOutputs[number];

    for (const [value, expected] of [
      ['1', true],
      [undefined, false],
      ['', false],
      ['0', false],
      ['true', false],
      ['1', true],
    ] as const) {
      vi.stubEnv(
        'VERCEL_TRACING_DISABLE_AUTOMATIC_FETCH_INSTRUMENTATION',
        value
      );
      const vercelOutputDir = await fs.mkdtemp(
        path.join(projectDir, 'output-')
      );

      await handleNodeOutputs([output], {
        config: {},
        distDir,
        repoRoot: projectDir,
        projectDir,
        nextVersion: '16.3.0-canary.96',
        isMiddleware,
        prerenderFallbackFalseMap: {},
        vercelOutputDir,
      });

      const config = JSON.parse(
        await fs.readFile(
          path.join(vercelOutputDir, 'functions/example.func/.vc-config.json'),
          'utf8'
        )
      );
      expect(
        config.shouldDisableAutomaticFetchInstrumentation,
        `flag: ${value}`
      ).toBe(expected);
      expect(config.launcherType).toBe('Nodejs');
      expect(Boolean(config.useWebApi)).toBe(isMiddleware);
    }
  });

  it('disables automatic fetch instrumentation when default tracing was injected', async () => {
    vi.stubEnv('VERCEL_TRACING_DISABLE_AUTOMATIC_FETCH_INSTRUMENTATION', '');
    const output = {
      id: 'node-output',
      type: AdapterOutputType.APP_ROUTE,
      pathname: '/example',
      sourcePage: '/example',
      filePath: path.join(distDir, 'example.js'),
      runtime: 'nodejs',
      assets: {},
      assetsHashes: {},
      config: {},
    } satisfies FuncOutputs[number];

    for (const injected of [true, false]) {
      const vercelOutputDir = await fs.mkdtemp(
        path.join(projectDir, 'output-')
      );
      await handleNodeOutputs([output], {
        config: {},
        distDir,
        repoRoot: projectDir,
        projectDir,
        nextVersion: '16.5.0',
        prerenderFallbackFalseMap: {},
        vercelOutputDir,
        disableAutomaticFetchInstrumentation: injected,
      });
      const config = JSON.parse(
        await fs.readFile(
          path.join(vercelOutputDir, 'functions/example.func/.vc-config.json'),
          'utf8'
        )
      );
      expect(config.shouldDisableAutomaticFetchInstrumentation).toBe(injected);
    }
  });
});

const RSC_CONTENT_TYPE = 'text/x-component';
const HTML_CONTENT_TYPE = 'text/html; charset=utf-8';

// React copies the keys of elements enclosing a postponed boundary into the
// serialized state; non-ASCII characters produce more UTF-8 bytes than UTF-16
// code units, which determines where the postponed body begins.
const POSTPONED_STATE =
  '46[["slug",["%%drp%%","d"]]][1,{"nav":"Doppelgänger"}]null';

async function isSameFile(a: string, b: string) {
  return (await fs.stat(a)).ino === (await fs.stat(b)).ino;
}

describe('handleStaticOutputs', () => {
  let projectDir: string;
  let vercelOutputDir: string;

  beforeEach(async () => {
    projectDir = await fs.mkdtemp(path.join(os.tmpdir(), 'adapter-static-'));
    vercelOutputDir = path.join(projectDir, '.next/output');
    await fs.mkdir(path.join(vercelOutputDir, 'static/_next/static'), {
      recursive: true,
    });
  });

  afterEach(async () => {
    await fs.rm(projectDir, { recursive: true, force: true });
  });

  async function writeBuildFile(name: string, content: string) {
    const filePath = path.join(projectDir, '.next', name);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, content);
    return filePath;
  }

  function staticFile(
    pathname: string,
    filePath: string
  ): AdapterOutput['STATIC_FILE'] {
    return {
      id: pathname,
      type: AdapterOutputType.STATIC_FILE,
      pathname,
      filePath,
    };
  }

  async function handle(outputs: Array<AdapterOutput['STATIC_FILE']>) {
    await handleStaticOutputs(outputs, {
      config: {},
      vercelConfig: { version: 3, overrides: {} },
      vercelOutputDir,
    });
  }

  const inOutput = (name: string) => path.join(vercelOutputDir, 'static', name);

  it('puts a static file into the output as the file the build wrote', async () => {
    const filePath = await writeBuildFile(
      'static/chunks/main.js',
      'console.log("main")'
    );

    await handle([staticFile('/_next/static/chunks/main.js', filePath)]);

    expect(
      await isSameFile(inOutput('_next/static/chunks/main.js'), filePath)
    ).toBe(true);
  });

  it.each([2, 3])(
    'accepts the same file for the same destination %i times',
    async (times) => {
      const filePath = await writeBuildFile(
        'server/pages/en/404.html',
        '<html>404</html>'
      );

      await handle(
        Array.from({ length: times }, () => staticFile('/en/404', filePath))
      );

      expect(await isSameFile(inOutput('en/404.html'), filePath)).toBe(true);
    }
  );

  it('gives one file to several destinations', async () => {
    const filePath = await writeBuildFile('server/rsc-fallback.json', '{}');

    await handle([
      staticFile('/about.rsc', filePath),
      staticFile('/contact.rsc', filePath),
    ]);

    expect(await isSameFile(inOutput('about.rsc'), filePath)).toBe(true);
    expect(await isSameFile(inOutput('contact.rsc'), filePath)).toBe(true);
  });

  it('replaces a file that is already at the destination', async () => {
    const filePath = await writeBuildFile('static/chunks/main.js', 'new');
    const destination = inOutput('_next/static/chunks/main.js');
    await fs.mkdir(path.dirname(destination), { recursive: true });
    await fs.writeFile(destination, 'old');

    await handle([staticFile('/_next/static/chunks/main.js', filePath)]);

    expect(await isSameFile(destination, filePath)).toBe(true);
  });

  it('replaces a directory that is already at the destination', async () => {
    const filePath = await writeBuildFile('server/app/feed.body', 'feed');
    await fs.mkdir(inOutput('feed'), { recursive: true });
    await fs.writeFile(path.join(inOutput('feed'), 'old.txt'), 'old');

    await handle([staticFile('/feed', filePath)]);

    expect(await isSameFile(inOutput('feed'), filePath)).toBe(true);
  });

  it('links the new file when the same destination comes again later', async () => {
    const first = await writeBuildFile('server/pages/en/404.html', 'first');
    await handle([staticFile('/en/404', first)]);
    await fs.rm(first);
    const second = await writeBuildFile('server/pages/en/404.html', 'second');

    await handle([staticFile('/en/404', second)]);

    expect(await isSameFile(inOutput('en/404.html'), second)).toBe(true);
    expect(await fs.readFile(inOutput('en/404.html'), 'utf8')).toBe('second');
  });

  it('fails when a file is missing, and links that destination afterwards', async () => {
    const filePath = path.join(projectDir, '.next/server/pages/en/404.html');

    await expect(
      handle([staticFile('/en/404', filePath), staticFile('/en/404', filePath)])
    ).rejects.toThrow();

    await writeBuildFile('server/pages/en/404.html', '<html>404</html>');
    await handle([staticFile('/en/404', filePath)]);

    expect(await isSameFile(inOutput('en/404.html'), filePath)).toBe(true);
  });
});

describe('handlePrerenderOutputs', () => {
  let vercelOutputDir: string;

  const parentOutput = {
    id: 'parent-1',
    type: AdapterOutputType.APP_PAGE,
    pathname: '/blog',
    route: '/blog',
    sourcePage: '/blog',
    filePath: '/app/.next/server/app/blog/page.js',
    runtime: 'nodejs',
    assets: {},
    config: {},
  } as unknown as FuncOutputs[number];

  const nodeOutputsParentMap = new Map<string, FuncOutputs[number]>([
    [parentOutput.id, parentOutput],
  ]);

  function makePrerenderOutput(
    fallback: AdapterOutput['PRERENDER']['fallback']
  ): AdapterOutput['PRERENDER'] {
    return {
      id: 'prerender-1',
      type: AdapterOutputType.PRERENDER,
      pathname: '/blog',
      route: '/blog',
      parentOutputId: parentOutput.id,
      groupId: 1,
      config: {
        allowQuery: [],
      },
      fallback,
    };
  }

  beforeEach(async () => {
    vercelOutputDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'adapter-prerender-')
    );
  });

  afterEach(async () => {
    await fs.rm(vercelOutputDir, { recursive: true, force: true });
  });

  it('writes state-length as UTF-8 byte length matching the postponed state bytes in the HTML fallback', async () => {
    const htmlShell = '<!DOCTYPE html><html><body>shell</body></html>';
    const htmlFilePath = path.join(vercelOutputDir, 'source.html');
    await fs.writeFile(htmlFilePath, htmlShell);

    expect(Buffer.byteLength(POSTPONED_STATE, 'utf8')).toBeGreaterThan(
      POSTPONED_STATE.length
    );

    await handlePrerenderOutputs(
      [
        makePrerenderOutput({
          postponedState: POSTPONED_STATE,
          filePath: htmlFilePath,
        }),
      ],
      {
        config: {},
        vercelOutputDir,
        nodeOutputsParentMap,
        rscContentType: RSC_CONTENT_TYPE,
        varyHeader: 'rsc',
      }
    );

    const config = JSON.parse(
      await fs.readFile(
        path.join(vercelOutputDir, 'functions', 'blog.prerender-config.json'),
        'utf8'
      )
    );
    const contentType: string = config.initialHeaders['content-type'];
    const match = contentType.match(
      /^application\/x-nextjs-pre-render; state-length=(\d+); origin="(.+)"$/
    );
    expect(match).not.toBeNull();
    if (!match) {
      throw new Error('Expected pre-render content-type header');
    }

    const stateLength = Number(match[1]);
    expect(match[2]).toBe(HTML_CONTENT_TYPE);
    expect(stateLength).toBe(Buffer.byteLength(POSTPONED_STATE, 'utf8'));

    const fallbackBytes = await fs.readFile(
      path.join(vercelOutputDir, 'functions', 'blog.prerender-fallback.html')
    );
    expect(fallbackBytes.subarray(0, stateLength).toString('utf8')).toBe(
      POSTPONED_STATE
    );
    expect(fallbackBytes.subarray(stateLength).toString('utf8')).toBe(
      htmlShell
    );
  });

  it('writes state-length as UTF-8 byte length for postponed RSC fallbacks', async () => {
    const rscShell = '0:["$@1",["development",null]]\n';
    const rscFilePath = path.join(vercelOutputDir, 'source.rsc');
    await fs.writeFile(rscFilePath, rscShell);

    await handlePrerenderOutputs(
      [
        {
          ...makePrerenderOutput({
            postponedState: POSTPONED_STATE,
            filePath: rscFilePath,
          }),
          pathname: '/blog.rsc',
        },
      ],
      {
        config: {},
        vercelOutputDir,
        nodeOutputsParentMap,
        rscContentType: RSC_CONTENT_TYPE,
        varyHeader: 'rsc',
      }
    );

    const config = JSON.parse(
      await fs.readFile(
        path.join(
          vercelOutputDir,
          'functions',
          'blog.rsc.prerender-config.json'
        ),
        'utf8'
      )
    );
    const expectedLength = Buffer.byteLength(POSTPONED_STATE, 'utf8');
    expect(config.initialHeaders['content-type']).toBe(
      `application/x-nextjs-pre-render; state-length=${expectedLength}; origin=${JSON.stringify(RSC_CONTENT_TYPE)}`
    );

    const fallbackBytes = await fs.readFile(
      path.join(vercelOutputDir, 'functions', 'blog.rsc.prerender-fallback.rsc')
    );
    expect(fallbackBytes.subarray(0, expectedLength).toString('utf8')).toBe(
      POSTPONED_STATE
    );
    expect(fallbackBytes.subarray(expectedLength).toString('utf8')).toBe(
      rscShell
    );
  });

  describe('a fallback without postponed state', () => {
    const html = '<!DOCTYPE html><html><body>page</body></html>';
    let filePath: string;
    let fallbackPath: string;

    beforeEach(async () => {
      filePath = path.join(vercelOutputDir, 'source.html');
      fallbackPath = path.join(
        vercelOutputDir,
        'functions',
        'blog.prerender-fallback.html'
      );
      await fs.writeFile(filePath, html);
    });

    const blog = () =>
      makePrerenderOutput({
        filePath,
        initialHeaders: { 'content-type': HTML_CONTENT_TYPE },
      });

    async function writeFallbacks(
      outputs: Array<AdapterOutput['PRERENDER']>,
      parents = nodeOutputsParentMap
    ) {
      await handlePrerenderOutputs(outputs, {
        config: {},
        vercelOutputDir,
        nodeOutputsParentMap: parents,
        rscContentType: RSC_CONTENT_TYPE,
        varyHeader: 'rsc',
      });
    }

    it('is the file the build wrote, under a second name', async () => {
      await writeFallbacks([blog()]);

      expect(await isSameFile(fallbackPath, filePath)).toBe(true);
    });

    it.each([2, 3])('accepts the same page %i times', async (times) => {
      await writeFallbacks(Array.from({ length: times }, blog));

      expect(await isSameFile(fallbackPath, filePath)).toBe(true);
    });

    it('gives one file to the fallbacks of several pages', async () => {
      const docs: AdapterOutput['PRERENDER'] = {
        ...blog(),
        id: 'prerender-2',
        pathname: '/docs',
        route: '/docs',
        parentOutputId: 'parent-2',
      };
      const parents = new Map(nodeOutputsParentMap).set('parent-2', {
        ...parentOutput,
        id: 'parent-2',
        pathname: '/docs',
      });

      await writeFallbacks([blog(), docs], parents);

      expect(await isSameFile(fallbackPath, filePath)).toBe(true);
      expect(
        await isSameFile(
          path.join(vercelOutputDir, 'functions/docs.prerender-fallback.html'),
          filePath
        )
      ).toBe(true);
    });
  });

  async function writtenConfigs(outputs: AdapterOutput['PRERENDER'][]) {
    await handlePrerenderOutputs(outputs, {
      config: {},
      vercelOutputDir,
      nodeOutputsParentMap,
      rscContentType: RSC_CONTENT_TYPE,
      varyHeader: 'rsc',
    });

    return Promise.all(
      outputs.map(async (output) =>
        JSON.parse(
          await fs.readFile(
            path.join(
              vercelOutputDir,
              'functions',
              `${output.pathname.slice(1)}.prerender-config.json`
            ),
            'utf8'
          )
        )
      )
    );
  }

  async function writtenConfig(output: AdapterOutput['PRERENDER']) {
    const [config] = await writtenConfigs([output]);
    return config;
  }

  describe('initialMetadata', () => {
    it('carries compute and htmlSize verbatim', async () => {
      const config = await writtenConfig({
        ...makePrerenderOutput(undefined),
        routeType: 'page',
        response: 'initial',
        compute: 'resuming',
        htmlSize: 2048,
      });

      expect(config.initialMetadata).toEqual({
        compute: 'resuming',
        htmlSize: 2048,
      });
    });

    it('preserves a zero htmlSize as an explicit zero, not absent', async () => {
      const config = await writtenConfig({
        ...makePrerenderOutput(undefined),
        routeType: 'page',
        response: 'initial',
        compute: 'resuming',
        htmlSize: 0,
      });

      expect(config.initialMetadata).toEqual({
        compute: 'resuming',
        htmlSize: 0,
      });
    });

    it('omits htmlSize when Next.js omitted it (e.g. route handler or Pages Router)', async () => {
      const config = await writtenConfig({
        ...makePrerenderOutput(undefined),
        routeType: 'route',
        response: 'complete',
        compute: 'static',
      });

      expect(config.initialMetadata).toEqual({ compute: 'static' });
      expect(config.initialMetadata).not.toHaveProperty('htmlSize');
    });

    it('omits initialMetadata when Next.js supplied no compute', async () => {
      const config = await writtenConfig(makePrerenderOutput(undefined));

      expect(config).not.toHaveProperty('initialMetadata');
    });
  });

  describe('onMiss', () => {
    it.each([
      {
        name: 'complete static output',
        response: 'complete',
        compute: 'static',
        onMiss: 'sync',
      },
      {
        name: 'HTML with client-only pending UI',
        response: 'initial',
        compute: 'static',
        onMiss: 'sync',
      },
      {
        name: 'static navigation without a fallback',
        response: 'empty',
        compute: 'static',
        onMiss: 'sync',
      },
      {
        name: 'explicitly blocking parameter matching',
        response: 'empty',
        compute: 'blocking',
        onMiss: 'sync',
      },
      {
        name: 'partial HTML with server continuation',
        response: 'initial',
        compute: 'resuming',
        onMiss: 'dynamic',
      },
      {
        name: 'request-time rendering without initial content',
        response: 'empty',
        compute: 'dynamic',
        onMiss: 'dynamic',
      },
    ] as const)(
      'emits $onMiss for $name',
      async ({ response, compute, onMiss }) => {
        const config = await writtenConfig({
          ...makePrerenderOutput(undefined),
          routeType: 'page',
          response,
          compute,
        });

        expect(config.onMiss).toBe(onMiss);
      }
    );

    it('derives independent HTML and full-route RSC policies within a group', async () => {
      const [htmlConfig, rscConfig] = await writtenConfigs([
        {
          ...makePrerenderOutput(undefined),
          routeType: 'shell',
          response: 'complete',
          compute: 'static',
          htmlSize: 128,
        },
        {
          ...makePrerenderOutput(undefined),
          id: 'prerender-2',
          pathname: '/blog.rsc',
          routeType: 'shell',
          response: 'empty',
          compute: 'dynamic',
        },
      ]);

      expect(htmlConfig.onMiss).toBe('sync');
      expect(htmlConfig.initialMetadata).toEqual({
        compute: 'static',
        htmlSize: 128,
      });
      expect(rscConfig.onMiss).toBe('dynamic');
      expect(rscConfig.initialMetadata).toEqual({ compute: 'dynamic' });
    });

    it.each([
      '/blog',
      '/blog.rsc',
      '/blog.segments/_full.segment.rsc',
      '/blog.json',
    ])('omits onMiss for unclassified output %s', async (pathname) => {
      const config = await writtenConfig({
        ...makePrerenderOutput(undefined),
        pathname,
      });

      expect(config).not.toHaveProperty('onMiss');
    });

    it('omits onMiss for Route Handler outputs', async () => {
      const config = await writtenConfig({
        ...makePrerenderOutput(undefined),
        routeType: 'route',
        response: 'complete',
        compute: 'static',
      });

      expect(config).not.toHaveProperty('onMiss');
      expect(config.initialMetadata).toEqual({ compute: 'static' });
    });
  });
});
