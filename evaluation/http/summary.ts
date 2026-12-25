import assert from "node:assert/strict";
import { join } from "node:path";

type Sample = {
  side: string;
  mode: string;
  index: number;
  path: string;
  n: number;
  rps: number;
  latency: number[];
  cpuUs: number;
  cpuPct: number;
  mem: number[];
  ready: number[];
  us: number;
  netObjects: number;
  window: number;
  status: number;
  seconds: number;
};
const [meta, ...lines] = (await Bun.file(new URL("./results.jsonl", import.meta.url)).text())
  .trim()
  .split(/\r?\n/);
console.log(meta);
const rows: Sample[] = lines.map((line) => JSON.parse(line));
const directory: Sample[] = await Bun.file(
  new URL("./directory-results.json", import.meta.url),
).json();
const measured = rows.filter((r) => r.rps);
const normal = measured.filter((r) => r.mode !== "soak");
const soak = measured.filter((r) => r.mode === "soak");
const micro = rows.filter((r) => r.mode === "micro" && r.path);
assert.equal(normal.length, 210);
assert.equal(micro.length, 50);
assert.equal(soak.length, 12);
assert.equal(directory.length, 5);
const sum = (xs: Sample[]) => xs.reduce((a, b) => a + b.n, 0);
function median(xs: number[]) {
  assert(xs.length && xs.every(Number.isFinite));
  const a = [...xs].sort((x, y) => x - y);
  return (a[Math.floor((a.length - 1) / 2)]! + a[Math.floor(a.length / 2)]!) / 2;
}
const range = (a: number[]) => `${Math.min(...a)}–${Math.max(...a)}`;
const m = (a: Sample[], get: (r: Sample) => number, digits = 3) =>
  +median(a.map(get)).toFixed(digits);
const lat = (a: Sample[]) => [0, 1, 2, 3].map((i) => m(a, (r) => r.latency[i]!)).join("/");
function line(...cells: (string | number)[]) {
  console.log(`| ${cells.join(" | ")} |`);
}
console.log(
  "N: normal, expected 409, soak, micro, authenticated",
  sum(normal),
  sum(normal.filter((r) => r.status === 409)),
  sum(soak),
  sum(micro),
  sum(directory),
);
console.log("normal seconds", range(normal.map((r) => r.seconds)));
for (const mode of ["common", "extra"]) {
  const group = normal.filter((r) => r.mode === mode);
  for (const path of new Set(group.map((r) => r.path))) {
    for (const side of new Set(group.map((r) => r.side))) {
      const a = group.filter((r) => r.path === path && r.side === side);
      assert.deepEqual(
        a.map((r) => r.index),
        [0, 1, 2, 3, 4],
      );
      line(
        path,
        side,
        m(a, (r) => r.rps),
        range(a.map((r) => r.rps)),
        lat(a),
        m(a, (r) => r.cpuPct, 1),
        m(a, (r) => r.cpuUs, 2),
        m(a, (r) => r.mem[0]!, 2) + "/" + m(a, (r) => r.mem[1]!, 2),
      );
    }
  }
}
const common = normal.filter((r) => r.mode === "common");
for (const path of new Set(common.map((r) => r.path))) {
  const paired = common
    .filter((r) => r.path === path && r.side === "sunx")
    .map(
      (r) =>
        +(
          (100 * r.rps) /
          common.find((b) => b.index === r.index && b.path === path && b.side === "bun")!.rps
        ).toFixed(2),
    );
  console.log(path, paired.join("/"), median(paired));
}
for (const path of new Set(micro.map((r) => r.path))) {
  const a = micro.filter((r) => r.path === path);
  assert.equal(a.length, 5);
  line(
    path,
    m(a, (r) => r.us),
    range(a.map((r) => r.us)),
    range(a.map((r) => r.netObjects)),
  );
}
console.log(
  "soak",
  m(soak, (r) => r.rps),
  range(soak.map((r) => r.rps)),
  lat(soak),
  range(soak.map((r) => r.latency[3]!)),
  m(soak, (r) => r.cpuPct),
  m(soak, (r) => r.cpuUs),
  rows.find((r) => r.mode === "soak" && r.ready)?.ready,
  range(soak.map((r) => r.mem[0]!)),
  range(soak.map((r) => r.mem[1]!)),
);
for (const r of soak) line(r.window + 1, r.rps, lat([r]), r.mem.join("/"));
console.log(
  "authenticated",
  m(directory, (r) => r.rps),
  range(directory.map((r) => r.rps)),
  lat(directory),
);
for (const r of directory) line(r.rps, lat([r]));

