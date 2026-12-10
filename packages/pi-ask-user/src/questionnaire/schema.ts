import { type Static, Type } from "typebox";

export const MAX_QUESTIONS = 6;
export const MAX_CHOICES = 6;
// Titles only label tabs and review rows, which shorten them; this bounds memory, not display.
export const MAX_TITLE_LENGTH = 120;
export const MAX_KEY_LENGTH = 32;
export const MAX_CUSTOM_ANSWER_LENGTH = 4_000;
export const MAX_NOTE_LENGTH = 2_000;

const AskUserChoiceSchema = Type.Object({
  value: Type.String({
    minLength: 1,
    maxLength: 64,
    description: "Returned when this choice is selected; unique within the question.",
  }),
  label: Type.String({
    minLength: 1,
    maxLength: 60,
    description: "Short label, ideally 1-5 words.",
  }),
  description: Type.String({
    minLength: 1,
    maxLength: 400,
    description: "Explains the choice and its trade-offs.",
  }),
  preview: Type.Optional(
    Type.String({
      maxLength: 4_000,
      description:
        "Optional markdown artifact to compare, such as code, a diagram, or configuration.",
    }),
  ),
});

const questionFields = {
  key: Type.String({
    minLength: 1,
    maxLength: MAX_KEY_LENGTH,
    description: "Stable ID that labels this question's answer.",
  }),
  title: Type.String({
    minLength: 1,
    maxLength: MAX_TITLE_LENGTH,
    description: "Tab title, ideally 1-2 words.",
  }),
  prompt: Type.String({
    minLength: 1,
    maxLength: 500,
    description: "The complete question shown to the user.",
  }),
};

const choices = Type.Array(AskUserChoiceSchema, {
  minItems: 2,
  maxItems: MAX_CHOICES,
  description: "For single and multiple mode only; a custom-answer option is added automatically.",
});

export const AskUserChoiceQuestionSchema = Type.Object({
  ...questionFields,
  mode: Type.Enum(["single", "multiple"] as const, {
    description: "Whether the user chooses one choice or any number of choices.",
  }),
  choices,
});

const AskUserTextQuestionSchema = Type.Object(
  {
    ...questionFields,
    mode: Type.Enum(["text"] as const, {
      description: "A required free-text answer. Omit choices.",
    }),
  },
  { additionalProperties: false },
);

const AskUserQuestionSchema = Type.Union([AskUserChoiceQuestionSchema, AskUserTextQuestionSchema]);

const questionListOptions = {
  minItems: 1,
  maxItems: MAX_QUESTIONS,
  description: "Shown together as one questionnaire.",
};

export const AskUserParameters = Type.Object({
  questions: Type.Array(AskUserQuestionSchema, questionListOptions),
  askedBy: Type.Optional(
    Type.String({
      maxLength: MAX_TITLE_LENGTH,
      description:
        "ID or name of the agent whose question you are relaying, such as a subagent; omit for your own questions. Shown to the user with the questions.",
    }),
  ),
});

// Some providers reject anyOf under array items. Advertise one shape and validate the
// mode-specific requirements locally with the union above.
const AskUserToolQuestionSchema = Type.Object({
  ...questionFields,
  mode: Type.Enum(["single", "multiple", "text"] as const, {
    description:
      "single: choose one; multiple: choose any; text: free-text answer without choices.",
  }),
  choices: Type.Optional(choices),
});

export const AskUserToolParameters = Type.Object({
  ...AskUserParameters.properties,
  questions: Type.Array(AskUserToolQuestionSchema, questionListOptions),
});

export const MAX_WORK_DESCRIPTION_LENGTH = 500;

// Nonblank text is checked at admission: providers such as llama.cpp reject `pattern`.
const WorkDescription = Type.String({ minLength: 1, maxLength: MAX_WORK_DESCRIPTION_LENGTH });

export const AskUserAsyncParameters = Type.Object({
  ...AskUserParameters.properties,
  independentWork: Type.String({
    ...WorkDescription,
    description: "Specific work you can safely do without these answers.",
  }),
  blockedWork: Type.String({
    ...WorkDescription,
    description: "Specific decisions or work that must wait for these answers.",
  }),
});

export const AskUserAsyncToolParameters = Type.Object({
  ...AskUserAsyncParameters.properties,
  ...AskUserToolParameters.properties,
});

export const ASYNC_CONTROL_ACTIONS = ["status", "await", "cancel"] as const;

export const AskUserAsyncControlParameters = Type.Object({
  action: Type.Enum(ASYNC_CONTROL_ACTIONS),
  requestId: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: 100,
      description:
        "Required for await and cancel; omit with status to list every retained request without answers.",
    }),
  ),
});

export type AskUserAsyncRequest = Static<typeof AskUserAsyncParameters>;
export type AskUserAsyncControl = Static<typeof AskUserAsyncControlParameters>;

export type AskUserChoice = Static<typeof AskUserChoiceSchema>;
export type AskUserChoiceQuestion = Static<typeof AskUserChoiceQuestionSchema>;
export type AskUserQuestion = Static<typeof AskUserQuestionSchema>;
export type AskUserRequest = Static<typeof AskUserParameters>;
