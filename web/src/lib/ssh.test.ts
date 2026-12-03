import { describe, expect, it } from "vitest";
import { fingerprint } from "./ssh";

describe("fingerprint", () => {
  it("matches ssh-keygen -l", async () => {
    const key = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl";
    expect(await fingerprint(key)).toBe("SHA256:+DiY3wvvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU");
    expect(await fingerprint(key + " comment")).toBe("SHA256:+DiY3wvvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU");
  });

  it("gives up on anything else", async () => {
    expect(await fingerprint("")).toBeUndefined();
    expect(await fingerprint("ssh-ed25519 !!!")).toBeUndefined();
  });
});
