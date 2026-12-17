// Takes the README screenshots and records the frames of the GIFs from a
// sqloupe that setup.py prepared. Run by record.sh:
//
//   node capture.mjs <app url> <output dir>
//
// CHROME may name a Chromium to use instead of Playwright's own.
import fs from "node:fs/promises";
import { chromium } from "playwright-core";

const [app, out] = process.argv.slice(2);
const api = async (method, path, body) => {
  const r = await fetch(new URL("/api" + path, app), {
    method,
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!r.ok) throw new Error(`${method} ${path}: ${r.status}`);
  return r.status === 204 ? undefined : r.json().catch(() => undefined);
};
const tabs = await api("GET", "/tabs");
const tabId = (title) => tabs.find((t) => t.title === title).id;
const runBtn = "xpath=//button[contains(., '运行') and not(contains(., '全部'))]";
const chatBox = 'textarea[placeholder^="让 AI 写或改 SQL"]';
const question = "上个月消费最多的 10 个客户，带上订单数和金额";

const browser = await chromium.launch({ executablePath: process.env.CHROME || undefined, headless: true });

/** A fresh page at 1280×800 with the given layout in localStorage. */
async function open({ scale, dark = false, storage }) {
  const ctx = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    deviceScaleFactor: scale,
    colorScheme: dark ? "dark" : "light",
    locale: "zh-CN",
  });
  await ctx.addInitScript((s) => {
    if (sessionStorage.getItem("seeded")) return;
    for (const [k, v] of Object.entries(s)) localStorage.setItem(k, v);
    sessionStorage.setItem("seeded", "1");
  }, storage);
  const page = await ctx.newPage();
  await page.goto(app);
  return page;
}

/** Moves the pointer out of the way and lets animations settle. */
async function settle(page) {
  await page.mouse.move(1275, 795);
  await page.waitForTimeout(600);
}

async function resetChat() {
  const id = tabId("大客户");
  await api("DELETE", `/tabs/${id}/ai/messages`);
  await api("PATCH", `/tabs/${id}`, { content: "" });
}

async function setTheme(theme) {
  await api("PUT", "/settings", { ...(await api("GET", "/settings")), theme });
}

/** Screenshots taken in a loop between actions; frame times become GIF delays. */
function recorder(page, dir) {
  const frames = [];
  const grab = async () => frames.push({ t: Date.now(), data: await page.screenshot({ type: "png" }) });
  const hold = async (ms) => {
    const end = Date.now() + ms;
    do await grab();
    while (Date.now() < end);
  };
  const until = async (done, limit = 15000) => {
    const end = Date.now() + limit;
    while (Date.now() < end) {
      await grab();
      if (await done()) return;
    }
    throw new Error("timed out while recording");
  };
  const save = async () => {
    await fs.mkdir(dir, { recursive: true });
    const meta = [];
    for (const [i, f] of frames.entries()) {
      const name = String(i).padStart(4, "0") + ".png";
      await fs.writeFile(`${dir}/${name}`, f.data);
      meta.push({ name, t: f.t });
    }
    await fs.writeFile(`${dir}/meta.json`, JSON.stringify(meta));
  };
  return { grab, hold, until, save };
}

const textShown = (page, text) => page.evaluate((x) => document.body.innerText.includes(x), text);

// Main window, light and dark: a join of big IDs and numeric(18,4) amounts.
for (const dark of [false, true]) {
  await setTheme(dark ? "dark" : "light");
  const page = await open({ scale: 2, dark, storage: { "sqloupe.split": "0.3", "sqloupe.chat": "0" } });
  await page.getByText("订单金额", { exact: true }).first().click();
  await page.locator('text="orders"').first().click();
  await page.click(runBtn);
  await page.getByText("12345678901234.5678").waitFor();
  await settle(page);
  await page.screenshot({ path: `${out}/main-${dark ? "dark" : "light"}.png` });
  await page.context().close();
}
await setTheme("light");

const chatLayout = { "sqloupe.split": "0.6", "sqloupe.chat": "1", "sqloupe.chatWidth": "430" };

// The AI chat after it wrote and ran its SQL.
{
  await resetChat();
  const page = await open({ scale: 2, storage: chatLayout });
  await page.getByText("大客户", { exact: true }).first().click();
  await page.fill(chatBox, question);
  await page.press(chatBox, "Enter");
  await page.getByText("已经写进编辑器").waitFor({ timeout: 20000 });
  await page.waitForTimeout(500);
  await page.click(runBtn);
  await page.getByText("结果对吗").waitFor();
  await settle(page);
  await page.screenshot({ path: `${out}/ai.png` });
  await page.context().close();
}

