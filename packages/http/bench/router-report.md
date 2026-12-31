# HTTP router performance

The goal is to improve the TypeScript router's throughput and memory use while preserving route precedence, parameter values, and HTTP error behavior. The router now packs static sibling keys of up to four ASCII characters into numbers during compilation. Matching these branches skips the segment substring used for string-key lookup. A node with any other key keeps its string map. The exact-path table, trie search order, and parameter decoding are unchanged.

## Results

Baseline `f629223b12c7023ad9f06abe18aadbe59fb62972`. Bun `1.5.0-canary.1+086e1593d`, Windows 11 Pro build 26300, Intel Core i5-13400 (10 cores, 16 logical processors), and `NODE_ENV=production`. Each pair ran sequentially on the same machine with alternating order. Background activity was present and CPU affinity was unrestricted.

The benchmark registers 1,152 routes. It exercises exact static hits, one and two captured parameters, common short static branches, long-name branches, middle and tail wildcards, percent escapes, and misses. The mixed workload contains 40% exact hits, 30% parameter hits, 20% wildcard hits, and 10% misses. The numbers below are medians of seven fresh processes per version. The ranges show the lowest and highest process medians.

| Workload | Baseline ops/s, median [range] | Short keys ops/s, median [range] | Change |
|---|---:|---:|---:|
| Exact static | 59.91M [45.34M, 65.23M] | 64.42M [62.76M, 65.47M] | Within run variation |
| Parameters, short siblings | 3.88M [3.02M, 4.08M] | 4.70M [3.53M, 4.90M] | +21.4% |
| Middle and tail wildcards | 5.05M [4.78M, 5.24M] | 6.30M [5.33M, 6.48M] | +24.8% |
| Miss | 4.67M [4.53M, 4.76M] | 5.71M [4.69M, 5.89M] | +22.4% |
| Parameters, long siblings | 4.41M [3.73M, 4.49M] | 4.28M [3.93M, 4.45M] | −2.9%, ranges overlap |
| Mixed matcher | 6.28M [3.91M, 6.59M] | 7.05M [6.50M, 7.59M] | +12.2% |
| Mixed HTTP `app.inject()` | 805k [691k, 853k] | 818k [582k, 876k] | Within run variation |

The matcher runs 500,000 lookups per round after 500,000 warm-up lookups. Each process runs three rounds. Lookups consume and checksum route IDs. A preflight verifies all route IDs and expected captures. Latency sampling runs separately with 16,384 individual lookups per round. The clock has 100 ns resolution on this machine and quantizes sub-microsecond results. HTTP injection runs seven rounds of 20,000 sequential requests after a warm-up round. It checks status for every timed request and checks bodies in preflight. The HTTP timing includes per-request clock reads. TCP and Bun's native route table need a separate benchmark.

| Workload | Baseline P50 / P95 / P99, ns | Short keys P50 / P95 / P99, ns |
|---|---:|---:|
| Exact static | 100 / 100 / 100 | 100 / 100 / 100 |
| Parameters, short siblings | 200 / 400 / 800 | 200 / 300 / 600 |
| Middle and tail wildcards | 200 / 300 / 500 | 200 / 300 / 500 |
| Miss | 200 / 300 / 700 | 200 / 300 / 400 |
| Parameters, long siblings | 200 / 300 / 600 | 200 / 300 / 700 |
| Mixed matcher | 200 / 300 / 500 | 200 / 400 / 600 |
| Mixed HTTP injection | 1,000 / 1,900 / 6,500 | 900 / 1,900 / 6,800 |

The mixed matcher P99 ranged from 400 to 1,000 ns on both versions. The HTTP injection P99 ranges were 6,200–7,900 ns and 6,000–9,700 ns. These runs establish the mixed matcher throughput gain. The mixed tail latency and full HTTP throughput remain inconclusive.

## Profiles and allocations

The baseline CPU profile took 3,449 samples on the mixed workload. The string slice and `Map.get` line accounted for 46.5% of sampled self time. The candidate profile took 3,338 samples and attributed 34.9% to the remaining string lookup path. Segment scanning accounted for 14.8% in the candidate profile. The wildcard regular expression was low in the profile. Profiles ran separately from the timed benchmark.

Allocator traffic uses Bun's cumulative mimalloc counter over 100,000 lookups, divided by the request count. This measures native allocator traffic as seen by the runtime. JSC can allocate objects in already reserved cells, so the counter does not enumerate every JavaScript allocation. The retention probe holds each returned parameter object over GC and subtracts the preallocated array's starting footprint.

