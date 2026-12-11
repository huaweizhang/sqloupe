import { createContext, createEffect, createSignal, onCleanup, Show, useContext, type JSX } from "solid-js";
import styles from "./ui.module.css";

const CloseMenu = createContext<() => void>(() => {});

interface MenuProps {
  /** Accessible name of the trigger button. */
  label: string;
  trigger: JSX.Element;
  /** Styles the trigger as an icon button, for a trigger that is just an icon. */
  icon?: boolean;
  children: JSX.Element;
}

/** A dropdown menu: closes on selection, outside click or Esc; arrow keys move between items. */
export function Menu(props: MenuProps) {
  const [open, setOpen] = createSignal(false);
  let root!: HTMLDivElement;
  let button!: HTMLButtonElement;
  let list: HTMLDivElement | undefined;

  const items = () => [...(list?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];
  const close = (refocus = false) => {
    setOpen(false);
    if (refocus) button.focus();
  };

  createEffect(() => {
    if (!open()) return;
    const onPointerDown = (e: PointerEvent) => root.contains(e.target as Node) || close();
    document.addEventListener("pointerdown", onPointerDown);
    onCleanup(() => document.removeEventListener("pointerdown", onPointerDown));
    queueMicrotask(() => items()[0]?.focus());
  });

  const onKeyDown = (e: KeyboardEvent) => {
    if (!open()) return;
    const all = items();
    const current = all.indexOf(document.activeElement as HTMLElement);
    const focus = (index: number) => all[(index + all.length) % all.length]?.focus();
    const keys: Record<string, () => void> = {
      Escape: () => close(true),
      ArrowDown: () => focus(current + 1),
      ArrowUp: () => focus(current - 1),
      Home: () => focus(0),
      End: () => focus(all.length - 1),
    };
    if (keys[e.key]) {
      e.preventDefault();
      keys[e.key]();
    }
  };

  return (
    <div ref={root} class={styles.menuRoot} onKeyDown={onKeyDown}>
      <button
        ref={button}
        type="button"
        class={props.icon ? styles.iconButton : `${styles.button} ${styles.ghost} ${styles.sm}`}
        aria-label={props.label}
        title={props.icon ? props.label : undefined}
        aria-haspopup="menu"
        aria-expanded={open()}
        onClick={() => setOpen(!open())}
      >
        {props.trigger}
      </button>
      <Show when={open()}>
        <div ref={list} role="menu" class={styles.menu}>
          <CloseMenu.Provider value={() => close(true)}>{props.children}</CloseMenu.Provider>
        </div>
      </Show>
    </div>
  );
}

export function MenuGroup(props: { label: string; children: JSX.Element }) {
  return (
    <div role="group" aria-label={props.label} class={styles.menuGroup}>
      <div class={styles.menuLabel}>{props.label}</div>
      {props.children}
    </div>
  );
}

export function MenuItem(props: { onSelect: () => void; hint?: string; children: JSX.Element }) {
  const close = useContext(CloseMenu);
  return (
    <button
      type="button"
      role="menuitem"
      class={styles.menuItem}
      onClick={() => {
        close();
        props.onSelect();
      }}
    >
      <span>{props.children}</span>
      <Show when={props.hint}>
        <span class={styles.menuHint}>{props.hint}</span>
      </Show>
    </button>
  );
}
