import Monitor from "lucide-solid/icons/monitor";
import Moon from "lucide-solid/icons/moon";
import Settings from "lucide-solid/icons/settings";
import Sun from "lucide-solid/icons/sun";
import { Match, Switch } from "solid-js";
import { Dynamic } from "solid-js/web";
import type { Theme } from "../../api/types";
import { saveSettings, state } from "../../state/app";
import { reportError } from "../../state/toast";
import { setSettingsOpen, setSidebarView, sidebarView } from "../../state/ui";
import { IconButton } from "../ui/Button";
import { Segmented } from "../ui/Form";
import { ConnectionList } from "./ConnectionList";
import { HistoryList } from "./HistoryList";
import styles from "./Sidebar.module.css";

const themes: Record<Theme, { next: Theme; icon: typeof Sun; label: string }> = {
  system: { next: "light", icon: Monitor, label: "主题：跟随系统" },
  light: { next: "dark", icon: Sun, label: "主题：浅色" },
  dark: { next: "system", icon: Moon, label: "主题：深色" },
};

export function Sidebar() {
  const theme = () => themes[state.settings.theme];
  const cycleTheme = () => saveSettings({ ...state.settings, theme: theme().next }).catch(reportError);

  return (
    <aside class={styles.sidebar}>
      <div class={styles.brand}>
        <img src="/favicon.svg" alt="" width="20" height="20" />
        <span>db-web</span>
      </div>

      <div class={styles.switcher}>
        <Segmented
          value={sidebarView()}
          onChange={setSidebarView}
          options={[
            { value: "connections", label: "连接" },
            { value: "history", label: "历史" },
          ]}
        />
      </div>

      <div class={styles.content}>
        <Switch>
          <Match when={sidebarView() === "connections"}>
            <ConnectionList />
          </Match>
          <Match when={sidebarView() === "history"}>
            <HistoryList />
          </Match>
        </Switch>
      </div>

      <footer class={styles.footer}>
        <IconButton title={theme().label} onClick={cycleTheme}>
          <Dynamic component={theme().icon} />
        </IconButton>
        <IconButton title="设置" onClick={() => setSettingsOpen(true)}>
          <Settings />
        </IconButton>
      </footer>
    </aside>
  );
}
