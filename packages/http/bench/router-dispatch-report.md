# HTTP router dispatch hillclimb

The goal was to remove per-request dispatch work while preserving routing, handler timing, response behavior, and settlement events. Baseline `f9283c6` includes the earlier matcher allocation changes. This experiment keeps two changes in the settlement observer.

- `9b7a1e5` reuses the pathname already extracted by fallback dispatch. The observer still reads `request.url` and extracts the path if it differs from the value used for routing.
- `068c1ed` creates the observer's error callback once per HTTP server. Synchronous throws and rejected promises still go through the same logger, and logger errors remain isolated.

## Before and after

Seven alternating process pairs compare the committed code to `f9283c6`. Values are medians of the process medians. Each range shows the lowest and highest process median.

| Workload | Baseline req/s [range] | Final req/s [range] | Change | Paired wins |
| --- | ---: | ---: | ---: | ---: |
| Injection, observer enabled | 599k [576k, 621k] | 621k [561k, 625k] | +3.64% | 6/7 |
| Injection, observer disabled | 948k [945k, 968k] | 924k [655k, 963k] | −2.51% | 2/7 |
| Loopback TCP, observer enabled | 32.04k [31.89k, 32.74k] | 31.96k [26.94k, 32.19k] | −0.23% | 2/7 |
| Loopback TCP, observer disabled | 33.51k [27.42k, 34.16k] | 33.36k [26.85k, 34.02k] | −0.45% | 5/7 |

The observer-enabled injection fixture shows a small paired throughput gain with overlapping ranges. Injection without the observer and both TCP modes are inconclusive. Each run returned the expected responses and the expected number of settlement events.

| Workload | P50 / P95 / P99, before | P50 / P95 / P99, after | Native allocator calls/request, before → after | Native bytes/request, before → after |
| --- | ---: | ---: | ---: | ---: |
| Injection, observer enabled | 1.2 / 2.5 / 8.4 µs | 1.2 / 2.5 / 8.2 µs | 9.626 → 9.629 | 1,373 → 1,374 |
| Injection, observer disabled | 0.8 / 1.8 / 7.0 µs | 0.8 / 1.8 / 7.2 µs | 7.646 → 7.646 | 1,153 → 1,153 |
| Loopback TCP, observer enabled | 439 / 798 / 1,014 µs | 447 / 804 / 1,028 µs | 30.76 → 31.11 | 38,961 → 39,171 |
| Loopback TCP, observer disabled | 421 / 774 / 1,007 µs | 423 / 775 / 966 µs | 28.86 → 28.87 | 38,819 → 38,849 |

The shared callback removes a JavaScript closure creation per observed request at the source level. The native allocator counter cannot resolve that closure and shows no aggregate allocation savings. Observer-enabled TCP registered about 1.1% more allocator calls per request in this client-plus-server process.

## Where requests spend time

Route registration discovers handlers, compiles route-specific middleware, validators, context templates, and settlement logic, and partitions routes between Bun's table and JavaScript fallback. The native table calls a specialized handler. The fallback path extracts the pathname, checks the static cache and Trie, applies method and HEAD fallback, then injects route parameters before selecting the no-context, context, middleware, or stream path. The chosen handler returns a result that may need serialization, timeout handling, error mapping, or cleanup. `onSettled` runs after the final result is known or when the request aborts.

The frozen fixture contains 1,920 requests across static hits, query strings, short and long parameters, Unicode, a middle wildcard, HEAD, misses, JSON responses, async handlers, and middleware. A separate traced TCP listener confirmed 1,536 native hits, 128 fallback hits, and 256 unmatched requests. The harness closes that listener and opens an uninstrumented listener for timing. This is a controlled workload mix.

In the baseline in-process CPU profile, 1,522 samples attributed 21.3% of self time to Request construction, 12.5% to Response construction, 4.3% to header writes, 5.6% to one matcher location, and 3.9% to a Trie search location. Benchmark clock reads took 7.5%. Prebuilding response headers worsened throughput for both text and JSON in this Bun runtime. Improving a single hot operation requires checking the work moved into the constructor.

## Sixteen controlled attempts

Each round used five alternating process pairs and the route matcher, HTTP dispatch, native-route parity, and response regression tests. A candidate had to win at least four pairs and improve the median by at least 3.5% on a request workload or 6% on the matcher microbenchmark. Focused wins also ran a mixed injection guard with a 5% regression limit. Correctness took precedence over throughput. A new candidate started from the most recent accepted variant. Rejected variants lived only in the temporary experiment directory.

