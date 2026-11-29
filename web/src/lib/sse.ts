/**
 * Reads a server-sent event stream and calls onData with the payload of each
 * `data:` line. Bytes are decoded in streaming mode and partial lines are
 * buffered, so a multi-byte character or an event split across network
 * chunks arrives whole.
 */
export async function readSse(body: ReadableStream<Uint8Array>, onData: (data: string) => void): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const flushLines = (final: boolean) => {
    const lines = buffer.split("\n");
    buffer = final ? "" : lines.pop()!;
    for (const raw of lines) {
      const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
      if (line.startsWith("data:")) onData(line.slice(5).trimStart());
    }
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    flushLines(false);
  }
  buffer += decoder.decode();
  flushLines(true);
}
