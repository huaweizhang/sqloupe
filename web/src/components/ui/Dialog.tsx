import X from "lucide-solid/icons/x";
import { createEffect, Show, type JSX } from "solid-js";
import { IconButton } from "./Button";
import { t } from "../../i18n";
import styles from "./ui.module.css";

interface DialogProps {
  open: boolean;
  title: string;
  onClose: () => void;
  width?: number;
  footer?: JSX.Element;
  children: JSX.Element;
}

/** A modal built on the native <dialog>: focus trapping and Esc come for free. */
export function Dialog(props: DialogProps) {
  let el!: HTMLDialogElement;

  createEffect(() => {
    if (props.open && !el.open) el.showModal();
    if (!props.open && el.open) el.close();
  });

  return (
    <dialog
      ref={el}
      class={styles.dialog}
      style={{ "--dialog-width": `${props.width ?? 480}px` }}
      onCancel={(e) => {
        e.preventDefault();
        props.onClose();
      }}
      onClick={(e) => e.target === el && props.onClose()}
    >
      <Show when={props.open}>
        <header class={styles.dialogHeader}>
          <h2 class={styles.dialogTitle}>{props.title}</h2>
          <IconButton title={t().common.close} onClick={props.onClose}>
            <X />
          </IconButton>
        </header>
        <div class={styles.dialogBody}>{props.children}</div>
        <Show when={props.footer}>
          <footer class={styles.dialogFooter}>{props.footer}</footer>
        </Show>
      </Show>
    </dialog>
  );
}
