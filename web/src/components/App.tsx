import { createEffect, onCleanup, onMount, Show } from "solid-js";
import { activeTab, flushPendingSaves, init, state } from "../state/app";
import { reportError } from "../state/toast";
import { ConnectionDialog } from "./dialogs/ConnectionDialog";
import { SettingsDialog } from "./dialogs/SettingsDialog";
import { Sidebar } from "./sidebar/Sidebar";
import { TabBar } from "./tabs/TabBar";
import { Toasts } from "./ui/Toasts";
import { Workspace } from "./workspace/Workspace";
import styles from "./App.module.css";

export function App() {
  onMount(() => {
    init().catch(reportError);
    window.addEventListener("pagehide", flushPendingSaves);
  });
  onCleanup(() => window.removeEventListener("pagehide", flushPendingSaves));

  useTheme();

  return (
    <div class={styles.app}>
      <Sidebar />
      <main class={styles.main}>
        <TabBar />
        <Show when={activeTab()}>{(tab) => <Workspace tab={tab()} />}</Show>
      </main>
      <ConnectionDialog />
      <SettingsDialog />
      <Toasts />
    </div>
  );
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
