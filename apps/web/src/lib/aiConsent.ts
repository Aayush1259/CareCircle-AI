/** The user's AI choice, kept in this browser. The server refuses AI requests without a "yes". */
export type AiChoice = "yes" | "no";
const storageKey = "carecircle_ai_consent";
type Ask = (answer: (choice: AiChoice) => void) => void;

let openDialog: Ask | undefined;
let pending: Promise<AiChoice> | undefined;

export const getAiChoice = (): AiChoice | null => {
  const saved = window.localStorage.getItem(storageKey);
  return saved === "yes" || saved === "no" ? saved : null;
};
export const setAiChoice = (choice: AiChoice) => window.localStorage.setItem(storageKey, choice);
export const clearAiChoice = () => window.localStorage.removeItem(storageKey);

/** The dialog registers itself here. */
export const registerAiDialog = (ask: Ask) => {
  openDialog = ask;
  return () => {
    openDialog = undefined;
  };
};

/** Several requests can need an answer at once. They all share one dialog. */
export const askAiChoice = (): Promise<AiChoice> => {
  pending ??= new Promise<AiChoice>((resolve) => {
    if (openDialog) openDialog(resolve);
    else resolve("no");
  }).then((choice) => {
    setAiChoice(choice);
    pending = undefined;
    return choice;
  });
  return pending;
};
