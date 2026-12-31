# HTTP Router allocation hillclimb

The goal is to reduce allocation work per routable request while preserving route precedence, decoded values, parameter object identity, and error behavior.

## Result

The mixed TypeScript matcher performs **2.525 to 1.250 instrumented allocation operations per request (−50.5%)**. Bun's native allocator counter falls from **1.576 to 0.250 calls per request (−84.1%)**. The sequential HTTP injection workload falls from **7.234 to 6.041 native allocator calls per request (−16.5%)**. Template selection and all expected HTTP results match across versions.

The starting point is `c5267392477c791a31482c1ec1b653a3e7ceec86`, which captures the short-key matcher already in the working tree. The five new performance commits end at `63ce8ce`. The measurements use Bun `1.5.0-canary.1+086e1593d`, Windows 11 Pro build 26300, and an Intel Core i5-13400 with 10 cores and 16 logical processors. Both versions run in production mode. The host has background activity and unrestricted CPU affinity.

| Matcher workload | Native allocator calls/request, before → after | Native allocator bytes/request, before → after | Median lookups/s, before → after |
| --- | ---: | ---: | ---: |
| Exact path | ≈0.0002 → ≈0.0002 | 0.26 → 0.26 | 138.29M → 140.36M |
| Short siblings | 2.036 → 0.095 | 75.29 → 35.38 | 5.21M → 9.41M |
| Long siblings | 2.501 → 0.0003 | 80.26 → 0.23 | 4.67M → 8.02M |
| Wildcard tails | 4.752 → 2.501 | 404.67 → 216.55 | 1.47M → 2.00M |
| Backtracking | 1.001 → 0.0006 | 32.17 → 0.24 | 5.43M → 6.66M |
| Miss | 3.001 → 0.0001 | 96.17 → 0.14 | 4.71M → 8.68M |
| Mixed | 1.576 → 0.250 | 75.87 → 21.78 | 4.91M → 7.24M |

The mixed matcher improves throughput by 47.6%. The seven process rates range from 2.87M to 5.15M lookups/s before and 6.93M to 7.79M after. The allocator-call ranges are 1.57563–1.57573 and 0.25036–0.25043. Exact matching is unchanged in the source and the measured rates overlap.

| Sequential mixed `app.inject()` | Before, median [range] | After, median [range] |
| --- | ---: | ---: |
| Native allocator calls/request | 7.234 [7.234, 8.173] | 6.041 [5.919, 6.998] |
| Native allocator bytes/request | 938.5 [938.5, 1373.3] | 924.1 [887.3, 1405.4] |
| Requests/s | 771k [697k, 820k] | 799k [743k, 854k] |
| P50 | 0.9 µs [0.9, 0.9] | 0.9 µs [0.9, 1.0] |
| P95 | 2.4 µs [2.3, 2.6] | 2.0 µs [1.9, 2.1] |
| P99 | 7.9 µs [7.3, 9.2] | 7.5 µs [6.9, 7.8] |

The throughput, allocator-byte, and P99 ranges overlap on the full HTTP path. The fixture supports a reduction in allocator calls and P95. TCP traffic routed by Bun's native route table bypasses the TypeScript matcher. This report does not estimate the production mix or claim a TCP gain.

## Where the allocations come from

`HttpServer.#dispatch` extracts the pathname and looks up a route. The matcher checks exact paths before walking a Trie. The old Trie extracts a substring at a string-map branch. On a dynamic hit it allocates a parameter object and copies out the captured values. The server exposes the original object through `request.params` or a context override. Native route handlers have a separate registration and dispatch path.

The baseline mixed CPU profile attributes 32.5% of sampled self time to the string lookup line and 18.7% to `decodeURIComponent`. The instrumented mixed workload shows 1.800 slices, 0.050 split arrays, 0.125 split parts, 0.050 decoder exceptions, and 0.500 parameter objects per request. The final instrumented workload shows 0.725 slices, zero split arrays and parts, 0.025 decoder exceptions, and 0.500 parameter objects. The mixed path still scans 2.300 segment boundaries per lookup and repeats 0.100 scans. Tail recovery now performs 0.125 explicit tail scans per lookup.

The source counts distinguish operations which can allocate from allocator calls. Short strings may reuse runtime storage, and JSC can create JavaScript objects in reserved cells without a native allocator call. The near-zero native numbers on some workloads therefore do not mean those routes allocate zero JavaScript objects. Heap snapshots capture the full process at exit. The baseline reports 1,778,014 bytes and the final version 1,812,956 bytes, about 34 KiB more on this fixture. The compiled lookup tables trade retained memory for lower request churn.

## Eleven attempts

Each experiment compares one candidate against the most recent accepted version. Each side ran in five fresh processes in alternating order, with an instrumented pass and the route matcher plus HTTP dispatch gate. The keep threshold was at least 0.02 fewer counted allocation operations per mixed request, no more than 2% added native bytes or 0.02 native calls per request, at least 94% of the control's median throughput, and unchanged observable behavior. All five accepted candidates also reduced native allocator bytes in all five pairs.

