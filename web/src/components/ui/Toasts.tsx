import CircleCheck from "lucide-solid/icons/circle-check";
import CircleX from "lucide-solid/icons/circle-x";
import Info from "lucide-solid/icons/info";
import { For } from "solid-js";
import { Dynamic } from "solid-js/web";
import { dismissToast, toasts } from "../../state/toast";
import styles from "./ui.module.css";

const look = {
  error: { icon: CircleX, class: styles.toastError },
  success: { icon: CircleCheck, class: styles.toastSuccess },
  info: { icon: Info, class: styles.toastInfo },
};

export function Toasts() {
  return (
    <div class={styles.toasts} role="status" aria-live="polite">
      <For each={toasts()}>
        {(t) => (
          <div class={`${styles.toast} ${look[t.tone].class}`} onClick={() => dismissToast(t.id)}>
            <Dynamic component={look[t.tone].icon} />
            <span>{t.message}</span>
          </div>
        )}
      </For>
    </div>
  );
}
