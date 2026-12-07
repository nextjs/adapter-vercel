import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import utils from './adapter-utils.cjs';
import { generate } from './generate.mjs';
import workload from './workload.cjs';

const { getWorkload, ISR_PARENT_PATH, isrPath } = workload;
const { summarizeOutputs, createBenchmarkAdapter, loadAdapter } = utils;

function outputs(prerenders = []) {
  return {
    pages: [{ id: 'isr-parent', pathname: ISR_PARENT_PATH }],
    appPages: [{ id: 'ppr-parent', pathname: '/ppr' }],
    pagesApi: [],
    appRoutes: [],
    staticFiles: [],
    prerenders,
    middleware: undefined,
  };
}
function prerender(pathname, fallback, parentOutputId = 'isr-parent') {
  return { id: pathname, pathname, parentOutputId, fallback };
}
function html(index) {
  return prerender(isrPath(index), { filePath: `/tmp/${index}.html` });
}

test('defaults and overrides preserve the old workload and add 1,149 ISR pages', () => {
  assert.deepEqual(getWorkload({}), {
    pages: 1149,
    routes: 37,
    edgeRoutes: 2377,
    tracedFiles: 280,
    isrPages: 1149,
  });
  assert.equal(getWorkload({ BENCHMARK_ISR_PAGES: '0' }).isrPages, 0);
  assert.equal(
    getWorkload({ BENCHMARK_ISR_PAGES: '8', BENCHMARK_VARIANTS: '3' }).isrPages,
    8
  );
  for (const value of ['-1', '1.2', 'NaN', 'Infinity', '9007199254740992']) {
    assert.throws(
      () => getWorkload({ BENCHMARK_ISR_PAGES: value }),
      /BENCHMARK_ISR_PAGES must be a non-negative integer/
    );
  }
});

test('real generator writes ISR APIs, preserves other inputs, and removes stale routes', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'benchmark-generate-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = {
    BENCHMARK_PAGES: '1',
    BENCHMARK_ROUTES: '1',
    BENCHMARK_EDGE_ROUTES: '1',
    BENCHMARK_TRACED_FILES: '1',
    BENCHMARK_ISR_PAGES: '3',
  };
  await generate(root, env);
  const sourcePath = path.join(root, 'pages/isr/generated/[id].jsx');
  const source = await readFile(sourcePath, 'utf8');
  assert.match(source, /getStaticPaths/);
  assert.match(source, /length: 3/);
  assert.match(source, /getStaticProps/);
  assert.match(source, /revalidate: 60/);
  assert.match(source, /fallback: 'blocking'/);
  for (const file of [
    'app/[variant]/items/generated/page-00000/page.jsx',
    'app/[variant]/items/generated/api-00000/route.js',
    'pages/api/generated/edge-00000.js',
    'traced/pkg-00/module-0000.js',
  ]) {
    assert.equal((await stat(path.join(root, file))).isFile(), true);
  }
  await generate(root, { ...env, BENCHMARK_ISR_PAGES: '1' });
  assert.match(await readFile(sourcePath, 'utf8'), /length: 1/);
  await generate(root, { ...env, BENCHMARK_ISR_PAGES: '0' });
  await assert.rejects(stat(sourcePath), { code: 'ENOENT' });
});

test('fallback categories reconcile and ISR attribution follows parent metadata, not JSON pathname', () => {
  const data = outputs([
    html(0),
    prerender('/_next/data/build/isr/generated/page-00000.json', {
      filePath: '/tmp/0.json',
    }),
    prerender('/other', { filePath: '/tmp/0.txt', postponedState: '' }),
    prerender(
      '/ppr',
      { filePath: '/tmp/ppr.html', postponedState: 'state' },
      'ppr-parent'
    ),
    prerender('/ppr.rsc', { postponedState: 'state' }, 'ppr-parent'),
    prerender('/empty', undefined),
    prerender('/empty-state', { postponedState: '' }),
    prerender('/no-file', { filePath: 123 }),
    prerender('/orphan', { filePath: '/tmp/orphan.html' }, 'missing'),
  ]);
  data.pagesApi.push({ id: 'api' });
  data.appRoutes.push({ id: 'route' });
  data.staticFiles.push({ id: 'static' });
  data.middleware = { id: 'middleware' };
  const before = structuredClone(data);
  const summary = summarizeOutputs(data, 1);
  assert.deepEqual(summary.outputEntries, {
    pages: 1,
    appPages: 1,
    pagesApi: 1,
    appRoutes: 1,
    staticFiles: 1,
    prerenders: 9,
    middleware: 1,
  });
  assert.deepEqual(summary.prerenderFallbacks, {
    total: 9,
    fileWithoutPostponed: 4,
    fileWithPostponed: 1,
    postponedOnly: 1,
    none: 3,
  });
  assert.deepEqual(summary.isr, {
    requestedPages: 1,
    fileWithoutPostponed: 3,
    html: 1,
    json: 1,
    other: 1,
    distinctHtmlPages: 1,
  });
  assert.deepEqual(data, before);
});

