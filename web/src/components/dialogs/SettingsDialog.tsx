import { createEffect, createSignal, For, Show } from "solid-js";
import { createStore } from "solid-js/store";
import { api } from "../../api/client";
import type { AIConfigInput, LanguageSetting, Settings, Theme } from "../../api/types";
import { t } from "../../i18n";
import { setAIConfig } from "../../state/ai";
import { saveSettings, state } from "../../state/app";
import { errorMessage, reportError, toast } from "../../state/toast";
import { setSettingsOpen, settingsOpen } from "../../state/ui";
import { Button } from "../ui/Button";
import { Dialog } from "../ui/Dialog";
import { Field, Segmented, TextInput } from "../ui/Form";
import styles from "./dialogs.module.css";

// Functions, not constants: the labels follow the current language.
const themeOptions = (): { value: Theme; label: string }[] => [
  { value: "system", label: t().theme.system },
  { value: "light", label: t().theme.light },
  { value: "dark", label: t().theme.dark },
];

// Language names stay in their own language, so a wrong pick is easy to undo.
const languageOptions = (): { value: LanguageSetting; label: string }[] => [
  { value: "auto", label: t().settings.languageAuto },
  { value: "zh", label: "中文" },
  { value: "en", label: "English" },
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
        setModelsNote({ ok: true, text: t().settings.modelsFound(res.models?.length ?? 0) });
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
      toast(t().settings.saved, "success");
      close();
    } catch (err) {
      reportError(err);
    }
  };

  return (
    <Dialog
      open={settingsOpen()}
      title={t().settings.title}
      width={520}
      onClose={close}
      footer={
        <>
          <span class={styles.grow} />
          <Button onClick={close}>{t().common.cancel}</Button>
          <Button variant="primary" type="submit" form="settings-form">
            {t().common.save}
          </Button>
        </>
      }
    >
      <Show when={settingsOpen()}>
        <form id="settings-form" class={styles.stack} onSubmit={save}>
          <Field label={t().settings.rowLimit} hint={t().settings.rowLimitHint}>
            <TextInput
              type="number"
              min="1"
              max="100000"
              required
              value={form.rowLimit}
              onInput={(e) => setForm("rowLimit", e.currentTarget.valueAsNumber || 0)}
            />
          </Field>
          <Field label={t().settings.timeout} hint={t().settings.timeoutHint}>
            <TextInput
              type="number"
              min="0"
              max="86400"
              required
              value={form.timeoutSeconds}
              onInput={(e) => setForm("timeoutSeconds", e.currentTarget.valueAsNumber || 0)}
            />
          </Field>
          <Field label={t().settings.theme}>
            <Segmented value={form.theme} options={themeOptions()} onChange={(v) => setForm("theme", v)} />
          </Field>
          <Field label={t().settings.language}>
            <Segmented value={form.language} options={languageOptions()} onChange={(v) => setForm("language", v)} />
          </Field>

          <h3 class={styles.section}>AI</h3>
          <Field label={t().settings.endpoint} hint={t().settings.endpointHint}>
            <TextInput
              type="url"
              placeholder="https://api.deepseek.com"
              value={ai.endpoint}
              onInput={(e) => setAI("endpoint", e.currentTarget.value)}
            />
          </Field>
          <Field label="API Key" hint={t().settings.apiKeyHint}>
            <TextInput
              type="password"
              autocomplete="off"
              placeholder={hasKey() ? t().settings.keySaved : t().settings.keyPaste}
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
              {t().settings.deleteKey}
            </button>
          </Show>
          <Show when={hasKey() && ai.apiKey === ""}>
            <span class={styles.muted} style={{ "font-size": "var(--text-sm)" }}>
              {t().settings.keyWillDelete}
            </span>
          </Show>
          <Field label={t().settings.model}>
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
                {loadingModels() ? t().settings.fetching : t().settings.fetchModels}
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
            label={t().settings.extraBody}
            hint={isDeepSeek(ai.model) ? t().settings.extraBodyDeepSeek : t().settings.extraBodyOther}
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
