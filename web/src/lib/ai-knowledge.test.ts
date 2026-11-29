import { describe, expect, it } from "vitest";
import type { Knowledge } from "../api/types";
import {
  confirmedContent,
  layoutKnowledge,
  runKnowledgeTool,
  similarity,
  staleNotice,
  type KnowledgeStore,
} from "./ai-knowledge";
import { ERROR_PREFIX } from "./ai-tools";

const entry = (id: number, topic: string, content: string): Knowledge => ({
  id,
  topic,
  content,
  createdAt: "2026-11-27T00:00:00Z",
  updatedAt: "2026-11-27T00:00:00Z",
});

describe("layoutKnowledge", () => {
  it("gives everything when it fits", () => {
    expect(layoutKnowledge([], "x")).toBe("");
    expect(
      layoutKnowledge(
        [entry(1, "客户银行卡", "在 sales.sa_customer_bank_card"), entry(2, "订单", "sales.orders")],
        "x",
      ),
    ).toBe(
      "共 2 条，下面是全部条目的全文（不用再 read_knowledge）。\n\n[#1] 客户银行卡\n在 sales.sa_customer_bank_card\n\n[#2] 订单\nsales.orders",
    );
  });

  it("gives the entries most like the question, and topics for the rest", () => {
    const filler = "某某说明".repeat(400);
    const entries = [
      ...Array.from({ length: 20 }, (_, i) => entry(i + 1, `其他主题${i}`, filler)),
      entry(99, "客户银行卡", `客户银行卡号在 sales.sa_customer_bank_card。${filler}`),
    ];
    const text = layoutKnowledge(entries, "查一下客户的银行卡号");
    expect(text).toMatch(/^共 21 条/);
    expect(text.indexOf("[#99] 客户银行卡\n")).toBeGreaterThan(0);
    expect(text.indexOf("[#99]")).toBeLessThan(text.indexOf("其余条目"));
    expect(text).toContain("[#20] 其他主题19");
    expect(text.length).toBeLessThan(17_000);
  });

  it("marks entries whose tables are gone", () => {
    const catalog = {
      defaultSchema: "sales",
      truncated: false,
      schemas: [{ name: "sales", tables: [{ name: "sa_customer", kind: "table" as const, columns: [] }] }],
    };
    const k = entry(1, "客户银行卡", "sales.sa_customer 关联 `sales`.`sa_customer_bank_card`；示例 c.CUSTOMERNO");
    expect(layoutKnowledge([k], "x", catalog)).toContain(
      "（注意：其中 sales.sa_customer_bank_card 在当前表结构里已经不存在，这一条已过期",
    );
    expect(layoutKnowledge([entry(2, "t", "sales.sa_customer 和 c.CUSTOMERNO")], "x", catalog)).not.toContain("注意");
    expect(staleNotice([k, entry(2, "t", "sales.sa_customer")], catalog)).toContain(
      "#1 客户银行卡（sales.sa_customer_bank_card 已不存在）",
    );
    expect(staleNotice([entry(2, "t", "sales.sa_customer")], catalog)).toBe("");
    // Families of tables, by prefix.
    expect(
      layoutKnowledge([entry(3, "t", "sales.sa_custom*、sales.sa_cust% 和 sales.sa_")], "x", catalog),
    ).not.toContain("注意");
    expect(staleNotice([entry(4, "t", "sales.sa_nope_*")], catalog)).toContain("sales.sa_nope_* 已不存在");
  });

  it("measures likeness by Chinese pairs and words", () => {
    expect(similarity("客户的银行卡号", "客户银行卡")).toBeGreaterThan(0.5);
    expect(similarity("查一下订单金额", "客户银行卡")).toBe(0);
    expect(similarity("cust bank", "CUSTOMERNO bank")).toBeGreaterThan(0);
  });
});

describe("knowledge tools", () => {
  const store = (): KnowledgeStore & { saved: unknown[]; removed: number[] } => {
    const s = {
      entries: [entry(1, "客户银行卡", "旧")],
      saved: [] as unknown[],
      removed: [] as number[],
      save: async (input: { id?: number; topic: string; content: string }) => {
        s.saved.push(input);
        return entry(input.id ?? 7, input.topic, input.content);
      },
      remove: async (id: number) => {
        s.removed.push(id);
      },
    };
    return s;
  };

  it("adds and updates", async () => {
    const s = store();
    const added = await runKnowledgeTool("save_knowledge", { topic: "订单", content: "sales.orders" }, s);
    expect(added).toMatchObject({ ok: true, note: "记入知识库：订单", result: "已新增条目 #7。" });
    const updated = await runKnowledgeTool("save_knowledge", { id: 1, topic: "客户银行卡", content: "新" }, s);
    expect(updated.note).toBe("更新了知识库：客户银行卡");
    expect(s.saved).toEqual([
      { topic: "订单", content: "sales.orders" },
      { id: 1, topic: "客户银行卡", content: "新" },
    ]);
  });

  it("refuses what it cannot do, without throwing", async () => {
    const s = store();
    expect((await runKnowledgeTool("save_knowledge", { id: 5, topic: "x", content: "y" }, s)).result).toMatch(
      new RegExp(`^${ERROR_PREFIX}没有 id 为 5`),
    );
    expect((await runKnowledgeTool("save_knowledge", { topic: "", content: "y" }, s)).ok).toBe(false);
    const broken = { ...s, save: () => Promise.reject(new Error("boom")) };
    const failed = await runKnowledgeTool("save_knowledge", { topic: "x", content: "y" }, broken);
    expect(failed).toMatchObject({ ok: false, result: `${ERROR_PREFIX}保存失败：boom` });
  });

  it("refuses to file tables that do not exist, and reads string ids", async () => {
    const s = {
      ...store(),
      catalog: {
        defaultSchema: "sales",
        truncated: false,
        schemas: [{ name: "sales", tables: [{ name: "sa_customer", kind: "table" as const, columns: [] }] }],
      },
    };
    const refused = await runKnowledgeTool(
      "save_knowledge",
      { topic: "x", content: "sales.sa_customer 和 sales.sa_his" },
      s,
    );
    expect(refused).toMatchObject({ ok: false, note: "记入知识库：有不存在的表" });
    expect(refused.result).toContain("sales.sa_his 在表结构里不存在");
    const ok = await runKnowledgeTool("save_knowledge", { id: "1", topic: "x", content: "sales.sa_customer" }, s);
    expect(ok.note).toBe("更新了知识库：x");
    expect((await runKnowledgeTool("read_knowledge", { ids: ["1"] }, s)).ok).toBe(true);
  });

  it("deletes and reads", async () => {
    const s = store();
    expect((await runKnowledgeTool("read_knowledge", { ids: [1, 3] }, s)).result).toBe("[#1] 客户银行卡\n旧");
    expect((await runKnowledgeTool("delete_knowledge", { id: 1 }, s)).note).toBe("删除了知识库条目：客户银行卡");
    expect(s.removed).toEqual([1]);
    expect((await runKnowledgeTool("delete_knowledge", { id: 2 }, s)).ok).toBe(false);
  });

  it("asks to file a confirmed query, with where it ran", () => {
    const text = confirmedContent("SELECT 1;", "sales");
    expect(text).toContain("（在库 sales 中执行），确认结果正确");
    expect(text).toContain("<sql>\nSELECT 1;\n</sql>");
  });
});
