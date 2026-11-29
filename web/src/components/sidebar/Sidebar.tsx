import Monitor from "lucide-solid/icons/monitor";
import Moon from "lucide-solid/icons/moon";
import Settings from "lucide-solid/icons/settings";
import Sun from "lucide-solid/icons/sun";
import { Dynamic } from "solid-js/web";
import type { Theme } from "../../api/types";
import { saveSettings, state } from "../../state/app";
import { reportError } from "../../state/toast";
import { setSettingsOpen } from "../../state/ui";
import { IconButton } from "../ui/Button";
import { ConnectionList } from "./ConnectionList";
import { t } from "../../i18n";
import styles from "./Sidebar.module.css";

const themes: Record<Theme, { next: Theme; icon: typeof Sun }> = {
  system: { next: "light", icon: Monitor },
  light: { next: "dark", icon: Sun },
  dark: { next: "system", icon: Moon },
};

export function Sidebar() {
  const theme = () => themes[state.settings.theme];
  const cycleTheme = () => saveSettings({ ...state.settings, theme: theme().next }).catch(reportError);

  return (
    <aside class={styles.sidebar}>
      <div class={styles.brand}>
        <img src="/favicon.svg" alt="" width="20" height="20" />
        <span>sqloupe</span>
      </div>

      <div class={styles.content}>
        <ConnectionList />
      </div>

      <footer class={styles.footer}>
        <IconButton title={t().theme.current(t().theme[state.settings.theme])} onClick={cycleTheme}>
          <Dynamic component={theme().icon} />
        </IconButton>
        <IconButton title={t().common.settings} onClick={() => setSettingsOpen(true)}>
          <Settings />
        </IconButton>
      </footer>
    </aside>
  );
}
