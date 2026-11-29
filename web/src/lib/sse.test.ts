import { describe, expect, it } from "vitest";
import { readSse } from "./sse";

function streamOf(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(c);
      controller.close();
    },
  });
}

describe("readSse", () => {
  it("joins events and characters split across chunks", async () => {
    const bytes = new TextEncoder().encode('data: {"text":"你好"}\n\ndata: {"text":"b"}\r\n\n: comment\ndata: last');
    // Split inside the multi-byte "你" and inside the second line.
    const chunks = [bytes.slice(0, 16), bytes.slice(16, 30), bytes.slice(30)];
    const got: string[] = [];
    await readSse(streamOf(chunks), (d) => got.push(d));
    expect(got).toEqual(['{"text":"你好"}', '{"text":"b"}', "last"]);
  });
});
