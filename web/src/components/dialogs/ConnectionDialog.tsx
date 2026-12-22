import CircleCheck from "lucide-solid/icons/circle-check";
import CircleX from "lucide-solid/icons/circle-x";
import { createResource, createSignal, For, Match, Show, Switch } from "solid-js";
import { createStore } from "solid-js/store";
import type {
  Connection,
  ConnectionInput,
  ConnectionSettings,
  Driver,
  PingResult,
  SSHAuth,
  SSHHostKey,
  TLSMode,
} from "../../api/types";
import { api, ApiError } from "../../api/client";
import { connectionColors, defaultPort, driverLabel } from "../../lib/format";
import { fingerprint } from "../../lib/ssh";
import { connectionTabs, deleteConnection, openTransactionCount, saveConnection } from "../../state/app";
import { errorMessage, reportError, toast } from "../../state/toast";
import { editingConnection, setEditingConnection } from "../../state/ui";
import { Button, Spinner } from "../ui/Button";
import { Dialog } from "../ui/Dialog";
import { Field, Segmented, Select, TextInput, Toggle } from "../ui/Form";
import { t } from "../../i18n";
import styles from "./dialogs.module.css";

// A function, not a constant: the labels follow the current language.
const tlsModes = (): { value: TLSMode; label: string }[] =>
  (["prefer", "disable", "require", "verify-full"] as const).map((value) => ({
    value,
    label: t().connectionDialog.tls[value],
  }));

const drivers = (Object.keys(driverLabel) as Driver[]).map((d) => ({ value: d, label: driverLabel[d] }));

const sshAuths = (): { value: SSHAuth; label: string }[] =>
  (["password", "key", "agent"] as const).map((value) => ({ value, label: t().connectionDialog.sshAuths[value] }));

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
    ssh: { enabled: false, host: "", port: 22, username: "", auth: "password", keyPath: "", hostKey: "" },
  };
}

/** Only the editable fields: the API rejects unknown ones such as id. */
function settingsOf(c: Connection): ConnectionSettings {
  const { name, driver, host, port, username, database, tls, color, readOnly } = c;
  return { name, driver, host, port, username, database, tls, color, readOnly, ssh: { ...c.ssh } };
}

