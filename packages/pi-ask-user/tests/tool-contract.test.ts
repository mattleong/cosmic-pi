import { describe, expect, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Fn from "effect/Function";
import * as JsonSchema from "effect/JsonSchema";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaRepresentation from "effect/SchemaRepresentation";
import * as Str from "effect/String";
import { captureRegistrations, issueMessageStyleProblems } from "pi-code-previews/testing";
import { findOrUndefined } from "pi-cosmic-core/array";
import { extensionContextFixture, toolSchemaPortabilityProblems } from "pi-cosmic-core/testing";
import { checkToolArguments } from "pi-cosmic-core/tool-arguments";
import type { AsyncQuestionnaireSnapshot } from "../src/questionnaire/async-model.ts";
import {
  formatAskUserOutcome,
  formatAsyncAdmission,
  formatAsyncSnapshot,
} from "../src/questionnaire/format.ts";
import type { AskUserOutcome } from "../src/questionnaire/model.ts";
import type { AskUserRequest, AskUserAsyncControl } from "../src/questionnaire/schema.ts";
import { registerAskUserTool } from "../src/tools/ask-user.ts";
import { registerAsyncAskUserTools } from "../src/tools/ask-user-async.ts";
import { QuestionnaireContractSchema } from "../src/tools/contract-schema.ts";
import { asyncRequest, cancelled, defaultQuestion } from "./support/questionnaire.ts";

const envelope = { contract: "pi-ask-user/questionnaire", version: 1 };
const snapshot = (
  overrides: Partial<AsyncQuestionnaireSnapshot> = {},
): AsyncQuestionnaireSnapshot => ({
  requestId: "ask-1",
  deliveryId: "ask-1-answer",
  status: "pending",
  presentation: "open",
  independentWork: "Inspect existing code",
  blockedWork: "Choose the implementation",
  delivery: "pending",
  ...overrides,
});
const textOutcome: AskUserOutcome = {
  outcome: "submitted",
  answers: [{ key: "wording", kind: "text", text: "Keep this wording", note: "Do not paraphrase" }],
};
interface Callbacks {
  ask: Parameters<typeof registerAskUserTool>[1];
  start: Parameters<typeof registerAsyncAskUserTools>[1];
  control: Parameters<typeof registerAsyncAskUserTools>[2];
}
const registered = (callbacks: Partial<Callbacks> = {}) =>
  captureRegistrations((pi) => {
    registerAskUserTool(pi, callbacks.ask ?? (() => Promise.resolve(cancelled)));
    registerAsyncAskUserTools(
      pi,
      callbacks.start ?? (() => Promise.resolve(snapshot())),
      callbacks.control ?? (() => Promise.resolve({ requests: [] })),
    );
  }).tools;
const ctx = extensionContextFixture({ cwd: "/project" });
const decode = Schema.decodeUnknownSync(Schema.toCodecJson(QuestionnaireContractSchema), {
  onExcessProperty: "error",
});
const registeredTool = (tools: ReturnType<typeof registered>, name: string) =>
  Option.getOrThrow(Arr.findFirst(tools, (entry) => entry.name === name));
const execute = (
  tools: ReturnType<typeof registered>,
  name: string,
  input: AskUserRequest | AskUserAsyncControl = asyncRequest,
  signal?: AbortSignal,
) => registeredTool(tools, name).execute("call", input, signal, undefined, ctx);
const call = (...args: Parameters<typeof execute>) => Effect.promise(() => execute(...args));
const declaredAccepts = (
  tool: ReturnType<typeof registered>[number],
  value: Schema.Json | undefined,
) =>
  Schema.is(
    SchemaRepresentation.fromJsonSchemaDocument(
      JsonSchema.fromSchemaDraft2020_12({ ...tool.outputSchema }),
    ),
  )(value);

const outcomes: AskUserOutcome[] = [
  cancelled,
  {
    outcome: "submitted",
    answers: [
      { key: "single", kind: "choices", values: ["safe"], labels: ["Safe"] },
      { key: "multiple", kind: "choices", values: ["a", "b"], labels: ["A", "B"], note: "Both" },
      { key: "custom", kind: "custom", text: "Another choice", note: "Because" },
      ...textOutcome.answers,
    ],
  },
  // Decision strings stay lossless: limits, controls, and credential-like wording.
  {
    outcome: "submitted",
    answers: [
      {
        key: "token=literal",
        kind: "choices",
        values: ["api_key=literal\u001b[0m"],
        labels: ["Bearer literal"],
        note: Fn.pipe("n", Str.repeat(2000)),
      },
      {
        key: "text",
        kind: "text",
        text: Fn.pipe("\u001b[31mBearer literal\n", Str.padEnd(4000, "x")),
      },
      { key: "custom", kind: "custom", text: "  password=literal\nkeep whitespace  " },
    ],
  },
];

describe("registered questionnaire parameters", () => {
  it("declare only provider-portable schema keywords", () => {
    const tools = registered();
    expect(tools.length).toBe(3);
    for (const tool of tools) expect(toolSchemaPortabilityProblems(tool.parameters)).toEqual([]);
  });

  it.each(["ask_user", "ask_user_async"])(
    "%s advertises a single question shape instead of a union inside array items",
    (name) => {
      const tool = Option.getOrThrow(Arr.findFirst(registered(), (entry) => entry.name === name));
      expect(tool.parameters).toHaveProperty("properties.questions.items.type", "object");
      expect(tool.parameters).not.toHaveProperty("properties.questions.items.anyOf");
    },
  );
});

const preparer = (name: string) => {
  const prepareArguments = findOrUndefined(
    registered(),
    (tool) => tool.name === name,
  )?.prepareArguments;
  if (prepareArguments === undefined) throw new Error(`${name} has no argument preparation`);
  return prepareArguments;
};
const issueLines = (name: string, args: Schema.Json): ReadonlyArray<string> => {
  try {
    preparer(name)(args);
    return [];
  } catch (thrown) {
    const message = thrown instanceof Error ? thrown.message : "";
    expect(message).toMatch(/\[invalid_arguments\]/u);
    return Arr.filter(Str.split(message, "\n"), Str.startsWith("- "));
  }
};
const textQuestion = { key: "wording", title: "Wording", prompt: "What wording?", mode: "text" };

describe("registered questionnaire arguments", () => {
  it("ignores empty choices on text questions and blank optional previews", () => {
    for (const choices of [[], null]) {
      expect(preparer("ask_user")({ questions: [{ ...textQuestion, choices }] })).toEqual({
        questions: [textQuestion],
      });
      expect(
        preparer("ask_user_async")({ ...asyncRequest, questions: [{ ...textQuestion, choices }] }),
      ).toEqual({ ...asyncRequest, questions: [textQuestion] });
    }
    const [first, second] = defaultQuestion.choices;
    expect(
      preparer("ask_user")({
        questions: [{ ...defaultQuestion, choices: [{ ...first, preview: " " }, second] }],
      }),
    ).toEqual({ questions: [defaultQuestion] });
    expect(preparer("ask_user_async_control")({ action: "status", requestId: null })).toEqual({
      action: "status",
    });
  });

  it.each(["ask_user", "ask_user_async"])(
    "%s prepares mixed modes that pass Pi's validation of the advertised schema",
    (name) => {
      const tool = Option.getOrThrow(Arr.findFirst(registered(), (entry) => entry.name === name));
      const questions = [
        textQuestion,
        defaultQuestion,
        { ...defaultQuestion, key: "many", mode: "multiple" },
      ];
      const request = name === "ask_user" ? { questions } : { ...asyncRequest, questions };
      const prepared = preparer(name)(request);
      expect(prepared).toEqual(request);
      expect(checkToolArguments(tool.parameters, prepared)).toBe(true);
    },
  );

  it.each(["ask_user", "ask_user_async"])(
    "%s rejects invalid choices for the selected mode before execution",
    (name) => {
      const withWork = name === "ask_user" ? {} : asyncRequest;
      const textIssues = issueLines(name, {
        ...withWork,
        questions: [{ ...textQuestion, choices: defaultQuestion.choices }],
      });
      expect(textIssues).toHaveLength(1);
      expect(textIssues[0]).toMatch(/questions\[0\].*"choices"/u);

      for (const mode of ["single", "multiple"]) {
        const choiceIssues = issueLines(name, {
          ...withWork,
          questions: [{ ...textQuestion, mode }],
        });
        expect(choiceIssues).toHaveLength(1);
        expect(choiceIssues[0]).toMatch(/questions\[0\]\.choices/u);
      }
    },
  );

  it("reports only the issues of the shape a question's mode selects", () => {
    const issues = issueLines("ask_user", {
      questions: [
        textQuestion,
        { ...defaultQuestion, choices: [{ value: "a", label: "A" }] },
        { ...defaultQuestion, mode: "choice" },
      ],
    });
    expect(issues.length).toBeGreaterThan(0);
    const choiceShape = Arr.filter(issues, Str.includes("questions[1]"));
    expect(Arr.some(choiceShape, Str.includes("questions[1].choices[0].description"))).toBe(true);
    expect(Arr.some(choiceShape, Str.includes("questions[1].choices "))).toBe(true);
    expect(Arr.some(choiceShape, (issue) => /mode|anyOf|does not accept/u.test(issue))).toBe(false);
    const unknownMode = Arr.filter(issues, Str.includes("questions[2]"));
    expect(unknownMode).toHaveLength(1);
    expect(unknownMode[0]).toMatch(/questions\[2\]\.mode.*single.*multiple.*text/u);
    expect(Arr.some(issues, Str.includes("questions[0]"))).toBe(false);
  });
});

describe("registered questionnaire results", () => {
  it.effect(
    "returns ask_user's answer variants, lossless decision strings and cancellation as text and details",
    () =>
      Effect.gen(function* () {
        for (const outcome of outcomes) {
          const result = yield* call(
            registered({ ask: () => Promise.resolve(outcome) }),
            "ask_user",
          );
          expect(result.isError).toBeUndefined();
          expect(result.details).toBe(outcome);
          expect(result.content).toEqual([{ type: "text", text: formatAskUserOutcome(outcome) }]);
        }
      }),
  );

  it.effect(
    "restates the declared independent work in status but not in the admission the model just made",
    () =>
      Effect.gen(function* () {
        const pending = snapshot();
        const tools = registered({
          start: () => Promise.resolve(pending),
          control: () => Promise.resolve({ requests: [pending] }),
        });
        const admittedPart = (yield* call(tools, "ask_user_async")).content[0];
        const statusPart = (yield* call(tools, "ask_user_async_control", {
          action: "status",
          requestId: "ask-1",
        })).content[0];
        const admitted = admittedPart?.type === "text" ? admittedPart.text : "";
        const status = statusPart?.type === "text" ? statusPart.text : "";
        expect(admitted).not.toContain(pending.independentWork);
        expect(status).toContain(pending.independentWork);
        for (const receipt of [admitted, status]) {
          expect(receipt).toContain(pending.requestId);
          expect(receipt).toContain(pending.blockedWork);
        }
      }),
  );

  it.effect(
    "omits private fields and makes ID-free status metadata-only even if a callback includes answers",
    () =>
      Effect.gen(function* () {
        const outcome = {
          outcome: "submitted" as const,
          answers: [
            {
              key: "wording",
              kind: "text" as const,
              text: "The answer",
              note: "Context",
              draft: "private draft",
            },
          ],
          owner: "private owner",
        };
        const request = {
          ...snapshot({ status: "submitted", delivery: "sent", outcome }),
          questions: asyncRequest.questions,
          generation: "private generation",
          waiter: Symbol("private waiter"),
          opened: () => undefined,
        };
        const tools = registered({
          start: () => Promise.resolve(request),
          control: () => Promise.resolve({ requests: [request] }),
        });
        const admission = (yield* call(tools, "ask_user_async")).structuredContent;
        expect(declaredAccepts(registeredTool(tools, "ask_user_async"), admission)).toBe(true);
        const started = decode(admission);
        expect(started).toEqual({
          ...envelope,
          tool: "ask_user_async",
          request: {
            ...snapshot({ status: "submitted", delivery: "sent" }),
            outcome: {
              outcome: "submitted",
              answers: [{ key: "wording", kind: "text", text: "The answer", note: "Context" }],
            },
          },
        });
        const status = (yield* call(tools, "ask_user_async_control", { action: "status" }))
          .structuredContent;
        expect(declaredAccepts(registeredTool(tools, "ask_user_async_control"), status)).toBe(true);
        const listed = decode(status);
        expect(listed).not.toHaveProperty("requestId");
        expect(listed).not.toHaveProperty(["requests", 0, "outcome"]);
        expect(listed).toMatchObject({ requests: [{ status: "submitted", delivery: "sent" }] });
      }),
  );

  it.effect(
    "preserves receipts and details after encoding failure with no codec diagnostics or partial contract",
    () =>
      Effect.gen(function* () {
        const badId = snapshot({ requestId: Fn.pipe("r", Str.repeat(101)) });
        const badDelivery = snapshot({ deliveryId: Fn.pipe("d", Str.repeat(121)) });
        const badWork = snapshot({
          independentWork: Fn.pipe("private codec input", Str.repeat(30)),
        });
        const tooMany = { requests: Array.from({ length: 17 }, () => snapshot()) };
        const cases = [
          ...Arr.map([badId, badDelivery, badWork], (request) => ({
            name: "ask_user_async",
            input: asyncRequest,
            details: request,
            text: formatAsyncAdmission(request),
            callbacks: { start: () => Promise.resolve(request) },
          })),
          {
            name: "ask_user_async_control",
            input: { action: "status" as const },
            details: tooMany,
            text: Arr.join(Arr.map(tooMany.requests, formatAsyncSnapshot), "\n\n"),
            callbacks: { control: () => Promise.resolve(tooMany) },
          },
        ];
        for (const entry of cases) {
          const result = yield* call(registered(entry.callbacks), entry.name, entry.input);
          expect(result.isError).toBe(true);
          expect(result).not.toHaveProperty("structuredContent");
          expect(result.details).toBe(entry.details);
          expect(result.content).toHaveLength(1);
          const part = result.content[0];
          const text = part?.type === "text" ? part.text : "";
          const newline = Option.getOrThrow(Fn.pipe(text, Str.indexOf("\n")));
          expect(issueMessageStyleProblems(Fn.pipe(text, Str.slice(0, newline)))).toEqual([]);
          expect(Fn.pipe(text, Str.slice(newline + 1))).toBe(entry.text);
          expect(Fn.pipe(text, Str.slice(0, newline))).not.toMatch(
            /Schema|Parse|private codec input/,
          );
        }
      }),
  );
});
