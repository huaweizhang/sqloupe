import LoaderCircle from "lucide-solid/icons/loader-circle";
import { splitProps, type JSX } from "solid-js";
import styles from "./ui.module.css";

type ButtonProps = JSX.ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: "primary" | "secondary" | "ghost" | "danger";
  size?: "sm" | "md";
};

export function Button(props: ButtonProps) {
  const [own, rest] = splitProps(props, ["variant", "size", "class"]);
  return (
    <button
      type="button"
      {...rest}
      class={[styles.button, styles[own.variant ?? "secondary"], own.size === "sm" && styles.sm, own.class]
        .filter(Boolean)
        .join(" ")}
    />
  );
}

type IconButtonProps = JSX.ButtonHTMLAttributes<HTMLButtonElement> & {
  /** Required: icon-only buttons need an accessible name. */
  title: string;
};

export function IconButton(props: IconButtonProps) {
  const [own, rest] = splitProps(props, ["class"]);
  return <button type="button" aria-label={props.title} {...rest} class={`${styles.iconButton} ${own.class ?? ""}`} />;
}

export function Spinner() {
  return <LoaderCircle class={styles.spinner} />;
}