| Workload | Allocator bytes/request, baseline → short keys | Retained JS bytes/request, baseline → short keys |
|---|---:|---:|
| Exact static | 4.3 → 4.3 | 0.7 → 0.7 |
| Parameters, short siblings | 201.0 → 171.4 | 64.5 → 64.5 |
| Middle and tail wildcards | 184.1 → 138.1 | 80.1 → 80.1 |
| Miss | 160.2 → 128.8 | 0.5 → 0.5 |
| Parameters, long siblings | 197.4 → 196.8 | 64.5 → 64.5 |
| Mixed matcher | 121.2 → 103.9 | 35.6 → 35.6 |

Mixed allocator traffic fell 14.3%. Returned parameter objects still have their original lifetime and shape. Exit heap snapshots measured 994,490 and 1,006,796 bytes for the whole benchmark process, an increase of about 12 KiB. These snapshots include both the compiled trie and benchmark infrastructure. The change adds one field to each trie node and retains one map per branching node.

## Experiments

1. Write parameter offsets only when visiting a capture edge. Five alternating pairs measured 7.13M versus 7.06M mixed lookups/s in the initial fixture. The more complex write timing was discarded.
2. Use packed numeric keys for short ASCII branches. The initial fixture measured 7.14M versus 8.47M mixed lookups/s. The expanded fixture added long-sibling parameters and retained a 12.2% gain.
3. Return the matching leaf directly on the last segment. Five alternating pairs against packed keys alone measured 7.17M versus 6.82M mixed lookups/s in the expanded fixture. The extra branch was discarded.

## Reproduce

From the repository root, run the following PowerShell script. The benchmark can load the baseline matcher in isolation for matcher tests, or substitute it at module load time for HTTP injection. The script leaves both versions' source intact.

```powershell
$artifactDir = Join-Path $env:TEMP 'sunx-router-f629223'
New-Item -ItemType Directory -Path $artifactDir -Force | Out-Null
$baseline = 'f629223b12c7023ad9f06abe18aadbe59fb62972'
foreach ($file in @('matcher.ts', 'path.ts')) {
  git show "${baseline}:packages/http/src/routing/$file" |
    Set-Content -LiteralPath (Join-Path $artifactDir $file) -Encoding UTF8
  if ($LASTEXITCODE -ne 0) { throw "Missing baseline file $file" }
}
$env:NODE_ENV = 'production'
foreach ($pair in 1..7) {
  $order = if ($pair % 2) { @('baseline', 'short-keys') } else { @('short-keys', 'baseline') }
  foreach ($variant in $order) {
    $env:ROUTER_MATCHER = if ($variant -eq 'baseline') { Join-Path $artifactDir 'matcher.ts' } else { $null }
    foreach ($mode in @('matcher', 'inject')) {
      $env:ROUTER_ROUNDS = if ($mode -eq 'matcher') { '3' } else { '7' }
      bun packages/http/bench/router.bench.ts $mode |
        Set-Content -LiteralPath (Join-Path $artifactDir "final-$mode-$variant-$pair.jsonl")
      if ($LASTEXITCODE -ne 0) { throw "$variant $mode failed" }
    }
    if ($pair -eq 7) {
      bun --cpu-prof-md --cpu-prof-interval=250 "--cpu-prof-dir=$artifactDir" "--cpu-prof-name=$variant-cpu" packages/http/bench/router.bench.ts profile
      bun --heap-prof-md --heap-prof-interval=4096 "--heap-prof-dir=$artifactDir" "--heap-prof-name=$variant-heap" packages/http/bench/router.bench.ts profile
    }
  }
}
$env:ROUTER_MATCHER = $null
$env:ROUTER_ROUNDS = $null
$env:NODE_ENV = $null
```

Take the median within each process for each case and metric, then the median and range of the seven process values. The raw JSONL records include the status or route checksum for every timed round. For correctness, run `bun run test:gate`, `bun run test`, and `bun check -p packages/http`.

The measured patch passed all 37 gate tests and 1,702 workspace tests, with one existing Windows file-symlink test skipped. The HTTP type check covered 232 files. The new matcher regression covers static precedence, fallback to parameters, long keys, percent escapes, Unicode, empty segments, and both matcher entry points.
