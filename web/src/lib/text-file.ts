import { t } from "../i18n";

/**
 * The most an editor may hold after a drop, in UTF-8. The text is saved with
 * its tab and sent twice on every run (the statements plus the script as
 * written), so it must stay well under the server's 8 MB request limit.
 */
export const MAX_TEXT_FILE_BYTES = 3 * 1024 * 1024;

/** Reads a file as text: UTF-8, UTF-16 with a byte-order mark, or GB18030 (GBK). */
export async function readTextFile(file: File): Promise<string> {
  if (file.size > MAX_TEXT_FILE_BYTES) {
    throw new Error(t().editor.fileTooBig(file.name, formatSize(file.size), formatSize(MAX_TEXT_FILE_BYTES)));
  }
  const text = decodeText(new Uint8Array(await file.arrayBuffer()));
  if (text === undefined) throw new Error(t().editor.notText(file.name));
  return text;
}

/** Decodes text, or returns undefined for binary content. A BOM is dropped. */
export function decodeText(bytes: Uint8Array): string | undefined {
  let text: string;
  if (bytes[0] === 0xff && bytes[1] === 0xfe) text = new TextDecoder("utf-16le").decode(bytes);
  else if (bytes[0] === 0xfe && bytes[1] === 0xff) text = new TextDecoder("utf-16be").decode(bytes);
  else {
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      // Not UTF-8: most likely a script saved by a Chinese Windows tool.
      text = new TextDecoder("gb18030").decode(bytes);
    }
  }
  // The same test CodeMirror uses: runs of control characters mean binary.
  return /\0|[\x01-\x08\x0e-\x1f]{2}/.test(text) ? undefined : text;
}

/** A file name without its extension, for a tab title. */
export function baseName(name: string): string {
  return name.replace(/\.[^.]+$/, "") || name;
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1).replace(/\.0$/, "")} MB`;
}