function ConnectionForm(props: { connection?: Connection; onClose: () => void }) {
  const editing = props.connection;
  const [form, setForm] = createStore<ConnectionSettings>(editing ? settingsOf(editing) : blank());
  // "" in the field means: keep the stored password (or none, for a new connection).
  const [password, setPassword] = createSignal("");
  const [clearPassword, setClearPassword] = createSignal(false);
  // Likewise for the SSH password or key passphrase.
  const [sshSecret, setSshSecret] = createSignal("");
  const [testing, setTesting] = createSignal(false);
  const [saving, setSaving] = createSignal(false);
  const [test, setTest] = createSignal<PingResult>();
  const [confirmDelete, setConfirmDelete] = createSignal(false);
  const [picking, setPicking] = createSignal(false);
  // Set once the server says this machine has no file chooser.
  const [typeKeyPath, setTypeKeyPath] = createSignal(false);

  async function chooseKey() {
    if (picking()) return;
    setPicking(true);
    try {
      const current = form.ssh.keyPath;
      const dir = current ? current.replace(/[^/\\]*$/, "") : "~/.ssh";
      const path = await api.pickFile(t().connectionDialog.sshKeyPickerTitle, dir);
      if (path) setForm("ssh", "keyPath", path);
    } catch (err) {
      if (err instanceof ApiError && err.status === 501) setTypeKeyPath(true);
      reportError(err);
    } finally {
      setPicking(false);
    }
  }

  // The stored SSH secret is for the stored auth method: a password is no passphrase.
  const keepsSshSecret = () => !!editing?.hasSshSecret && form.ssh.auth === editing.ssh.auth;
  const [trustedFingerprint] = createResource(() => form.ssh.hostKey || undefined, fingerprint);

  const input = (): ConnectionInput => ({
    ...form,
    name: form.name.trim() || `${form.host}:${form.port}`,
    password: password() !== "" ? password() : clearPassword() ? "" : editing ? null : "",
    sshSecret: sshSecret() !== "" ? sshSecret() : keepsSshSecret() ? null : "",
  });

  // Another server has another key.
  const setSshAddress = (key: "host" | "port", value: string | number) => {
    setForm("ssh", key, value as never);
    setForm("ssh", "hostKey", "");
  };

  const trust = (key: SSHHostKey) => {
    setForm("ssh", "hostKey", key.key);
    void runTest();
  };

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
      if (!(await saveConnection(input(), editing?.id))) return; // kept the open transactions
      toast(editing ? t().connectionDialog.updated : t().connectionDialog.saved, "success");
      props.onClose();
    } catch (err) {
      reportError(err);
    } finally {
      setSaving(false);
    }
  };

  // Its tabs go with it, and the SQL in them.
  // Open transactions are rolled back with them.
  const deletePrompt = () => {
    const queries = editing ? connectionTabs(editing.id).length : 0;
    const open = editing ? openTransactionCount(editing.id) : 0;
    if (open > 0) return t().connectionDialog.deleteWithTransactions(queries, open);
    return queries > 0 ? t().connectionDialog.deleteWithQueries(queries) : t().connectionDialog.confirmDelete;
  };

  const remove = async () => {
    if (!confirmDelete()) {
      setConfirmDelete(true);
      setTimeout(() => setConfirmDelete(false), 3000);
      return;
    }
    try {
      await deleteConnection(editing!.id);
      toast(t().connectionDialog.deleted);
      props.onClose();
    } catch (err) {
      reportError(err);
    }
  };

  return (
    <Dialog
      open
      title={editing ? t().connectionDialog.editTitle : t().connectionDialog.newTitle}
      width={560}
      onClose={props.onClose}
      footer={
        <>
          <Show when={editing}>
            <Button variant="danger" onClick={remove}>
              {confirmDelete() ? deletePrompt() : t().common.delete}
            </Button>
          </Show>
          <span class={styles.grow} />
          <Button onClick={runTest} disabled={testing()}>
            <Show when={testing()}>
              <Spinner />
            </Show>
            {t().connectionDialog.test}
          </Button>
          <Button variant="primary" type="submit" form="connection-form" disabled={saving()}>
            {t().common.save}
          </Button>
        </>
      }
    >
      <form id="connection-form" class={styles.grid} onSubmit={save}>
        <Field label={t().connectionDialog.type} style={{ "grid-column": "1 / -1" }}>
          <Segmented value={form.driver} options={drivers} onChange={changeDriver} />
        </Field>

        <Field label={t().connectionDialog.name} style={{ "grid-column": "1 / -1" }}>
          <TextInput
            value={form.name}
            placeholder={`${form.host}:${form.port}`}
            onInput={(e) => setForm("name", e.currentTarget.value)}
            autofocus
          />
        </Field>

        <Field label={t().connectionDialog.host}>
          <TextInput value={form.host} required onInput={(e) => setForm("host", e.currentTarget.value)} />
        </Field>
        <Field label={t().connectionDialog.port}>
          <TextInput
            type="number"
            min="1"
            max="65535"
            required
            value={form.port}
            onInput={(e) => setForm("port", e.currentTarget.valueAsNumber || 0)}
          />
        </Field>

        <Field label={t().connectionDialog.username}>
          <TextInput value={form.username} onInput={(e) => setForm("username", e.currentTarget.value)} />
        </Field>
        <Field
          label={t().connectionDialog.password}
          hint={
            editing?.hasPassword
              ? clearPassword()
                ? t().connectionDialog.passwordWillClear
                : t().connectionDialog.passwordKeep
              : undefined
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

        <Field
          label={t().connectionDialog.database}
          hint={form.driver === "postgres" ? t().connectionDialog.databaseHint : undefined}
        >
          <TextInput value={form.database} onInput={(e) => setForm("database", e.currentTarget.value)} />
        </Field>
        <Field label="TLS">
          <Select value={form.tls} onChange={(e) => setForm("tls", e.currentTarget.value as TLSMode)}>
            <For each={tlsModes()}>{(m) => <option value={m.value}>{m.label}</option>}</For>
          </Select>
        </Field>

        <div class={styles.options}>
          <Toggle checked={form.ssh.enabled} onChange={(v) => setForm("ssh", "enabled", v)}>
            {t().connectionDialog.ssh} <span class={styles.muted}>{t().connectionDialog.sshHint}</span>
          </Toggle>
        </div>

        <Show when={form.ssh.enabled}>
          <Field label={t().connectionDialog.sshHost}>
            <TextInput value={form.ssh.host} required onInput={(e) => setSshAddress("host", e.currentTarget.value)} />
          </Field>
          <Field label={t().connectionDialog.sshPort}>
            <TextInput
              type="number"
              min="1"
              max="65535"
              required
              value={form.ssh.port}
              onInput={(e) => setSshAddress("port", e.currentTarget.valueAsNumber || 0)}
            />
          </Field>

          <Field label={t().connectionDialog.sshUsername}>
            <TextInput
              value={form.ssh.username}
              required
              onInput={(e) => setForm("ssh", "username", e.currentTarget.value)}
            />
          </Field>
          <Field label={t().connectionDialog.sshAuth}>
            <Segmented value={form.ssh.auth} options={sshAuths()} onChange={(v) => setForm("ssh", "auth", v)} />
          </Field>

          <Switch>
            <Match when={form.ssh.auth === "password"}>
              <Field
                label={t().connectionDialog.sshPassword}
                hint={keepsSshSecret() ? t().connectionDialog.sshSecretKeep : undefined}
                style={{ "grid-column": "1 / -1" }}
              >
                <TextInput
                  type="password"
                  autocomplete="new-password"
                  value={sshSecret()}
                  placeholder={keepsSshSecret() ? "••••••••" : ""}
                  onInput={(e) => setSshSecret(e.currentTarget.value)}
                />
              </Field>
            </Match>
            <Match when={form.ssh.auth === "key"}>
              <Field label={t().connectionDialog.sshKeyPath}>
                <div class={styles.inline}>
                  {/* Chosen with the system's file chooser; typed only where there is none. */}
                  <TextInput
                    value={form.ssh.keyPath}
                    required
                    readOnly={!typeKeyPath()}
                    placeholder={typeKeyPath() ? "~/.ssh/id_ed25519" : t().connectionDialog.sshKeyNone}
                    title={form.ssh.keyPath}
                    onClick={() => !typeKeyPath() && chooseKey()}
                    onInput={(e) => setForm("ssh", "keyPath", e.currentTarget.value)}
                  />
                  <Button disabled={picking()} onClick={chooseKey}>
                    <Show when={picking()}>
                      <Spinner />
                    </Show>
                    {t().connectionDialog.sshKeyChoose}
                  </Button>
                </div>
              </Field>
              <Field
                label={t().connectionDialog.sshPassphrase}
                hint={keepsSshSecret() ? t().connectionDialog.sshSecretKeep : t().connectionDialog.sshPassphraseHint}
              >
                <TextInput
                  type="password"
                  autocomplete="new-password"
                  value={sshSecret()}
                  placeholder={keepsSshSecret() ? "••••••••" : ""}
                  onInput={(e) => setSshSecret(e.currentTarget.value)}
                />
              </Field>
            </Match>
            <Match when={form.ssh.auth === "agent"}>
              <p class={styles.note}>{t().connectionDialog.sshAgentHint}</p>
            </Match>
          </Switch>

          <p class={styles.note}>
            <Show when={form.ssh.hostKey} fallback={t().connectionDialog.sshHostKeyKnownHosts}>
              {t().connectionDialog.sshHostKeyTrusted(trustedFingerprint() ?? form.ssh.hostKey.split(/\s+/)[0])}{" "}
              <button type="button" class={styles.link} onClick={() => setForm("ssh", "hostKey", "")}>
                {t().connectionDialog.sshForgetHostKey}
              </button>
            </Show>
          </p>
        </Show>

        <Field label={t().connectionDialog.color} style={{ "grid-column": "1 / -1" }}>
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
            {t().connectionDialog.readOnly} <span class={styles.muted}>{t().connectionDialog.readOnlyHint}</span>
          </Toggle>
          <Show when={editing?.hasPassword && !password()}>
            <button type="button" class={styles.link} onClick={() => setClearPassword(!clearPassword())}>
              {clearPassword() ? t().connectionDialog.keepPassword : t().connectionDialog.clearPassword}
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
            <span>
              {result().ok ? t().connectionDialog.connected(result().serverVersion!) : result().error?.message}
              <Show when={result().sshHostKey}>
                {(key) => (
                  <>
                    {" "}
                    <button type="button" class={styles.link} onClick={() => trust(key())}>
                      {key().changed ? t().connectionDialog.sshTrustChanged : t().connectionDialog.sshTrust}
                    </button>
                  </>
                )}
              </Show>
            </span>
          </div>
        )}
      </Show>
    </Dialog>
  );
}
