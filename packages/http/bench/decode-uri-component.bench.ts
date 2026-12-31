import { fastDecodeURIComponent } from "../src/routing/decode-uri-component.ts";
import { variants } from "./decode-uri-component-variants.ts";

type Decoder = (input: string) => string;
type Corpus = { name: string; inputs: readonly string[] };

const inputsPerCorpus = 256;
const words = ["morning dew", "a+b#c?d=e", "hello/welcome", "item name", "west & east"];
const chinese = ["北京市朝阳区", "快速解码测试", "你好世界", "商品详情", "上海市浦东新区"];
const emoji = ["🧪🚀", "🌎☀️", "👩‍💻", "🦊🎉🙂", "😀🏳️‍🌈"];

function corpus(name: string, build: (index: number) => string): Corpus {
  return {
    name,
    inputs: Array.from({ length: inputsPerCorpus }, (_, index) =>
      Buffer.from(build(index)).toString(),
    ),
  };
}

function escapeAscii(input: string): string {
  let escaped = "";
  for (let i = 0; i < input.length; i++) {
    escaped += `%${input.charCodeAt(i).toString(16).padStart(2, "0")}`;
  }
  return escaped;
}

const plain = corpus("plain", (i) => `https://example.test/v2/items/${i}?active=yes&mode=x+y`);
const sparse = corpus(
  "sparse",
  (i) => `/search/${i}?q=${encodeURIComponent(words[i % words.length]!)}`,
);
const dense = corpus("dense", (i) =>
  escapeAscii(`report/${i}/part+name?x=${words[i % words.length]}`),
);
const cjk = corpus(
  "chinese",
  (i) => `/城市/${i}/${encodeURIComponent(chinese[i % chinese.length]!)}`,
);
const pictographs = corpus(
  "emoji",
  (i) => `/tag/${i}/${encodeURIComponent(emoji[i % emoji.length]!)}`,
);
const short = corpus("short", (i) => [`/${i}`, `%2F${i}`, `x%20${i}`, `${i}+`][i % 4]!);
const long = corpus("long", (i) => {
  const path = `/documents/${i}/${"publication-index/".repeat(112)}`;
  return [
    path,
    `${path}%20${i}`,
    `${path}${escapeAscii(`version/${i}/`.repeat(64))}`,
    `${path}${encodeURIComponent(chinese[i % chinese.length]!.repeat(40))}`,
  ][i % 4]!;
});

function mixedCorpus(includeLong: boolean): Corpus {
  const parts = [
    [plain, includeLong ? 144 : 150],
    [sparse, 64],
    [cjk, 20],
    [pictographs, 12],
    [dense, 10],
    [long, includeLong ? 6 : 0],
  ] as const;
  const inputs = parts.flatMap(([group, count]) =>
    Array.from({ length: count }, (_, i) => group.inputs[(i * 17) % inputsPerCorpus]!),
  );
  let state = 0x27e44a59;
  for (let i = inputs.length - 1; i > 0; i--) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const other = state % (i + 1);
    [inputs[i], inputs[other]] = [inputs[other]!, inputs[i]!];
  }
  return { name: includeLong ? "mixed" : "mixed-compact", inputs };
}

const corpora = [
  mixedCorpus(true),
  plain,
  sparse,
  dense,
  cjk,
  pictographs,
  short,
  long,
  mixedCorpus(false),
];
const available = { ...variants, native: decodeURIComponent, fast: fastDecodeURIComponent };

function decoder(name: string): Decoder {
  const decode = (available as Record<string, Decoder>)[name];
  if (!Object.hasOwn(available, name) || !decode) throw new Error(`Unknown decoder ${name}`);
  return decode;
}

const rounds = Number(process.env.DECODE_URI_ROUNDS ?? 5);
const sampleMs = Number(process.env.DECODE_URI_SAMPLE_MS ?? 75);
if (!Number.isInteger(rounds) || rounds < 1 || !Number.isFinite(sampleMs) || sampleMs <= 0) {
  throw new Error("Invalid benchmark rounds or sample duration");
}

function consume(output: string): number {
  return output.length + (output.charCodeAt(output.length >>> 1) | 0);
}

