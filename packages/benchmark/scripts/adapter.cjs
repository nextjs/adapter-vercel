const { createBenchmarkAdapter, loadAdapter } = require('./adapter-utils.cjs');
const { getWorkload } = require('./workload.cjs');

const { adapter, adapterPath } = loadAdapter(
  process.env.BENCHMARK_ADAPTER_PATH
);
module.exports = createBenchmarkAdapter(adapter, {
  adapterPath,
  isrPages: getWorkload().isrPages,
});
