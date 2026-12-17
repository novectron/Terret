import { useState } from "react";
import { ChatError } from "../ui/ChatError.tsx";
import { Button, Sheet, SheetActions } from "../ui/primitives.tsx";
import type { useExternalEditor } from "./use-external-editor.ts";

export function ExternalEditReview({ external }: { external: ReturnType<typeof useExternalEditor> }) {
  const [reviewEditor, setReviewEditor] = useState(false);
  return <>
    {external.edit?.status === "editing" && <div className="composer-warning" role="status">Save and close the draft in your editor to bring it back.</div>}
    {external.edit?.status === "error" && <ChatError>{external.edit.message}</ChatError>}
    {external.edit?.status === "conflict" && <>
      <div className="composer-warning"><Button onClick={() => setReviewEditor(true)}>
        Review external edits
      </Button></div>
      {reviewEditor && <Sheet title="Review external edits" onClose={() => setReviewEditor(false)}>
        <p className="sheet-text">The draft changed while the editor was open.</p>
        <pre className="composer-editor-preview selectable">{external.edit.receipt.text}</pre>
        {external.edit.message && <p role="alert">{external.edit.message}</p>}
        <SheetActions>
          <Button variant="gray" onClick={() => { setReviewEditor(false); external.dismiss(); }}>Keep current draft</Button>
          <Button variant="filled" onClick={() => {
            if (external.edit?.status !== "conflict") return;
            setReviewEditor(false);
            void external.accept();
          }}>Use editor text</Button>
        </SheetActions>
      </Sheet>}
    </>}
  </>;
}
