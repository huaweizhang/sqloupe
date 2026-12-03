/**
 * The SHA-256 fingerprint of a public key in authorized_keys format, as
 * ssh-keygen -l shows it; undefined when it cannot be computed.
 */
export async function fingerprint(authorizedKey: string): Promise<string | undefined> {
  try {
    const blob = Uint8Array.from(atob(authorizedKey.trim().split(/\s+/)[1] ?? ""), (c) => c.charCodeAt(0));
    if (blob.length === 0) return undefined;
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", blob));
    return "SHA256:" + btoa(String.fromCharCode(...hash)).replace(/=+$/, "");
  } catch {
    return undefined;
  }
}
