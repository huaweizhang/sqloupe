import { describe, expect, it } from "vitest";
import { baseName, decodeText, formatSize, MAX_TEXT_FILE_BYTES, readTextFile } from "./text-file";

const bytes = (...b: number[]) => new Uint8Array(b);

describe("decodeText", () => {
  it("reads UTF-8 and drops its BOM", () => {
    expect(decodeText(new TextEncoder().encode("select '中文';"))).toBe("select '中文';");
    expect(decodeText(bytes(0xef, 0xbb, 0xbf, 0x61))).toBe("a");
  });

  it("falls back to GB18030 for GBK files", () => {
    // "中文" in GBK.
    expect(decodeText(bytes(0xd6, 0xd0, 0xce, 0xc4))).toBe("中文");
  });

  it("reads UTF-16 with a BOM", () => {
    expect(decodeText(bytes(0xff, 0xfe, 0x61, 0x00, 0x2d, 0x4e))).toBe("a中");
    expect(decodeText(bytes(0xfe, 0xff, 0x00, 0x61))).toBe("a");
  });

  it("rejects binary content", () => {
    expect(decodeText(bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00))).toBeUndefined();
    expect(decodeText(new TextEncoder().encode("a\tb\r\nc"))).toBe("a\tb\r\nc");
  });
});

describe("readTextFile", () => {
  it("reads a file", async () => {
    expect(await readTextFile(new File(["select 1;"], "q.sql"))).toBe("select 1;");
  });

  it("refuses big and binary files with a message", async () => {
    const big = new File([new Uint8Array(MAX_TEXT_FILE_BYTES * 2)], "dump.sql");
    await expect(readTextFile(big)).rejects.toThrow("dump.sql 太大（6 MB），最多 3 MB");
    await expect(readTextFile(new File([bytes(0, 0, 1)], "a.png"))).rejects.toThrow("a.png 不是文本文件");
  });
});

it("names and sizes files", () => {
  expect(baseName("报表.sql")).toBe("报表");
  expect(baseName("a.b.sql")).toBe("a.b");
  expect(baseName(".sql")).toBe(".sql");
  expect([formatSize(10), formatSize(2048), formatSize(1536 * 1024)]).toEqual(["10 B", "2 KB", "1.5 MB"]);
});