test('coverage requires a distinct eligible HTML fallback for every requested ISR page', () => {
  assert.equal(
    summarizeOutputs(outputs([html(0), html(1)]), 2).isr.distinctHtmlPages,
    2
  );
  assert.equal(summarizeOutputs(outputs(), 0).isr.html, 0);
  for (const entries of [
    [],
    [html(0), html(0)],
    [
      html(0),
      prerender(isrPath(1), {
        filePath: '/tmp/1.html',
        postponedState: 'state',
      }),
    ],
    [html(0), prerender('/wrong-route', { filePath: '/tmp/1.html' })],
    [html(0), prerender(isrPath(1), { filePath: '/tmp/1.json' })],
  ]) {
    assert.throws(
      () => summarizeOutputs(outputs(entries), 2),
      /ISR coverage: expected 2 distinct HTML pages, observed/
    );
  }
});

test('wrapper delegates receiver, arguments, hooks and return values and logs successful counts', async () => {
  const calls = [];
  const real = {
    name: 'Vercel',
    marker: {},
    getCapabilities(...args) {
      assert.equal(this, real);
      calls.push(args);
      return { deploymentId: true };
    },
    modifyConfig(config) {
      assert.equal(this, real);
      return config;
    },
    async onBuildComplete(context) {
      assert.equal(this, real);
      calls.push(context);
      return 'done';
    },
  };
  const logs = [];
  const wrapped = createBenchmarkAdapter(real, {
    isrPages: 1,
    adapterPath: '/adapter.js',
    log: (line) => logs.push(line),
  });
  const capabilities = wrapped.getCapabilities('argument');
  assert.deepEqual(capabilities, { deploymentId: true });
  const config = {};
  assert.equal(wrapped.modifyConfig(config), config);
  const context = { outputs: outputs([html(0)]), other: {} };
  assert.equal(await wrapped.onBuildComplete(context), 'done');
  assert.equal(calls[1], context);
  assert.equal(wrapped.marker, real.marker);
  assert.equal(logs.length, 1);
  assert.equal(
    JSON.parse(logs[0].replace('BENCHMARK_OUTPUT_ENTRIES ', '')).isr.html,
    1
  );
});

test('wrapper propagates selected adapter errors and never reports a successful summary on failure', async () => {
  const error = new Error('delegate failed');
  const real = {
    name: 'test',
    onBuildComplete() {
      throw error;
    },
  };
  const logs = [];
  const wrapped = createBenchmarkAdapter(real, {
    isrPages: 0,
    log: (line) => logs.push(line),
  });
  await assert.rejects(
    wrapped.onBuildComplete({ outputs: outputs() }),
    (caught) => caught === error
  );
  assert.deepEqual(logs, []);
});

test('adapter override accepts absolute modules and rejects invalid paths/modules clearly', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'benchmark-adapter-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const modulePath = path.join(root, 'valid.cjs');
  await writeFile(
    modulePath,
    "module.exports = { name: 'fixture', onBuildComplete() {} };\n"
  );
  assert.equal(loadAdapter(modulePath).adapter.name, 'fixture');
  assert.equal(loadAdapter(modulePath).adapterPath, modulePath);
  assert.throws(
    () => loadAdapter('./relative.cjs'),
    /BENCHMARK_ADAPTER_PATH must be an absolute/
  );
  assert.throws(
    () => loadAdapter(path.join(root, 'missing.cjs')),
    /Unable to load benchmark adapter/
  );
  const invalid = path.join(root, 'invalid.cjs');
  await writeFile(invalid, 'module.exports = {};\n');
  assert.throws(
    () => loadAdapter(invalid),
    /must export an adapter with a name and onBuildComplete/
  );
});
