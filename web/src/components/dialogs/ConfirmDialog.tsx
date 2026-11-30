import { answerConfirm, confirmRequest } from "../../state/confirm";
import { Button } from "../ui/Button";
import { Dialog } from "../ui/Dialog";
import { t } from "../../i18n";

/** The dialog behind askConfirm(). */
export function ConfirmDialog() {
  const request = () => confirmRequest();
  return (
    <Dialog
      open={!!request()}
      title={request()?.title ?? ""}
      width={420}
      onClose={() => answerConfirm(false)}
      footer={
        <>
          <Button onClick={() => answerConfirm(false)}>{t().common.cancel}</Button>
          <Button variant={request()?.danger ? "danger" : "primary"} onClick={() => answerConfirm(true)}>
            {request()?.confirm}
          </Button>
        </>
      }
    >
      <p>{request()?.message}</p>
    </Dialog>
  );
}
