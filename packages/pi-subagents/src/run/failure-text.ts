import * as Predicate from "effect/Predicate";

/**
 * Failure text whose model copy adds an agent procedure the user's view never draws. `message` is exactly what the model reads; `userMessage` is the same
 * account without the procedure.
 */
export type GuidedText = Readonly<{ message: string; userMessage: string }>;

/** Plain text, which both readers read alike, as guided text. */
export const guidedText = (text: string | GuidedText): GuidedText => (Predicate.isString(text) ? { message: text, userMessage: text } : text);

/** An error's text: the model's copy, and the user's where it differs. */
type FailureText = Readonly<{ message: string; userMessage?: string | undefined }>;

/** `text`, followed in the model's copy only by `guidance`: a sentence after a space by default, or a line or paragraph of its own. */
export const withGuidance = (text: string | GuidedText, guidance: string, separator: " " | "\n" | "\n\n" = " "): GuidedText => {
  const { message, userMessage } = guidedText(text);
  return { message: `${message}${separator}${guidance}`, userMessage };
};

/** A `clause` ending in the model's copy with `; guidance` and in the user's with a period. */
export const withGuidanceClause = (clause: string, guidance: string): GuidedText => ({ message: `${clause}; ${guidance}`, userMessage: `${clause}.` });

/** Appends `tail`, such as a cause, to both copies. */
export const appendShared = (text: string | GuidedText, tail: string): GuidedText => {
  const { message, userMessage } = guidedText(text);
  return { message: `${message}${tail}`, userMessage: `${userMessage}${tail}` };
};

/** `text`, then the error that caused it in parentheses, each copy with the cause's own copy. */
export const withCause = (text: string | GuidedText, cause: FailureText): GuidedText => {
  const { message, userMessage } = guidedText(text);
  return { message: `${message} (${cause.message})`, userMessage: `${userMessage} (${cause.userMessage ?? cause.message})` };
};

/** What the user reads for a failure: its message without the agent procedure it carries. */
export const userFailureText = (failure: FailureText): string => failure.userMessage ?? failure.message;

/** Both copies of an error's text, so a wrapper can extend them. */
export const errorText = (error: FailureText): GuidedText => ({ message: error.message, userMessage: userFailureText(error) });

/** An error's text fields; the user copy is kept only where it differs. */
export const failureFields = (text: string | GuidedText): { readonly message: string; readonly userMessage?: string } => {
  const { message, userMessage } = guidedText(text);
  return userMessage === message ? { message } : { message, userMessage };
};
