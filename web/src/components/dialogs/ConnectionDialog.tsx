import CircleCheck from "lucide-solid/icons/circle-check";
import CircleX from "lucide-solid/icons/circle-x";
import { createSignal, For, Show } from "solid-js";
import { createStore } from "solid-js/store";
import type { Connection, ConnectionInput, ConnectionSettings, Driver, PingResult, TLSMode } from "../../api/types";
import { api } from "../../api/client";
import { connectionColors, defaultPort, driverLabel } from "../../lib/format";
import { connectionTabs, deleteConnection, saveConnection } from "../../state/app";
import { errorMessage, reportError, toast } from "../../state/toast";
import { editingConnection, setEditingConnection } from "../../state/ui";
import { Button, Spinner } from "../ui/Button";
import { Dialog } from "../ui/Dialog";
import { Field, Segmented, Select, TextInput, Toggle } from "../ui/Form";
import styles from "./dialogs.module.css";

const tlsModes: { value: TLSMode; label: string }[] = [
  { value: "prefer", label: "优先加密（prefer）" },
  { value: "disable", label: "不加密（disable）" },
  { value: "require", label: "必须加密，不校验证书（require）" },
  { value: "verify-full", label: "加密并校验证书（verify-full）" },
];

const drivers = (Object.keys(driverLabel) as Driver[]).map((d) => ({ value: d, label: driverLabel[d] }));

export function ConnectionDialog() {
  return (
    <Show when={editingConnection() !== undefined}>
      <ConnectionForm connection={editingConnection() ?? undefined} onClose={() => setEditingConnection(undefined)} />
    </Show>
  );
}

function blank(): ConnectionSettings {
  return {
    name: "",
    driver: "postgres",
    host: "127.0.0.1",
    port: defaultPort.postgres,
    username: "",
    database: "",
    tls: "prefer",
    color: connectionColors[0],
    readOnly: false,
  };
}

/** Only the editable fields: the API rejects unknown ones such as id. */
function settingsOf(c: Connection): ConnectionSettings {
  const { name, driver, host, port, username, database, tls, color, readOnly } = c;
  return { name, driver, host, port, username, database, tls, color, readOnly };
}

