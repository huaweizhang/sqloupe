import { createEffect, onCleanup, onMount, Show } from "solid-js";
import Plus from "lucide-solid/icons/plus";
import { activeTab, flushPendingSaves, init, selectedConnection, state } from "../state/app";
import { reportError } from "../state/toast";
import { ConfirmDialog } from "./dialogs/ConfirmDialog";
import { ConnectionDialog } from "./dialogs/ConnectionDialog";
import { SettingsDialog } from "./dialogs/SettingsDialog";
import { Sidebar } from "./sidebar/Sidebar";
import { TabBar } from "./tabs/TabBar";
import { setEditingConnection } from "../state/ui";
import { Button } from "./ui/Button";
import { Toasts } from "./ui/Toasts";
import { Workspace } from "./workspace/Workspace";
import { t } from "../i18n";
import styles from "./App.module.css";

export function App() {
  onMount(() => {
    init().catch(reportError);
    window.addEventListener("pagehide", flushPendingSaves);
    window.addEventListener("dragover", refuseFileDrop);
    window.addEventListener("drop", refuseFileDrop);
  });
  onCleanup(() => {
    window.removeEventListener("pagehide", flushPendingSaves);
    window.removeEventListener("dragover", refuseFileDrop);
    window.removeEventListener("drop", refuseFileDrop);
  });

  useTheme();

  return (
    <div class={styles.app}>
      <Sidebar />
      <main class={styles.main}>
        <Show when={selectedConnection()} fallback={<NoConnection />}>
          {(connection) => (
            <>
              <TabBar />
              <Show when={activeTab()}>{(tab) => <Workspace tab={tab()} connection={connection()} />}</Show>
            </>
          )}
        </Show>
      </main>
      <ConnectionDialog />
      <SettingsDialog />
      <ConfirmDialog />
      <Toasts />
    </div>
  );
}

function NoConnection() {
  return (
    <div class={styles.empty}>
      <Show when={state.ready}>
        <p>{t().app.noConnection}</p>
        <Button variant="primary" onClick={() => setEditingConnection(null)}>
          <Plus /> {t().app.newConnection}
        </Button>
      </Show>
    </div>
  );
}

/**
 * Files are accepted only by the editor. Dropped anywhere else, the browser
 * would open the file in place of the app.
 */
function refuseFileDrop(event: DragEvent) {
  if (event.defaultPrevented || !event.dataTransfer?.types.includes("Files")) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = "none";
}

/** Applies the theme setting, following the OS when it is "system". */
function useTheme() {
  const media = window.matchMedia("(prefers-color-scheme: dark)");
  const apply = () => {
    const theme = state.settings.theme;
    document.documentElement.dataset.theme = theme === "system" ? (media.matches ? "dark" : "light") : theme;
  };
  createEffect(apply);
  media.addEventListener("change", apply);
  onCleanup(() => media.removeEventListener("change", apply));
}
