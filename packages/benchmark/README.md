# Adapter build-output benchmark

This app models the adapter's workload in a large app build:

- Nested App Router pages under a dynamic variant parameter, with partial
  prerender shells that deliberately contain postponed state.
- Pages Router ISR pages with build-time HTML and JSON fallbacks **without
  postponed state**, generated under `/isr/generated/[id]`.
- Route handlers, edge API routes, middleware, and extra traced files.

Edge functions are Pages Router API routes in `pages/api/generated/`, because
App Router rejects the `runtime` segment config with `cacheComponents` enabled.
The ISR pages use `getStaticPaths` with blocking fallback and `getStaticProps`
with 60-second revalidation. The ISR count is independent of App Router variants.

## Running

From the repository root:

```sh
pnpm install --frozen-lockfile
pnpm --filter @next-community/adapter-vercel build
BENCHMARK_PAGES=8 BENCHMARK_ISR_PAGES=8 BENCHMARK_ROUTES=2 BENCHMARK_EDGE_ROUTES=2 BENCHMARK_VARIANTS=2 BENCHMARK_TRACED_FILES=8 pnpm --filter @next-community/adapter-benchmark benchmark
```

For the mixed full-size run, omit the workload environment variables:

| Variable | Default | Input being generated |
| --- | ---: | --- |
| `BENCHMARK_PAGES` | 1,149 | PPR page routes, multiplied by variants |
| `BENCHMARK_ISR_PAGES` | 1,149 | Total ISR pages, not multiplied by variants |
| `BENCHMARK_ROUTES` | 37 | App route handlers, multiplied by variants |
| `BENCHMARK_EDGE_ROUTES` | 2,377 | Edge API routes |
| `BENCHMARK_VARIANTS` | 1 | App Router variants |
| `BENCHMARK_TRACED_FILES` | 280 | Additional files traced into each function |

**The default workload has intentionally expanded by 1,149 ISR pages.** Set
`BENCHMARK_ISR_PAGES=0` to recover the previous route workload. Do not compare old
and new defaults without fixing all counts explicitly. The generator removes
stale generated ISR routes when reducing the count or setting it to zero.
Counts must be safe non-negative integers (`BENCHMARK_VARIANTS` remains positive).

To concentrate on a sizeable non-postponed fallback workload:

```sh
BENCHMARK_PAGES=0 BENCHMARK_ISR_PAGES=1149 BENCHMARK_ROUTES=0 BENCHMARK_EDGE_ROUTES=0 BENCHMARK_VARIANTS=1 BENCHMARK_TRACED_FILES=280 pnpm --filter @next-community/adapter-benchmark benchmark
```

Build outputs and generated routes/files are ignored by Git. Run focused tests
with `pnpm --filter @next-community/adapter-benchmark test`.

## Output-entry counts and coverage

A benchmark-local wrapper delegates to the real adapter and emits one JSON line
prefixed `BENCHMARK_OUTPUT_ENTRIES` after successful output handling. It reads
only the public `onBuildComplete` output metadata; it does not modify outputs.
Normal applications using the adapter directly are unaffected.

The summary contains:

- `adapterPath`: the resolved real adapter module used by this build.
- `outputEntries`: counts of `pages`, `appPages`, `pagesApi`, `appRoutes`,
  `staticFiles`, `prerenders`, and `middleware` (0 or 1).
- `prerenderFallbacks`: `total` and four mutually exclusive categories:
  `fileWithoutPostponed`, `fileWithPostponed`, `postponedOnly`, and `none`.
  The four categories sum to `total` (also `outputEntries.prerenders`). A
  file-backed fallback has a string `filePath`; postponed state uses truthiness,
  matching the adapter's predicate. `none` has neither a file path nor truthy
  postponed state.
- `isr`: `requestedPages`, `fileWithoutPostponed`, and always-present `html`,
  `json`, `other` subcounts that sum to `fileWithoutPostponed`. These are
  file-backed/no-postponed-state entries whose `parentOutputId` identifies the
  generated ISR Pages Router output. The file extension determines the subcount;
  this includes JSON data routes even though their URL starts with `/_next/data`.
  `distinctHtmlPages` counts requested ISR URLs with at least one qualifying HTML
  fallback. The build fails if any requested ISR page is missing this coverage.

These are **output entries**, not unique files, function counts, or generator
inputs. Each generated App Router page has function/RSC variants; its variants
produce HTML, RSC and segment-prefetch prerenders. Outputs per route depend on
Next.js. With the pinned **Next.js 16.5.0-canary.56**, the small command above
emitted **8 ISR HTML + 8 ISR JSON + 0 other** eligible fallbacks, and 24
`fileWithPostponed` entries from the retained PPR workload. The counts are
observed, not calculated as a fixed multiplier; recheck after framework updates.

