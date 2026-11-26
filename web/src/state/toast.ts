import { createSignal } from "solid-js";

export type ToastTone = "info" | "success" | "error";

export interface Toast {
  id: number;
  message: string;
  tone: ToastTone;
}

const [toasts, setToasts] = createSignal<Toast[]>([]);
let nextId = 1;

export { toasts };

export function toast(message: string, tone: ToastTone = "info") {
  const id = nextId++;
  setToasts((list) => [...list, { id, message, tone }]);
  setTimeout(() => dismissToast(id), tone === "error" ? 6000 : 3000);
}

export function dismissToast(id: number) {
  setToasts((list) => list.filter((t) => t.id !== id));
}

export function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** For failures of the app itself (not SQL errors, which the results panel shows). */
export function reportError(e: unknown) {
  toast(errorMessage(e), "error");
}
