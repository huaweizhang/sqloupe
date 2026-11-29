import Copy from "lucide-solid/icons/copy";
import { createMemo } from "solid-js";
import type { Cell, Column } from "../../api/types";
import { formatCount } from "../../lib/format";
import { toast } from "../../state/toast";
import { Button } from "../ui/Button";
import { Dialog } from "../ui/Dialog";
import { t } from "../../i18n";
import styles from "./ValueViewer.module.css";

interface ValueViewerProps {
  /** The cell to show; the viewer is closed while this is undefined. */
  cell: { column: Column; value: Cell } | undefined;
  onClose: () => void;
}

/** Shows one cell in full; JSON is pretty-printed. */
export function ValueViewer(props: ValueViewerProps) {
  const column = () => props.cell?.column;
  const value = () => props.cell?.value ?? null;

  const text = createMemo(() => {
    const v = value();
    if (v === null) return "NULL";
    if (column()?.kind !== "json") return v;
    try {
      return JSON.stringify(JSON.parse(v), null, 2);
    } catch {
      return v;
    }
  });

  const copy = async () => {
    await navigator.clipboard.writeText(value() ?? "");
    toast(t().common.copied, "success");
  };

  return (
    <Dialog
      open={props.cell !== undefined}
      title={column()?.name ?? ""}
      width={720}
      onClose={props.onClose}
      footer={
        <>
          <span class={styles.meta}>
            {column()?.type} · {value() === null ? "NULL" : t().results.characters(formatCount(value()!.length))}
          </span>
          <Button variant="primary" onClick={copy}>
            <Copy /> {t().common.copy}
          </Button>
        </>
      }
    >
      <pre class={styles.value} classList={{ [styles.null]: value() === null }}>
        {text()}
      </pre>
    </Dialog>
  );
}