// demo.gif: asking the AI, then running what it wrote.
{
  await resetChat();
  const page = await open({ scale: 1, storage: chatLayout });
  await page.getByText("大客户", { exact: true }).first().click();
  await page.waitForSelector(chatBox);
  await settle(page);
  const { hold, until, save } = recorder(page, `${out}/frames-ai`);
  await hold(1000);
  await page.focus(chatBox);
  for (const ch of question) {
    await page.keyboard.insertText(ch);
    await hold(40);
  }
  await hold(600);
  await page.keyboard.press("Enter");
  await until(() => textShown(page, "已经写进编辑器"), 20000);
  await hold(1500);
  const run = await page.locator(runBtn).boundingBox();
  await page.mouse.move(run.x + run.width / 2, run.y + run.height / 2, { steps: 8 });
  await hold(300);
  await page.click(runBtn);
  await page.mouse.move(1275, 795);
  await until(() => textShown(page, "结果对吗"), 10000);
  await hold(3500);
  await save();
  await page.context().close();
}

// edit.gif: changing products in the grid and writing them with the up arrow.
{
  const page = await open({ scale: 1, storage: { "sqloupe.split": "0.16", "sqloupe.chat": "0" } });
  await page.getByText("商品", { exact: true }).first().click();
  await page.click(runBtn);
  await page.getByText("VGA 转接头").waitFor();
  await settle(page);

  // Where the cells are: column centers from the header, rows from the first two.
  const X = {};
  for (const c of ["id", "name", "category", "price", "stock", "note"]) {
    const b = await page.getByText(c, { exact: true }).last().boundingBox();
    X[c] = Math.round(b.x + b.width / 2);
  }
  const r1 = await page.getByText("机械键盘", { exact: true }).boundingBox();
  const r2 = await page.getByText("无线鼠标", { exact: true }).boundingBox();
  const Y = (row) => Math.round(r1.y + r1.height / 2 + (r2.y - r1.y) * (row - 1));

  const { grab, hold, until, save } = recorder(page, `${out}/frames-edit`);
  // Typing ASCII starts an edit on a selected cell; insertText (for Chinese)
  // fires no key event, so those cells are opened with Enter first.
  const typeText = async (s) => {
    for (const ch of s) {
      await page.keyboard.type(ch);
      await hold(90);
    }
  };
  const insertText = async (s) => {
    for (const ch of s) {
      await page.keyboard.insertText(ch);
      await hold(90);
    }
  };
  const glide = async (x, y) => {
    await page.mouse.move(x, y, { steps: 6 });
    await grab();
  };
  const press = async (button) => {
    const b = await button.boundingBox();
    await glide(b.x + b.width / 2, b.y + b.height / 2);
    await hold(250);
    await button.click();
  };

  await hold(1200);
  // A price: select the cell and type.
  await glide(X.price, Y(3));
  await page.mouse.click(X.price, Y(3));
  await hold(300);
  await typeText("1799");
  await hold(300);
  await page.keyboard.press("Enter");
  await hold(700);
  // Stock, with a double-click.
  await glide(X.stock, Y(1));
  await page.mouse.dblclick(X.stock, Y(1));
  await hold(300);
  await page.keyboard.press("Meta+A");
  await typeText("95");
  await hold(200);
  await page.keyboard.press("Enter");
  await hold(700);
  // A note set to NULL.
  await glide(X.note, Y(2));
  await page.mouse.click(X.note, Y(2));
  await hold(400);
  await press(page.getByTitle("把选中的单元格设为 NULL"));
  await hold(700);
  // Product 7 deleted; no order refers to it.
  await glide(X.name, Y(7));
  await page.mouse.click(X.name, Y(7));
  await hold(400);
  await press(page.getByRole("button", { name: /删除选中的行/ }));
  await hold(800);
  // A new row.
  await press(page.getByRole("button", { name: "添加一行" }));
  await hold(500);
  await glide(X.id, Y(8));
  await page.mouse.click(X.id, Y(8));
  await hold(250);
  await typeText("8");
  await page.keyboard.press("Tab");
  await hold(200);
  await page.keyboard.press("Enter");
  await insertText("Type-C 数据线");
  await page.keyboard.press("Tab");
  await hold(200);
  await page.keyboard.press("Enter");
  await insertText("配件");
  await page.keyboard.press("Tab");
  await hold(200);
  await typeText("49");
  await page.keyboard.press("Tab");
  await hold(200);
  await typeText("500");
  await page.keyboard.press("Enter");
  await hold(900);
  // Everything written at once.
  const submit = page.getByRole("button", { name: /写入/ });
  const b = await submit.boundingBox();
  await glide(b.x + b.width / 2, b.y + b.height / 2);
  await hold(900);
  await submit.click();
  await until(async () => !(await textShown(page, "VGA 转接头")), 10000);
  await page.mouse.move(1275, 795);
  await hold(3000);
  await save();
  await page.context().close();
}

await browser.close();
