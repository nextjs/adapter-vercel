const ISR_PARENT_PATH = '/isr/generated/[id]';

function isrPath(index) {
  return `/isr/generated/page-${String(index).padStart(5, '0')}`;
}

function getWorkload(env = process.env) {
  const defaults = {
    pages: ['BENCHMARK_PAGES', 1149],
    routes: ['BENCHMARK_ROUTES', 37],
    edgeRoutes: ['BENCHMARK_EDGE_ROUTES', 2377],
    tracedFiles: ['BENCHMARK_TRACED_FILES', 280],
    isrPages: ['BENCHMARK_ISR_PAGES', 1149],
  };
  return Object.fromEntries(
    Object.entries(defaults).map(([key, [name, defaultValue]]) => {
      const count = Number(env[name] ?? defaultValue);
      if (!Number.isSafeInteger(count) || count < 0) {
        throw new Error(`${name} must be a non-negative integer`);
      }
      return [key, count];
    })
  );
}

module.exports = { getWorkload, ISR_PARENT_PATH, isrPath };
