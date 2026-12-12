import * as Schema from "effect/Schema";
import { hex } from "../transport/handshake.ts";

const RECORD_VERSION = 1 as const;

/** 128-bit runtime instance, in lowercase hex. */
export const INSTANCE_BYTES = 16;
/** 256-bit socket token, in lowercase hex. */
export const TOKEN_BYTES = 32;

const ProcessId = Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0));

const InstanceId = hex(INSTANCE_BYTES);

const processFields = { pid: ProcessId, started: Schema.optionalKey(Schema.String) };

export const SocketOwnerSchema = Schema.Struct({
  version: Schema.Literal(RECORD_VERSION),
  instance: InstanceId,
  ...processFields,
});

/** One live session runtime, as `<agentDir>/intercom/sessions/<instance>.json` describes it. */
export const SessionRecordSchema = Schema.Struct({
  ...SocketOwnerSchema.fields,
  sessionId: Schema.String.check(Schema.isMinLength(1)),
  name: Schema.optionalKey(Schema.String),
  cwd: Schema.String,
  socket: Schema.String.check(Schema.isMinLength(1)),
  token: hex(TOKEN_BYTES),
});

export type SessionRecord = typeof SessionRecordSchema.Type;

export const SessionRecordFromJson = Schema.fromJsonString(SessionRecordSchema);

/** The owner a record names, read from a record that doesn't decode as a whole. */
export const RecordOwnerFromJson = Schema.fromJsonString(Schema.Struct(processFields));

/** Names the runtime that created a fallback socket directory, so a sweep can tell it is dead. */
export const SocketOwnerFromJson = Schema.fromJsonString(SocketOwnerSchema);
export interface SessionRecordInput extends Omit<SessionRecord, "version" | "started" | "name"> {
  readonly started: string | undefined;
  readonly name: string | undefined;
}

export const sessionRecord = (input: SessionRecordInput): SessionRecord => ({
  ...socketOwner(input.instance, input.pid, input.started),
  sessionId: input.sessionId,
  ...(input.name !== undefined && { name: input.name }),
  cwd: input.cwd,
  socket: input.socket,
  token: input.token,
});

export const socketOwner = (
  instance: string,
  pid: number,
  started: string | undefined,
): typeof SocketOwnerSchema.Type => ({
  version: RECORD_VERSION,
  instance,
  pid,
  ...(started !== undefined && { started }),
});