function ConnectionForm(props: { connection?: Connection; onClose: () => void }) {
  const editing = props.connection;
  const [form, setForm] = createStore<ConnectionSettings>(editing ? settingsOf(editing) : blank());
  // "" in the field means: keep the stored password (or none, for a new connection).
  const [password, setPassword] = createSignal("");
  const [clearPassword, setClearPassword] = createSignal(false);
  const [testing, setTesting] = createSignal(false);
  const [saving, setSaving] = createSignal(false);
  const [test, setTest] = createSignal<PingResult>();
  const [confirmDelete, setConfirmDelete] = createSignal(false);

  const input = (): ConnectionInput => ({
    ...form,
    name: form.name.trim() || `${form.host}:${form.port}`,
    password: password() !== "" ? password() : clearPassword() ? "" : editing ? null : "",
  });

  const changeDriver = (driver: Driver) => {
    // Follow the default port unless the user typed a custom one.
    if (form.port === defaultPort[form.driver]) setForm("port", defaultPort[driver]);
    setForm("driver", driver);
  };

  const runTest = async () => {
    setTesting(true);
    setTest(undefined);
    try {
      setTest(await api.connections.test(input(), editing?.id));
    } catch (e) {
      setTest({ ok: false, error: { message: errorMessage(e) } });
    } finally {
      setTesting(false);
    }
  };

  const save = async (e: SubmitEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      await saveConnection(input(), editing?.id);
      toast(editing ? "连接已更新" : "连接已保存", "success");
      props.onClose();
    } catch (err) {
      reportError(err);
    } finally {
      setSaving(false);
    }
  };

  // Its tabs go with it, and the SQL in them.
  const deletePrompt = () => {
    const queries = editing ? connectionTabs(editing.id).length : 0;
    return queries > 0 ? `连同 ${queries} 个查询一起删除？` : "确认删除？";
  };

  const remove = async () => {
    if (!confirmDelete()) {
      setConfirmDelete(true);
      setTimeout(() => setConfirmDelete(false), 3000);
      return;
    }
    try {
      await deleteConnection(editing!.id);
      toast("连接已删除");
      props.onClose();
    } catch (err) {
      reportError(err);
    }
  };

  return (
    <Dialog
      open
      title={editing ? "编辑连接" : "新建连接"}
      width={560}
      onClose={props.onClose}
      footer={
        <>
          <Show when={editing}>
            <Button variant="danger" onClick={remove}>
              {confirmDelete() ? deletePrompt() : "删除"}
            </Button>
          </Show>
          <span class={styles.grow} />
          <Button onClick={runTest} disabled={testing()}>
            <Show when={testing()}>
              <Spinner />
            </Show>
            测试连接
          </Button>
          <Button variant="primary" type="submit" form="connection-form" disabled={saving()}>
            保存
          </Button>
        </>
      }
    >
      <form id="connection-form" class={styles.grid} onSubmit={save}>
        <Field label="类型" style={{ "grid-column": "1 / -1" }}>
          <Segmented value={form.driver} options={drivers} onChange={changeDriver} />
        </Field>

        <Field label="名称" style={{ "grid-column": "1 / -1" }}>
          <TextInput
            value={form.name}
            placeholder={`${form.host}:${form.port}`}
            onInput={(e) => setForm("name", e.currentTarget.value)}
            autofocus
          />
        </Field>

        <Field label="主机">
          <TextInput value={form.host} required onInput={(e) => setForm("host", e.currentTarget.value)} />
        </Field>
        <Field label="端口">
          <TextInput
            type="number"
            min="1"
            max="65535"
            required
            value={form.port}
            onInput={(e) => setForm("port", e.currentTarget.valueAsNumber || 0)}
          />
        </Field>

        <Field label="用户名">
          <TextInput value={form.username} onInput={(e) => setForm("username", e.currentTarget.value)} />
        </Field>
        <Field
          label="密码"
          hint={
            editing?.hasPassword ? (clearPassword() ? "保存后将清除已保存的密码" : "留空则保持已保存的密码") : undefined
          }
        >
          <TextInput
            type="password"
            autocomplete="new-password"
            value={password()}
            placeholder={editing?.hasPassword ? "••••••••" : ""}
            onInput={(e) => {
              setPassword(e.currentTarget.value);
              setClearPassword(false);
            }}
          />
        </Field>

        <Field label="数据库" hint={form.driver === "postgres" ? "留空则使用与用户名同名的库" : undefined}>
          <TextInput value={form.database} onInput={(e) => setForm("database", e.currentTarget.value)} />
        </Field>
        <Field label="TLS">
          <Select value={form.tls} onChange={(e) => setForm("tls", e.currentTarget.value as TLSMode)}>
            <For each={tlsModes}>{(m) => <option value={m.value}>{m.label}</option>}</For>
          </Select>
        </Field>

        <Field label="颜色标记" style={{ "grid-column": "1 / -1" }}>
          <div class={styles.swatches} role="radiogroup">
            <For each={connectionColors}>
              {(color) => (
                <button
                  type="button"
                  role="radio"
                  aria-checked={form.color === color}
                  aria-label={color}
                  class={styles.swatch}
                  classList={{ [styles.swatchActive]: form.color === color }}
                  style={{ background: color }}
                  onClick={() => setForm("color", color)}
                />
              )}
            </For>
          </div>
        </Field>

        <div class={styles.options}>
          <Toggle checked={form.readOnly} onChange={(v) => setForm("readOnly", v)}>
            只读连接 <span class={styles.muted}>— 会话默认只读，防止误写</span>
          </Toggle>
          <Show when={editing?.hasPassword && !password()}>
            <button type="button" class={styles.link} onClick={() => setClearPassword(!clearPassword())}>
              {clearPassword() ? "保留已保存的密码" : "清除已保存的密码"}
            </button>
          </Show>
        </div>
      </form>

      <Show when={test()}>
        {(result) => (
          <div class={styles.testResult} classList={{ [styles.testOk]: result().ok, [styles.testFail]: !result().ok }}>
            <Show when={result().ok} fallback={<CircleX />}>
              <CircleCheck />
            </Show>
            <span>{result().ok ? `连接成功 · ${result().serverVersion}` : result().error?.message}</span>
          </div>
        )}
      </Show>
    </Dialog>
  );
}
