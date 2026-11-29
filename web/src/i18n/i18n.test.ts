import { describe, expect, it } from "vitest";
import { en } from "./en";
import { lang, t } from "./index";

describe("i18n", () => {
  it("starts in Chinese without looking at the browser", () => {
    expect(lang()).toBe("zh");
    expect(t().common.save).toBe("保存");
  });

  it("has no Chinese left in the English dictionary", () => {
    // One argument that works as a number, a string and a list.
    const arg = Object.assign(["x"], { toString: () => "2" });
    const texts: string[] = [];
    const walk = (v: unknown): void => {
      if (typeof v === "string") texts.push(v);
      else if (typeof v === "function") texts.push(String(v(arg, arg, arg)));
      else if (v && typeof v === "object") Object.values(v).forEach(walk);
    };
    walk(en);
    expect(texts.length).toBeGreaterThan(100);
    expect(texts.filter((s) => /[一-鿿]/.test(s))).toEqual([]);
  });

  it("counts in English", () => {
    expect(en.results.rows("1")).toBe("1 row");
    expect(en.results.rows("1,000")).toBe("1,000 rows");
    expect(en.chat.knowledge(0)).toBe("Knowledge base (0 entries)");
  });
});
