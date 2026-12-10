// Pi drops repeated guideline strings, so rules shared by several questionnaire tools cost one
// copy per turn while each tool still carries them when the others are inactive.

const ASK_WHEN_GUIDELINE =
  "Ask the user only when proceeding would commit to a preference, requirement, or trade-off you can't infer and can't cheaply reverse; batch related decisions into one questionnaire.";

const RECOMMENDED_CHOICE_GUIDELINE =
  "When a questionnaire offers alternatives and one choice is the main agent's recommendation, place it first, append (Recommended) to its label, and explain why in its description; do not force a recommendation for preference-only choices.";

const RELAY_GUIDELINE =
  "When another agent, such as a subagent, asks you something only the user can decide, put it to the user with ask_user, naming that agent's ID in askedBy, then pass the answer on to it. Don't decide for the user.";

const CREDENTIAL_GUIDELINE =
  "Never ask the user for passwords, API keys, tokens, or other credentials in a questionnaire: answers are stored in session history and sent to the model.";

// Scripts can admit an async questionnaire but can't call ask_user or await one: Pi and the
// await boundary enforce that, so only what a script can't infer from its result remains.
export const SCRIPT_GUIDELINE =
  "A rejected or cancelled codemode script doesn't undo a questionnaire it admitted, so don't ask again blindly.";

export const QUESTIONNAIRE_GUIDELINES = [
  ASK_WHEN_GUIDELINE,
  RECOMMENDED_CHOICE_GUIDELINE,
  RELAY_GUIDELINE,
  CREDENTIAL_GUIDELINE,
] as const;
