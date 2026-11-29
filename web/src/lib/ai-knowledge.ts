// The knowledge base as the model sees and edits it. Entries are written by
// the model itself from queries the user confirmed, and revised when wrong.
import type { Catalog, Knowledge } from "../api/types";
import { t } from "../i18n";
import { ERROR_PREFIX, toolLabel, type ToolOutcome } from "./ai-tools";

// Characters of the knowledge base that go into the system prompt in full;
// past that, the entries most like the question, and topics for the rest.
const KNOWLEDGE_BUDGET = 16_000;

const entryText = (k: Knowledge, catalog?: Catalog) => {
  const gone = catalog ? missingTables(k.content, catalog) : [];
  const warning = gone.length
    ? `\n（注意：其中 ${gone.join("、")} 在当前表结构里已经不存在，这一条已过期；查清现在的表后用 save_knowledge 改正它。）`
    : "";
  return `[#${k.id}] ${k.topic}\n${k.content}${warning}`;
};

/**
 * The `schema.table` names in `text` whose schema exists but whose table no
 * longer does: knowledge that went stale.
 */
export function missingTables(text: string, catalog: Catalog): string[] {
  if (catalog.truncated) return [];
  const out = new Set<string>();
  for (const m of text.matchAll(/[`"]?([A-Za-z_][\w$]*)[`"]?\.[`"]?([A-Za-z_][\w$]*)[`"]?([*%]?)/g)) {
    const schema = catalog.schemas.find((s) => s.name.toLowerCase() === m[1].toLowerCase());
    if (!schema) continue;
    const name = m[2].toLowerCase();
    // sa_his_*, sa_his%, sa_his_: a family of tables, by prefix.
    const family = m[3] !== "" || name.endsWith("_");
    const found = schema.tables.some((t) =>
      family ? t.name.toLowerCase().startsWith(name) : t.name.toLowerCase() === name,
    );
    if (!found) out.add(`${schema.name}.${m[2]}${m[3]}`);
  }
  return [...out];
}

/**
 * What to tell the model after it wrote SQL while entries are stale: the
 * structure proves them wrong, so they are fixed now rather than later.
 */
export function staleNotice(entries: Knowledge[], catalog: Catalog | undefined): string {
  if (!catalog) return "";
  const stale = entries.map((k) => ({ k, gone: missingTables(k.content, catalog) })).filter((s) => s.gone.length > 0);
  if (stale.length === 0) return "";
  const list = stale.map(({ k, gone }) => `#${k.id} ${k.topic}（${gone.join("、")} 已不存在）`).join("；");
  return `\n另外，知识库里这些条目已过期：${list}。如果这次已经查清现在的表，请在结束回答前用 save_knowledge 带上 id 改正它（给出改正后的全文）。只改过期的名称，其余内容保持原样；这次新查到、用户还没确认的内容（比如新关联的表）不要加进去，等用户确认结果后再记。`;
}

/**
 * The entries for a chat kept to `scope`: those that mention it, or no
 * schema at all. Knowledge about other databases waits for a cross-database
 * question.
 */
export function entriesInScope(entries: Knowledge[], catalog: Catalog, scope: string): Knowledge[] {
  const known = new Set(catalog.schemas.map((s) => s.name.toLowerCase()));
  return entries.filter((k) => {
    const named = [...k.content.matchAll(/[`"]?([A-Za-z_][\w$]*)[`"]?\.[`"]?[A-Za-z_]/g)]
      .map((m) => m[1].toLowerCase())
      .filter((s) => known.has(s));
    return named.length === 0 || named.includes(scope.toLowerCase());
  });
}

/** The knowledge base for the system prompt, as relevant to `question` as fits. */
export function layoutKnowledge(entries: Knowledge[], question: string, catalog?: Catalog): string {
  if (entries.length === 0) return "";
  const full = entries.map((k) => entryText(k, catalog));
  if (full.reduce((n, t) => n + t.length + 2, 0) <= KNOWLEDGE_BUDGET)
    return [`共 ${entries.length} 条，下面是全部条目的全文（不用再 read_knowledge）。`, ...full].join("\n\n");

  const ranked = entries
    .map((k) => ({ k, score: similarity(question, `${k.topic} ${k.content}`) }))
    .sort((a, b) => b.score - a.score);
  const shown: string[] = [];
  const listed: string[] = [];
  let used = 0;
  for (const { k, score } of ranked) {
    const text = entryText(k, catalog);
    if (score > 0 && used + text.length <= KNOWLEDGE_BUDGET * 0.75) {
      shown.push(text);
      used += text.length + 2;
    } else listed.push(`[#${k.id}] ${k.topic}`);
  }
  return [
    `共 ${entries.length} 条，下面是和问题最相关的 ${shown.length} 条的全文，其余只列主题（需要时用 read_knowledge 读取）。`,
    ...shown,
    "其余条目：",
    ...fitTopics(listed, KNOWLEDGE_BUDGET - used),
  ].join("\n\n");
}

function fitTopics(lines: string[], budget: number): string[] {
  const out: string[] = [];
  let used = 0;
  for (const line of lines) {
    if (used + line.length + 1 > budget) {
      out.push(`……另有 ${lines.length - out.length} 条`);
      break;
    }
    out.push(line);
    used += line.length + 1;
  }
  return out.length ? [out.join("\n")] : [];
}

/** How alike two texts are: shared character pairs (Chinese) and words. */
export function similarity(a: string, b: string): number {
  const x = features(a);
  const y = features(b);
  if (x.size === 0 || y.size === 0) return 0;
  let shared = 0;
  for (const f of x) if (y.has(f)) shared++;
  return shared / Math.sqrt(x.size * y.size);
}

const STOP = new Set(["一下", "查一", "帮我", "给我", "一个", "请问", "看看", "我要", "我想", "的是", "是什"]);

function features(text: string): Set<string> {
  const out = new Set<string>();
  const lower = text.toLowerCase();
  for (const word of lower.match(/[a-z0-9_]{2,}/g) ?? []) out.add(word);
  for (const run of lower.match(/[\p{Script=Han}]+/gu) ?? [])
    for (let i = 0; i + 1 < run.length; i++) {
      const pair = run.slice(i, i + 2);
      if (!STOP.has(pair)) out.add(pair);
    }
  return out;
}

export interface KnowledgeStore {
  entries: Knowledge[];
  /** To refuse entries naming tables that do not exist. */
  catalog?: Catalog;
  save(input: { id?: number; topic: string; content: string }): Promise<Knowledge>;
  remove(id: number): Promise<void>;
}

const fail = (result: string, note: string): ToolOutcome => ({ ok: false, result: ERROR_PREFIX + result, note });

/** Runs save_knowledge, delete_knowledge and read_knowledge. Never throws. */
export async function runKnowledgeTool(
  name: string,
  args: Record<string, unknown>,
  store: KnowledgeStore,
): Promise<ToolOutcome> {
  // Models sometimes send ids as strings.
  const toId = (v: unknown) => (typeof v === "string" && /^\d+$/.test(v.trim()) ? Number(v) : v);
  const find = (id: unknown) => store.entries.find((k) => k.id === toId(id));
  try {
    if (name === "save_knowledge") {
      const { topic, content } = args;
      const id = toId(args.id);
      if (typeof topic !== "string" || !topic.trim() || typeof content !== "string" || !content.trim())
        return fail("topic 和 content 都不能为空", t().tools.badArgs(toolLabel(name)));
      if (id !== undefined && id !== null && !find(id))
        return fail(`没有 id 为 ${String(id)} 的条目；新增时不要填 id`, t().tools.entryMissing(toolLabel(name)));
      const gone = store.catalog ? missingTables(content, store.catalog) : [];
      if (gone.length)
        return fail(
          `没有保存：${gone.join("、")} 在表结构里不存在。知识库只记核实过的名称，请查清后改正（或去掉这部分）再保存`,
          t().tools.knowledgeGoneTables(toolLabel(name)),
        );
      const saved = await store.save({ ...(typeof id === "number" && { id }), topic, content });
      const result = typeof id === "number" ? `已更新条目 #${saved.id}。` : `已新增条目 #${saved.id}。`;
      const note =
        typeof id === "number" ? t().tools.knowledgeUpdated(saved.topic) : t().tools.knowledgeSaved(saved.topic);
      return { ok: true, result, note };
    }
    if (name === "delete_knowledge") {
      const entry = find(args.id);
      if (!entry) return fail(`没有 id 为 ${String(args.id)} 的条目`, t().tools.entryMissing(toolLabel(name)));
      await store.remove(entry.id);
      return { ok: true, result: "已删除。", note: t().tools.knowledgeDeleted(entry.topic) };
    }
    if (name === "read_knowledge") {
      const ids = Array.isArray(args.ids) ? args.ids : [];
      const found = ids.map(find).filter((k): k is Knowledge => !!k);
      if (found.length === 0) return fail("没有找到这些 id 的条目", t().tools.notFound(toolLabel(name)));
      return {
        ok: true,
        result: found.map((k) => entryText(k)).join("\n\n"),
        note: t().tools.knowledgeRead(found.map((k) => k.topic)),
      };
    }
  } catch (e) {
    return fail(`保存失败：${e instanceof Error ? e.message : String(e)}`, t().tools.knowledgeFailed);
  }
  return fail(`没有名为 ${name} 的工具`, t().tools.unknown(name));
}

export const KNOWLEDGE_TOOLS = new Set(["save_knowledge", "delete_knowledge", "read_knowledge"]);

/**
 * The message sent when the user confirms a query: what ran, where, and the
 * request to file what was learned.
 */
export function confirmedContent(sql: string, database: string): string {
  return [
    "<confirmed>",
    `用户执行了下面的 SQL${database ? `（在库 ${database} 中执行）` : ""}，确认结果正确：`,
    "<sql>",
    sql.length > 20_000 ? sql.slice(0, 20_000) + "\n……（后面省略）" : sql,
    "</sql>",
    "</confirmed>",
    "",
    "请把这次弄清楚的、以后能复用的知识整理进知识库（按知识库的规则：同主题合并更新，表名带库名前缀，不记具体值）。记完用一两句话说明记了什么。",
  ].join("\n");
}
