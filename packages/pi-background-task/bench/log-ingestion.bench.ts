import { assert, test } from "vitest";
import { LogBuffer } from "../src/task/log-buffer.ts";

const budget = 256 * 1024;
const inputBytes = 1024 * 1024;
const line = "build ✓ " + "x".repeat(53) + "\n";
assert.equal(new TextEncoder().encode(line).byteLength, 64);

for (const writeBytes of [64, 16 * 1024]) {
  const chunk = line.repeat(writeBytes / 64);
  const writes = inputBytes / writeBytes;
  const ingest = () => {
    const log = new LogBuffer();
    for (let i = 0; i < writes; i++) log.append(i % 8 === 0 ? "stderr" : "stdout", chunk, i, budget);
    return log;
  };

  const sample = ingest();
  assert.equal(sample.bytes + sample.droppedBytes, inputBytes);
  assert.ok(sample.bytes > 0 && sample.chargedBytes <= budget);
  test(`LogBuffer: 1 MiB in ${writes} × ${writeBytes} B writes, 256 KiB budget`, async ({ bench }) => {
    await bench("ms/op", () => {
      ingest();
    }).run();
  });
}
