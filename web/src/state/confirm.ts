import { createSignal } from "solid-js";

export interface ConfirmRequest {
  title: string;
  message: string;
  /** The label of the button that goes ahead. */
  confirm: string;
  /** The action cannot be undone: the button is styled as dangerous. */
  danger?: boolean;
}

const [pending, setPending] = createSignal<{ request: ConfirmRequest; resolve: (ok: boolean) => void }>();

export const confirmRequest = () => pending()?.request;

/** Asks the user to confirm in a dialog; resolves to whether they did. */
export function askConfirm(request: ConfirmRequest): Promise<boolean> {
  pending()?.resolve(false);
  return new Promise((resolve) => setPending({ request, resolve }));
}

export function answerConfirm(ok: boolean) {
  const current = pending();
  setPending(undefined);
  current?.resolve(ok);
}
