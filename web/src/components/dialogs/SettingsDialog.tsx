import { createEffect, createSignal, For, Show } from "solid-js";
import { createStore } from "solid-js/store";
import { api } from "../../api/client";
import type { AIConfigInput, Settings, Theme } from "../../api/types";
import { setAIConfig } from "../../state/ai";
import { saveSettings, state } from "../../state/app";
import { errorMessage, reportError, toast } from "../../state/toast";
import { setSettingsOpen, settingsOpen } from "../../state/ui";
import { Button } from "../ui/Button";
import { Dialog } from "../ui/Dialog";
import { Field, Segmented, TextInput } from "../ui/Form";
import styles from "./dialogs.module.css";

const themeOptions: { value: Theme; label: string }[] = [
  { value: "system", label: "跟随系统" },
  { value: "light", label: "浅色" },
  { value: "dark", label: "深色" },
];

const DEFAULT_MODEL = "deepseek-flash";
const DEEPSEEK_EXTRA_BODY = '{"thinking":{"type":"disabled"},"reasoning_effort":"none"}';

/** Mirrors ai.DefaultExtraBody: what an empty extra-body setting sends for model. */
function isDeepSeek(model: string): boolean {
  return (model.trim() || DEFAULT_MODEL).toLowerCase().includes("deepseek");
}

export function SettingsDialog() {
  const [form, setForm] = createStore<Settings>({ ...state.settings });
  const [ai, setAI] = createStore<AIConfigInput>({ endpoint: "", model: "", extraBody: "", apiKey: null });
  const [hasKey, setHasKey] = createSignal(false);
  const [models, setModels] = createSignal<string[]>([]);
  const [modelsNote, setModelsNote] = createSignal<{ ok: boolean; text: string }>();
  const [loadingModels, setLoadingModels] = createSignal(false);

  // Start from the saved values each time the dialog opens.
  createEffect(() => {
    if (!settingsOpen()) return;
    setForm({ ...state.settings });
    setModelsNote(undefined);
    api.ai
      .config()
      .then((cfg) => {
        setAI({ endpoint: cfg.endpoint, model: cfg.model, extraBody: cfg.extraBody, apiKey: null });
        setHasKey(cfg.hasKey);
      })
      .catch(reportError);
  });

  const fetchModels = async () => {
    setLoadingModels(true);
    setModelsNote(undefined);
    try {
      const res = await api.ai.models({ ...ai });
      if (res.error) setModelsNote({ ok: false, text: res.error });
      else {
        setModels(res.models ?? []);
        setModelsNote({ ok: true, text: `网关上有 ${res.models?.length ?? 0} 个模型，可以在模型一栏选择` });
      }
    } catch (e) {
      setModelsNote({ ok: false, text: errorMessage(e) });
    } finally {
      setLoadingModels(false);
    }
  };

  const close = () => setSettingsOpen(false);
  const save = async (e: SubmitEvent) => {
    e.preventDefault();
    try {
      await saveSettings({ ...form });
      setAIConfig(await api.ai.saveConfig({ ...ai }));
      toast("设置已保存", "success");
      close();
    } catch (err) {
      reportError(err);
    }
  };

  return (
    <Dialog
      open={settingsOpen()}
      title="设置"
      width={520}
      onClose={close}
      footer={
        <>
          <span class={styles.grow} />
          <Button onClick={close}>取消</Button>
          <Button variant="primary" type="submit" form="settings-form">
            保存
          </Button>
        </>
      }
    >
      <Show when={settingsOpen()}>
        <form id="settings-form" class={styles.stack} onSubmit={save}>
          <Field label="每个结果集最多保留的行数" hint="超出部分仍会由数据库返回并计数，但不会显示">
            <TextInput
              type="number"
              min="1"
              max="100000"
              required
              value={form.rowLimit}
              onInput={(e) => setForm("rowLimit", e.currentTarget.valueAsNumber || 0)}
            />
          </Field>
          <Field label="查询超时（秒）" hint="0 表示不限制；超时后会在数据库端取消查询">
            <TextInput
              type="number"
              min="0"
              max="86400"
              required
              value={form.timeoutSeconds}
              onInput={(e) => setForm("timeoutSeconds", e.currentTarget.valueAsNumber || 0)}
            />
          </Field>
          <Field label="主题">
            <Segmented value={form.theme} options={themeOptions} onChange={(t) => setForm("theme", t)} />
          </Field>

          <h3 class={styles.section}>AI</h3>
          <Field label="网关地址" hint="OpenAI 兼容的接口地址，请求发往 {地址}/v1/chat/completions">
            <TextInput
              type="url"
              placeholder="https://api.deepseek.com"
              value={ai.endpoint}
              onInput={(e) => setAI("endpoint", e.currentTarget.value)}
            />
          </Field>
          <Field label="API Key" hint="加密保存在本机，不会发给浏览器">
            <TextInput
              type="password"
              autocomplete="off"
              placeholder={hasKey() ? "已保存，留空则不修改" : "粘贴 API Key"}
              value={ai.apiKey ?? ""}
              onInput={(e) => setAI("apiKey", e.currentTarget.value || null)}
            />
          </Field>
          <Show when={hasKey() && ai.apiKey === null}>
            <button
              type="button"
              class={styles.link}
              style={{ "align-self": "flex-start" }}
              onClick={() => setAI("apiKey", "")}
            >
              删除已保存的 Key
            </button>
          </Show>
          <Show when={hasKey() && ai.apiKey === ""}>
            <span class={styles.muted} style={{ "font-size": "var(--text-sm)" }}>
              保存后会删除已保存的 Key
            </span>
          </Show>
          <Field label="模型">
            <div class={styles.inline}>
              <TextInput
                list="ai-models"
                placeholder={DEFAULT_MODEL}
                value={ai.model}
                onInput={(e) => setAI("model", e.currentTarget.value)}
              />
              <datalist id="ai-models">
                <For each={models()}>{(m) => <option value={m} />}</For>
              </datalist>
              <Button onClick={fetchModels} disabled={loadingModels()}>
                {loadingModels() ? "获取中…" : "获取列表"}
              </Button>
            </div>
          </Field>
          <Show when={modelsNote()}>
            {(note) => (
              <div class={`${styles.testResult} ${note().ok ? styles.testOk : styles.testFail}`} style={{ margin: 0 }}>
                {note().text}
              </div>
            )}
          </Show>
          <Field
            label="额外参数（JSON）"
            hint={
              isDeepSeek(ai.model)
                ? "合并进每次请求。DeepSeek 模型留空 = 关闭思考模式（即占位符里的参数）"
                : "合并进每次请求。留空 = 不加额外参数"
            }
          >
            <textarea
              class={styles.json}
              rows={2}
              spellcheck={false}
              placeholder={isDeepSeek(ai.model) ? DEEPSEEK_EXTRA_BODY : "{}"}
              value={ai.extraBody}
              onInput={(e) => setAI("extraBody", e.currentTarget.value)}
            />
          </Field>
        </form>
      </Show>
    </Dialog>
  );
}
