import { createEffect, Show } from "solid-js";
import { createStore } from "solid-js/store";
import type { Settings, Theme } from "../../api/types";
import { saveSettings, state } from "../../state/app";
import { reportError, toast } from "../../state/toast";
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

export function SettingsDialog() {
  const [form, setForm] = createStore<Settings>({ ...state.settings });

  // Start from the saved values each time the dialog opens.
  createEffect(() => {
    if (settingsOpen()) setForm({ ...state.settings });
  });

  const close = () => setSettingsOpen(false);
  const save = async (e: SubmitEvent) => {
    e.preventDefault();
    try {
      await saveSettings({ ...form });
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
      width={440}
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
        </form>
      </Show>
    </Dialog>
  );
}