// Keep the two runs separate when pairing: both restart their round index at zero.
type PairRow = Pick<Sample, "side" | "index"> &
  (
    | { path?: undefined; compileMs: number[]; micros: Record<string, number>; revision: string }
    | (Pick<Sample, "path" | "status" | "n" | "rps" | "cpuUs"> & {
        bytes: number;
        errors: number;
        p99Ms: number;
      })
  );
const pairs = new Map<string, [number, number][]>();
function pair(key: string, a: number, b: number) {
  assert(a > 0 && b > 0);
  if (!pairs.has(key)) pairs.set(key, []);
  pairs.get(key)!.push([a, b]);
}
for (const file of ["design-ab.jsonl", "design-repeat.jsonl", "design-control.jsonl"]) {
  const control = file === "design-control.jsonl";
  const rounds = control ? 12 : 6;
  const width = control ? 2 : 11;
  const batch: PairRow[] = (await Bun.file(join(Bun.argv[2] ?? import.meta.dir, file)).text())
    .trim()
    .split(/\r?\n/)
    .map((s) => JSON.parse(s));
  assert.equal(batch.length, rounds * 2 * width);
  for (let i = 0; i < rounds; i++) {
    const round = batch.filter((s) => s.index === i);
    assert.equal(round.length, 2 * width);
    assert.deepEqual([...new Set(round.map((s) => s.side))], i % 2 ? ["B", "A"] : ["A", "B"]);
    const left = round.filter((s) => s.side === "A");
    const right = round.filter((s) => s.side === "B");
    for (const side of [left, right]) assert.equal(new Set(side.map((s) => s.path)).size, width);
    for (const a of left) {
      const b = right.find((s) => s.path === a.path);
      assert(b);
      if (a.path === undefined && b.path === undefined) {
        assert.equal(a.revision, b.revision);
        assert.equal(a.compileMs.length, 5);
        assert.equal(b.compileMs.length, 5);
        pair("bootstrap ms", median(a.compileMs), median(b.compileMs));
        for (const key of ["matcher", "query", "multi"]) pair(key, a.micros[key]!, b.micros[key]!);
      } else {
        assert(a.path && b.path);
        for (const s of [a, b]) {
          assert.equal(s.n, 18000);
          assert.equal(s.errors, 0);
          assert.equal(s.status, s.path === "/invalid" ? 400 : 200);
        }
        assert.equal(a.bytes, b.bytes);
        for (const key of ["rps", "cpuUs", "p99Ms"] as const)
          pair(`${control ? "control " : ""}${a.path} ${key}`, a[key], b[key]);
      }
    }
  }
}
assert.equal(pairs.size, 40);
line("metric", "A", "B", "B/A %", "min–max %", "pairs 1–6 %", "pairs 7–12 %", "B < A");
for (const [key, data] of pairs) {
  assert.equal(data.length, 12);
  const ratios = data.map(([a, b]) => (100 * b) / a);
  line(
    key,
    median(data.map(([a]) => a)).toFixed(4),
    median(data.map(([, b]) => b)).toFixed(4),
    median(ratios).toFixed(2),
    range(ratios.map((v) => +v.toFixed(2))),
    median(ratios.slice(0, 6)).toFixed(2),
    median(ratios.slice(6)).toFixed(2),
    ratios.filter((v) => v < 100).length,
  );
}
