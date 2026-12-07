const path = require('node:path');
const { ISR_PARENT_PATH, isrPath } = require('./workload.cjs');

// Count public output entries, not paths on disk or inferred handler calls.
function summarizeOutputs(outputs, requestedPages) {
  const outputEntries = Object.fromEntries(
    [
      'pages',
      'appPages',
      'pagesApi',
      'appRoutes',
      'staticFiles',
      'prerenders',
    ].map((key) => [key, outputs[key].length])
  );
  outputEntries.middleware = Number(Boolean(outputs.middleware));
  const prerenderFallbacks = {
    total: outputs.prerenders.length,
    fileWithoutPostponed: 0,
    fileWithPostponed: 0,
    postponedOnly: 0,
    none: 0,
  };
  const isr = {
    requestedPages,
    fileWithoutPostponed: 0,
    html: 0,
    json: 0,
    other: 0,
    distinctHtmlPages: 0,
  };
  const isrParents = new Set(
    outputs.pages
      .filter((entry) => entry.pathname === ISR_PARENT_PATH)
      .map((entry) => entry.id)
  );
  const htmlPaths = new Set();
  for (const output of outputs.prerenders) {
    const fallback = output.fallback;
    // Match the adapter's file-backed guard and truthy postponed-state predicate.
    const hasFile = typeof fallback?.filePath === 'string';
    const postponed = Boolean(fallback?.postponedState);
    const category = hasFile
      ? postponed
        ? 'fileWithPostponed'
        : 'fileWithoutPostponed'
      : postponed
        ? 'postponedOnly'
        : 'none';
    prerenderFallbacks[category]++;
    if (hasFile && !postponed && isrParents.has(output.parentOutputId)) {
      isr.fileWithoutPostponed++;
      const extension = path.extname(fallback.filePath);
      const kind =
        extension === '.html'
          ? 'html'
          : extension === '.json'
            ? 'json'
            : 'other';
      isr[kind]++;
      if (kind === 'html') htmlPaths.add(output.pathname);
    }
  }
  for (let index = 0; index < requestedPages; index++) {
    if (htmlPaths.has(isrPath(index))) isr.distinctHtmlPages++;
  }
  if (isr.distinctHtmlPages !== requestedPages) {
    throw new Error(
      `ISR coverage: expected ${requestedPages} distinct HTML pages, observed ${isr.distinctHtmlPages} with file-backed fallbacks and no postponed state`
    );
  }
  return { outputEntries, prerenderFallbacks, isr };
}

function loadAdapter(override) {
  if (override !== undefined && !path.isAbsolute(override)) {
    throw new Error(
      'BENCHMARK_ADAPTER_PATH must be an absolute local module path'
    );
  }
  let adapterPath;
  let adapter;
  try {
    adapterPath = require.resolve(override ?? '@next-community/adapter-vercel');
    const loaded = require(adapterPath);
    adapter = loaded.default ?? loaded;
  } catch (cause) {
    throw new Error(
      `Unable to load benchmark adapter: ${override ?? '@next-community/adapter-vercel'} (build it first)`,
      { cause }
    );
  }
  if (
    typeof adapter?.name !== 'string' ||
    typeof adapter.onBuildComplete !== 'function'
  ) {
    throw new Error(
      `${adapterPath} must export an adapter with a name and onBuildComplete`
    );
  }
  return { adapter, adapterPath };
}

function createBenchmarkAdapter(
  adapter,
  { isrPages, adapterPath, log = console.log }
) {
  // Bind the delegate's hooks so wrapping does not change their receiver.
  const wrapped = Object.fromEntries(
    Object.entries(adapter).map(([key, value]) => [
      key,
      typeof value === 'function' ? value.bind(adapter) : value,
    ])
  );
  wrapped.onBuildComplete = async (...args) => {
    const summary = summarizeOutputs(args[0].outputs, isrPages);
    const result = await adapter.onBuildComplete(...args);
    log(
      `BENCHMARK_OUTPUT_ENTRIES ${JSON.stringify({ adapterPath, ...summary })}`
    );
    return result;
  };
  return wrapped;
}

module.exports = { summarizeOutputs, loadAdapter, createBenchmarkAdapter };