`fileWithoutPostponed` metadata is eligible for the adapter's file-fallback
helper guarded by a file path and `!output.fallback.postponedState` (the branch
changed by PR #183). The PPR workload retains the postponed-state branches;
`staticFiles` separately exercises static-file handling. This is metadata-based
coverage evidence, **not runtime handler-call instrumentation or timing**.

## Timing output

The benchmark command runs the generator followed by `next build`. Next.js logs
include these phase durations:

- `Compiled successfully in …`: compilation time, before static generation and
  adapter output handling.
- `Generating static pages … in …`: static-generation time, before adapter
  output handling.

`Running onBuildComplete from Vercel` announces the adapter hook. It is a start
marker, not an elapsed-time measurement; there is no matching completion timer.
The production adapter does not print total or per-handler durations, output
counts, semaphore waits, or summed per-output timings. The JSON counts described
above are added by the benchmark wrapper, not the production adapter.

To measure end-to-end wall time, prefix the benchmark command with your shell's
`time`, keeping the same `BENCHMARK_*` settings for each comparison. This measures
the generator and the full Next.js build, including adapter output handling and
the wrapper's counting/reporting. It does not include the earlier dependency
installation or adapter compilation, and does not run deployment packing or
uploading. Do not interpret command wall time as adapter-hook time.

## Reproducible base/head comparisons

Use **one fixed benchmark checkout** containing this workload/wrapper, with the
same Node.js/pnpm versions and installed Next.js/dependencies for all runs.
Build the real adapters once in separate worktrees from exact commits, then
select their built entry points using `BENCHMARK_ADAPTER_PATH`. The override
must be an **absolute local module path**; it defaults to the built workspace
adapter. A missing or invalid module fails clearly. Keep each entry in its own
worktree with its dependencies so its external imports resolve correctly.

For example, compare the pre-PR #183 base with its head (replace these exact refs
for another comparison). From the fixed benchmark checkout's repository root:

```bash
BASE_SHA=2c13d17c65ae38e7e95d7451a1ea061021cfd570
HEAD_SHA=6e43950b5d601ec0c79c18dfcdb70020a1a09766
git fetch origin "$BASE_SHA"
git fetch origin "$HEAD_SHA"
git worktree add --detach ../benchmark-base "$BASE_SHA"
git worktree add --detach ../benchmark-head "$HEAD_SHA"
(cd ../benchmark-base && pnpm install --frozen-lockfile && pnpm --filter @next-community/adapter-vercel build)
(cd ../benchmark-head && pnpm install --frozen-lockfile && pnpm --filter @next-community/adapter-vercel build)
BASE_ADAPTER="$(cd ../benchmark-base && pwd)/packages/adapter/dist/index.js"
HEAD_ADAPTER="$(cd ../benchmark-head && pwd)/packages/adapter/dist/index.js"
sha256sum "$BASE_ADAPTER" "$HEAD_ADAPTER"

# Fix every workload input. Increase these identically for a full comparison.
export BENCHMARK_PAGES=8 BENCHMARK_ISR_PAGES=8 BENCHMARK_ROUTES=2
export BENCHMARK_EDGE_ROUTES=2 BENCHMARK_VARIANTS=2 BENCHMARK_TRACED_FILES=8
benchmark() {
  BENCHMARK_ADAPTER_PATH="$1" pnpm --filter @next-community/adapter-benchmark benchmark
}

# Discard one warm-up per adapter. Never build the adapters during measurement.
benchmark "$BASE_ADAPTER"
benchmark "$HEAD_ADAPTER"
# Three interleaved pairs, reversing order in the middle; repeat for more samples.
for adapter in "$BASE_ADAPTER" "$HEAD_ADAPTER" "$HEAD_ADAPTER" "$BASE_ADAPTER" "$BASE_ADAPTER" "$HEAD_ADAPTER"; do
  printf '\nAdapter: %s\n' "$adapter"
  time benchmark "$adapter"
done
```

This is a warm-run policy: retain `.next` and OS caches, regenerate routes each
run, use the same working directory, and keep other builds off the machine.
The benchmark disables Turbopack filesystem build caching in `next.config.js`;
this does **not** make all caches cold. Keep the cache policy identical, record
exact commits/bundle hashes and raw timings, compare all output counts between
adapters, and discard runs that fail coverage. Use medians and paired results
with enough repetitions for the effect size; sandbox wall times can be noisy.
The small sequence checks the procedure, not a statistically reliable speedup.
