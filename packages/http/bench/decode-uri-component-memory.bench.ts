import { fullGC, heapStats } from "bun:jsc";
import { fastDecodeURIComponent } from "../src/routing/decode-uri-component.ts";

const [implementation, corpus] = process.argv.slice(2);
if (
  (implementation !== "native" && implementation !== "fast") ||
  (corpus !== "plain" && corpus !== "late")
) {
  throw new Error("Expected native|fast and plain|late");
}

const decode = implementation === "native" ? decodeURIComponent : fastDecodeURIComponent;
const count = 20_000;
const path = "https://example.test/documents/archive/publications/engineering/2026/releases/item/";
const inputs = Array.from({ length: count }, (_, index) =>
  Buffer.from(`${path}${index}${corpus === "late" ? "%2B" : "+"}`).toString(),
);
const outputs = Array<string>(count).fill("");

function snapshot() {
  fullGC();
  const { heapSize, extraMemorySize, objectTypeCounts } = heapStats();
  return { heapSize, extraMemorySize, strings: objectTypeCounts.string ?? 0 };
}

function decodeIntoOutputs(): number {
  let checksum = 0;
  for (let i = 0; i < count; i++) {
    const output = decode(inputs[i]!);
    outputs[i] = output;
    checksum += output.charCodeAt(output.length >>> 1);
  }
  return checksum;
}

for (let i = 0; i < 256; i++) decode(inputs[i]!);
fullGC();
const before = snapshot();
const checksum = decodeIntoOutputs();
const after = snapshot();

if (outputs.some((output, index) => output !== decodeURIComponent(inputs[index]!))) {
  throw new Error("Unexpected retained output");
}

console.log(
  JSON.stringify({
    implementation,
    corpus,
    count,
    checksum,
    retainedStrings: after.strings - before.strings,
    retainedHeapBytes: after.heapSize - before.heapSize,
    retainedExtraBytes: after.extraMemorySize - before.extraMemorySize,
  }),
);