function measure(decode: Decoder, inputs: readonly string[], expected: number, durationNs: number) {
  let passes = 0;
  let checksum = 0;
  const start = Bun.nanoseconds();
  let elapsed: number;
  do {
    for (let pass = 0; pass < 8; pass++) {
      for (let i = 0; i < inputs.length; i++) checksum += consume(decode(inputs[i]!));
    }
    passes += 8;
    elapsed = Bun.nanoseconds() - start;
  } while (elapsed < durationNs);
  if (checksum !== expected * passes) throw new Error(`Unexpected timed checksum ${checksum}`);
  const operations = passes * inputs.length;
  return { ns: elapsed / operations, operations };
}

function sample(corpusName: string, name: string) {
  const corpus = corpora.find((candidate) => candidate.name === corpusName);
  if (!corpus) throw new Error(`Unknown corpus ${corpusName}`);
  const { inputs } = corpus;
  const decode = decoder(name);
  const expected = inputs.map((input) => decodeURIComponent(input));
  const checksum = expected.reduce((total, output) => total + consume(output), 0);
  let errors = 0;
  for (let i = 0; i < inputs.length; i++) {
    try {
      if (decode(inputs[i]!) !== expected[i]) errors++;
    } catch {
      errors++;
    }
  }
  if (errors) throw new Error(`${corpusName}: ${errors} corpus mismatches`);
  measure(decode, inputs, checksum, 100_000_000);
  return { ...measure(decode, inputs, checksum, sampleMs * 1_000_000), errors };
}

if (process.argv[2] === "--sample") {
  console.log(JSON.stringify(sample(process.argv[3]!, process.argv[4]!)));
  process.exit(0);
}

const selected = (process.env.DECODE_URI_VARIANTS ?? "native,fast").split(",");
for (const name of selected) decoder(name);
const selectedCases = process.env.DECODE_URI_CASE?.split(",");
const workloads = selectedCases
  ? selectedCases.map((name) => {
      const corpus = corpora.find((candidate) => candidate.name === name);
      if (!corpus) throw new Error(`Unknown corpus ${name}`);
      return corpus;
    })
  : corpora;

const results = workloads.flatMap(({ name: corpusName, inputs }, corpusIndex) => {
  const measurements = selected.map((name) => ({
    name,
    samples: [] as number[],
    operations: 0,
    errors: 0,
  }));
  for (let round = 0; round < rounds; round++) {
    for (let position = 0; position < measurements.length; position++) {
      const index = (round + corpusIndex + position) % measurements.length;
      const measurement = measurements[index]!;
      const child = Bun.spawnSync([
        process.execPath,
        import.meta.path,
        "--sample",
        corpusName,
        measurement.name,
      ]);
      if (!child.success) throw new Error(child.stderr.toString());
      const result = JSON.parse(child.stdout.toString()) as ReturnType<typeof sample>;
      measurement.samples.push(result.ns);
      measurement.operations += result.operations;
      measurement.errors += result.errors;
    }
  }

  return measurements.map(({ name, samples, operations, errors }) => {
    const sorted = [...samples].sort((a, b) => a - b);
    const ns = (sorted[Math.floor((rounds - 1) / 2)]! + sorted[Math.floor(rounds / 2)]!) / 2;
    return {
      corpus: corpusName,
      variant: name,
      ns,
      opsPerSecond: 1e9 / ns,
      min: sorted[0]!,
      max: sorted.at(-1)!,
      operations,
      errors,
      samples,
      minCodeUnits: Math.min(...inputs.map((input) => input.length)),
      maxCodeUnits: Math.max(...inputs.map((input) => input.length)),
    };
  });
});

if (process.argv.includes("--json")) {
  console.log(
    JSON.stringify({ bun: Bun.version, revision: Bun.revision, rounds, sampleMs, results }),
  );
} else {
  console.log(
    `Bun ${Bun.version} (${Bun.revision}), ${rounds} rounds, at least ${sampleMs} ms per sample`,
  );
  console.table(
    results.map(({ samples: _samples, ...result }) => ({
      ...result,
      ns: +result.ns.toFixed(2),
      opsPerSecond: Math.round(result.opsPerSecond),
      min: +result.min.toFixed(2),
      max: +result.max.toFixed(2),
    })),
  );
}