| Round | Hypothesis | Median throughput change | Pair wins | Outcome |
| --- | --- | ---: | ---: | --- |
| 01 | Prebuild constructor headers for plain text | −17.90% | 0/5 | Reverted |
| 02 | Prebuild constructor headers for JSON | −18.55% | 0/5 | Reverted |
| 03 | Retain the one-entry static cache across unrelated requests | +2.25% | 5/5 | Reverted below threshold |
| 04 | Skip matcher field access on static cache hits | −1.12% | 1/5 | Reverted |
| 05 | Reuse the observed fallback pathname | +4.07% | 4/5 | Kept |
| 06 | Share the observer's failure callback | +5.87% | 5/5 | Kept |
| 07 | Loop over deterministic Trie transitions | −0.14% | 3/5 | Reverted |
| 08 | Unroll short ASCII branch keys | −1.56% | 1/5 | Reverted |
| 09 | Search for a query or fragment delimiter once | −0.23% | 3/5 | Reverted |
| 10 | Bypass uppercase conversion on common misses | +1.09% | 3/5 | Reverted |
| 11 | Narrow the HEAD fast-path check | +1.23% | 4/5 | Reverted below threshold |
| 12 | Skip thenable and stream detection for strings | −0.49% | 1/5 | Reverted |
| 13 | Remove the fulfilled compile await for HEAD | +7.11% | 5/5 | Reverted. Handler execution became observable before `inject()` returned. |
| 14 | Remove the dispatch thunk from observer calls | +1.66% | 5/5 | Reverted below threshold |
| 15 | Cache the query-free URL prefix for hot static routes | +14.42% | 3/5 | Reverted. The result did not repeat across pairs. |
| 16 | Reuse the fulfilled compile promise and preserve the wait | +0.89% | 3/5 | Reverted |

## Reproduce the final comparison

Use the repository root and Bun `1.5.0-canary.1+086e1593d`. The original machine ran Windows 11 Pro build 26300 on an Intel Core i5-13400 with 16 logical processors and shared background load. The benchmark validates every probe before timing. Each process warms up once and records three rounds. The in-process workload is sequential with 61,440 requests per round. Loopback TCP uses 16 concurrent lanes and 11,520 requests per round. TCP reads and verifies the response body inside the measured interval. Injection verifies status inside the interval and body before timing. Native allocation statistics are process-wide and cover Bun's allocator traffic, including the client for TCP.

```powershell
$dir = Join-Path $env:TEMP 'sunx-router-dispatch-repro'
$baseline = Join-Path $dir 'baseline'
New-Item -ItemType Directory -Force -Path (Join-Path $baseline 'server') | Out-Null
git show f9283c6:packages/http/src/server/http-server.ts |
  Set-Content -LiteralPath (Join-Path $baseline 'server/http-server.ts') -Encoding UTF8
if ($LASTEXITCODE -ne 0) { throw 'Baseline unavailable' }
$env:NODE_ENV = 'production'
foreach ($pair in 1..7) {
  $order = if ($pair % 2) { @('base', 'final') } else { @('final', 'base') }
  foreach ($version in $order) {
    $env:ROUTER_DISPATCH_ROOT = if ($version -eq 'base') { $baseline } else { $null }
    foreach ($mode in @('inject', 'observe', 'tcp', 'tcp-observe')) {
      bun packages/http/bench/router-dispatch.bench.ts $mode |
        Set-Content -LiteralPath (Join-Path $dir "$version-$mode-$pair.jsonl")
      if ($LASTEXITCODE -ne 0) { throw "$version $mode failed" }
    }
  }
}
$env:ROUTER_DISPATCH_ROOT = $null
$env:NODE_ENV = $null
```

For each metric, take the median across rounds within each process, then the median and range across processes. Use `ROUTER_DISPATCH_KIND` to select a probe family, or `profile` mode with `--cpu-prof-md --cpu-prof-interval=250` to inspect the longer injection run. Original per-round source variants and JSONL evidence are in `%TEMP%\sunx-router-dispatch-f9283c6`. The `decision.tsv` file records each verdict. The archived `experiments.mjs` loads the baseline sources from Git to reproduce the prototypes when run from the repository root. Running it creates new experiment outputs in that temporary directory.

## Verification

The full test run on the current workspace returned 1,713 passes, zero failures, and one Windows file-symlink skip. The dispatch gate returned 37 passes. HTTP type checking passed. The added regression uses a custom Request whose URL getter returns a different value when the observer reads it. It confirms that routing picks the first pathname and the settlement event still reports the second. Existing tests cover status reporting, throws, rejected observer promises, disconnects, timeouts, and SSE. The requested Claude implementation delegate returned HTTP 403. The experiments and regression tests ran locally.