| Round | Hypothesis | Counted operations/request | Native calls/request | Outcome |
| --- | --- | ---: | ---: | --- |
| 01 | Pack short suffixes after a shared prefix | 2.525 → 2.325 | 1.576 → 1.376 | Kept in `c619f69` |
| 02 | Compare up to six siblings directly by span | 2.325 → 1.425 | 1.376 → 0.476 | Kept in `e89463e` |
| 03 | Hash spans at high fanout and check the full label | 1.425 → 1.325 | 0.476 → 0.375 | Kept in `004afa4` |
| 04 | Pack up to seven ASCII characters | 1.325 → 1.325 | 0.375 → 0.375 | Reverted. The extended key covered no additional requests. |
| 05 | Cache slash boundaries across backtracking | 1.325 → 1.325 | 0.375 → 0.375 | Reverted. Repeated scans fell, but mixed throughput fell 7.2%. |
| 06 | Precompute the next boundary for competing branches | 1.325 → 1.325 | 0.375 → 0.375 | Reverted. Eager scans reduced mixed throughput 8.6%. |
| 07 | Skip delimiter search on tail-only nodes | 1.325 → 1.325 | 0.375 → 0.375 | Reverted. Fewer scans did not reduce allocation count. |
| 08 | Decode a full escaped tail before recovering its segments | 1.325 → 1.275 | 0.375 → 0.375 | Reverted. Malformed tails added a failed decode. Native bytes rose from 37.39 to 48.59. |
| 09 | Walk wildcard segments without a split array | 1.325 → 1.275 | 0.375 → 0.325 | Kept in `3e36770` |
| 10 | Reject malformed hex before calling the decoder | 1.275 → 1.250 | 0.325 → 0.250 | Kept in `63ce8ce` |
| 11 | Defer fallback parameters until first access | 1.250 → 0.475 | 6.040 → 5.796 | Reverted. This row measures HTTP injection. Its site count excludes the new descriptor, closure, and offset snapshot. Throughput fell 11.1%, and `getOwnPropertyDescriptor` changed from a writable data property to an accessor before the first read. |

The large-table lookup verifies length and full text after hashing. It preserves the string map if two registered labels collide or a label exceeds 64 code units. The tests cover colliding labels and fallback, narrow versus broad routes, boundaries, empty segments, trailing slashes, Unicode, and malformed escapes.

## Reproduce the comparison

Run on the same Bun revision from the repository root. `measure` runs 245,760 lookups per case after 250,000 warm-up lookups. `count` triggers the source instrumentation and is a separate process. `inject` validates status on each timed request and checks expected bodies in preflight. It uses three rounds of 20,480 requests after two warm-up rounds, and reports latency for `app.inject()` only. Compare the median of each process before taking the seven-process median and range. Every run emits a work count, verified checksum, and error count. A mismatch exits with an error.

The fixture uses 643 routes. Its mixed trace is 40% exact static, 10% short parameters, 20% long parameters across two branch shapes, 10% wildcard tails, 10% backtracking hits, and 10% misses. One quarter of the tail cases has malformed escapes. Treat the decoder gains as specific to that mix.

```powershell
$artifactDir = Join-Path $env:TEMP 'sunx-router-allocation-repro'
New-Item -ItemType Directory -Path $artifactDir -Force | Out-Null
$basePath = Join-Path $artifactDir 'baseline.ts'
git show c5267392477c791a31482c1ec1b653a3e7ceec86:packages/http/src/routing/matcher.ts |
  Set-Content -LiteralPath $basePath -Encoding UTF8
if ($LASTEXITCODE -ne 0) { throw 'Baseline unavailable' }
$env:NODE_ENV = 'production'
foreach ($pair in 1..7) {
  $order = if ($pair % 2) { @('base', 'final') } else { @('final', 'base') }
  foreach ($version in $order) {
    $env:ROUTER_MATCHER = if ($version -eq 'base') { $basePath } else { $null }
    foreach ($mode in @('measure', 'inject')) {
      bun packages/http/bench/router-allocation.bench.ts $mode |
        Set-Content -LiteralPath (Join-Path $artifactDir "$version-$mode-$pair.jsonl")
      if ($LASTEXITCODE -ne 0) { throw "$version $mode failed" }
    }
    if ($pair -eq 7) {
      foreach ($mode in @('count', 'inject-count')) {
        bun packages/http/bench/router-allocation.bench.ts $mode |
          Set-Content -LiteralPath (Join-Path $artifactDir "$version-$mode.jsonl")
        if ($LASTEXITCODE -ne 0) { throw "$version $mode failed" }
      }
      bun --cpu-prof-md --cpu-prof-interval=250 "--cpu-prof-dir=$artifactDir" "--cpu-prof-name=$version-cpu" packages/http/bench/router-allocation.bench.ts profile
      bun --heap-prof-md "--heap-prof-dir=$artifactDir" "--heap-prof-name=$version-heap" packages/http/bench/router-allocation.bench.ts profile
    }
  }
}
$env:ROUTER_MATCHER = $null
$env:NODE_ENV = $null
```

For the original experiment files, look in `%TEMP%\sunx-router-hillclimb-f629223`. `decision.tsv` records the acceptance checks, `hillclimb-state.json` links each source version to its measured results, and `comparison-summary.json` contains all final ranges.

The final HTTP type check, formatter, lint, and `git diff --check` pass. The workspace suite reports 1,707 passed, zero failed, and one Windows file-symlink test skipped. All 37 regression gate tests pass. The independent Claude review returned HTTP 403. The local regression and benchmark runs provide the verification above.

The next useful measurement is a traffic-shaped profile that separates native Bun hits and TypeScript fallback hits so the allocation benefit can be weighted by actual usage.
