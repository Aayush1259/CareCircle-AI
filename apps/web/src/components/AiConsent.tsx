import { useEffect, useState } from "react";
import { type AiChoice, getAiChoice, registerAiDialog, setAiChoice } from "../lib/aiConsent";
import { Button, Card, Modal } from "./ui";

const Details = () => (
  <ul className="list-disc space-y-2 pl-5 text-sm text-textSecondary">
    <li>
      <strong className="text-textPrimary">Sent to OpenAI:</strong> your question or document text, and the conditions, medications and
      notes needed to answer it.
    </li>
    <li>
      <strong className="text-textPrimary">Removed first:</strong> the patient's and main doctor's names, birth date, insurance number,
      phone numbers and emails. Other names you type may still be sent.
    </li>
    <li>
      <strong className="text-textPrimary">Limits:</strong> AI answers can be wrong. They never replace a doctor. In an emergency, call 911.
    </li>
  </ul>
);

export const AiConsentDialog = () => {
  const [answer, setAnswer] = useState<((choice: AiChoice) => void) | null>(null);
  useEffect(() => registerAiDialog((resolve) => setAnswer(() => resolve)), []);
  const choose = (choice: AiChoice) => {
    answer?.(choice);
    setAnswer(null);
  };
  return (
    <Modal onTop title="Use AI features?" open={Boolean(answer)} onClose={() => choose("no")}>
      <div className="space-y-5">
        <Details />
        <div className="flex flex-wrap gap-3">
          <Button onClick={() => choose("yes")}>Yes, use AI</Button>
          <Button variant="ghost" onClick={() => choose("no")}>No, keep AI off</Button>
        </div>
        <p className="text-xs text-textSecondary">You can change this at any time under Settings. Everything else works without AI.</p>
      </div>
    </Modal>
  );
};

export const AiPrivacyCard = () => {
  const [choice, setChoice] = useState(getAiChoice);
  const change = (next: AiChoice) => {
    setAiChoice(next);
    setChoice(next);
  };
  return (
    <Card>
      <h2 className="text-lg font-bold text-textPrimary">AI and privacy</h2>
      <p className="mb-4 mt-1 text-sm text-textSecondary" aria-live="polite">
        AI features are {choice === "yes" ? "on" : choice === "no" ? "off" : "not set. CareCircle will ask before the first use"}.
      </p>
      <Details />
      <div className="mt-5">
        <Button variant={choice === "yes" ? "ghost" : "primary"} onClick={() => change(choice === "yes" ? "no" : "yes")}>
          {choice === "yes" ? "Turn AI off" : "Turn AI on"}
        </Button>
      </div>
    </Card>
  );
};
