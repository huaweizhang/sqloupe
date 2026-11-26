import { For, Show, splitProps, type JSX } from "solid-js";
import styles from "./ui.module.css";

export function Field(props: { label: string; hint?: string; style?: JSX.CSSProperties; children: JSX.Element }) {
  return (
    <label class={styles.field} style={props.style}>
      <span class={styles.label}>{props.label}</span>
      {props.children}
      <Show when={props.hint}>
        <span class={styles.hint}>{props.hint}</span>
      </Show>
    </label>
  );
}

export function TextInput(props: JSX.InputHTMLAttributes<HTMLInputElement>) {
  const [own, rest] = splitProps(props, ["class"]);
  return <input spellcheck={false} autocomplete="off" {...rest} class={`${styles.input} ${own.class ?? ""}`} />;
}

export function Select(props: JSX.SelectHTMLAttributes<HTMLSelectElement>) {
  const [own, rest] = splitProps(props, ["class"]);
  return <select {...rest} class={`${styles.input} ${own.class ?? ""}`} />;
}

interface SegmentedProps<T extends string> {
  value: T;
  options: readonly { value: T; label: string }[];
  onChange: (value: T) => void;
}

export function Segmented<T extends string>(props: SegmentedProps<T>) {
  return (
    <div class={styles.segmented} role="radiogroup">
      <For each={props.options}>
        {(option) => (
          <button
            type="button"
            role="radio"
            aria-checked={props.value === option.value}
            class={`${styles.segment} ${props.value === option.value ? styles.segmentActive : ""}`}
            onClick={() => props.onChange(option.value)}
          >
            {option.label}
          </button>
        )}
      </For>
    </div>
  );
}

export function Toggle(props: { checked: boolean; onChange: (checked: boolean) => void; children: JSX.Element }) {
  return (
    <label class={styles.toggle}>
      <input type="checkbox" checked={props.checked} onChange={(e) => props.onChange(e.currentTarget.checked)} />
      <span class={styles.toggleTrack} />
      <span>{props.children}</span>
    </label>
  );
}
