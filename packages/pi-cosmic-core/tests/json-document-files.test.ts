import { fileURLToPath } from "node:url";
import { expect, it } from "@effect/vitest";
import { vi } from "vitest";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import { JsonDocumentStore } from "../src/platform/json-document.ts";
import { JsonDocumentLock } from "../src/platform/json-document-lock.ts";
import { nodeFilePlatformLayer as fileLayer } from "pi-cosmic-core/platform/node-file";
import { nodeFsPromises as fs, nodePath as path } from "../src/platform/node-builtins.ts";
import { killChild, spawnIpcChild, temporaryDirectory } from "../src/testing/ipc-child.ts";
import { incrementDocumentCount } from "./support/json-documents.ts";

vi.setConfig({ testTimeout: 30_000 });

const childScript = fileURLToPath(new URL("./fixtures/json-document-child.ts", import.meta.url));
const spawnWriter = (documentPath: string, mode: "increment" | "hold", rounds = 1) =>
  spawnIpcChild(childScript, [documentPath, mode, String(rounds)], { timeout: "20 seconds" });

const promise = <A>(evaluate: () => Promise<A>) => Effect.promise(evaluate);
const readJson = (file: string) => JsonDocumentStore.use((store) => store.readObject(file));
const isSymlink = (file: string) => promise(() => fs.lstat(file)).pipe(Effect.map((stat) => stat.isSymbolicLink()));
const addField = (documentPath: string, field: string) =>
  JsonDocumentStore.use((store) =>
    store.modifyObject(documentPath, (document) => Effect.succeed({ value: undefined, document: { ...document, [field]: true } })),
  );
const quickLockStore = JsonDocumentStore.layerWith(JsonDocumentLock.layerWith({ timeout: "200 millis" })).pipe(
  Layer.provide(Layer.merge(NodeFileSystem.layer, NodePath.layer)),
);

it.live("updates a symlinked document's target and keeps the link", () =>
  Effect.gen(function* () {
    const root = yield* temporaryDirectory("cosmic-json-symlink-");
    const real = path.join(root, "dotfiles", "pi");
    yield* promise(() => fs.mkdir(real, { recursive: true }));
    yield* promise(() => fs.writeFile(path.join(real, "settings.json"), '{"kept":true}\n'));
    yield* promise(() => fs.mkdir(path.join(root, "agent")));
    const linked = path.join(root, "agent", "settings.json");
    yield* promise(() => fs.symlink("../dotfiles/pi/settings.json", linked));

    yield* addField(linked, "added");
    yield* JsonDocumentStore.use((store) => store.writeObject(linked, { replaced: true }));
    yield* addField(linked, "again");

    expect(yield* isSymlink(linked)).toBe(true);
    expect(yield* promise(() => fs.readlink(linked))).toBe("../dotfiles/pi/settings.json");
    expect(yield* readJson(path.join(real, "settings.json"))).toEqual({ replaced: true, again: true });
    expect(yield* promise(() => fs.readdir(real))).toEqual([".settings.json.lock", "settings.json"]);
    expect(yield* promise(() => fs.readdir(path.join(root, "agent")))).toEqual(["settings.json"]);
  }).pipe(Effect.provide(fileLayer), Effect.scoped),
);

it.live("conditionally removes only the reviewed unlinked document", () =>
  Effect.gen(function* () {
    const root = yield* temporaryDirectory("cosmic-json-remove-");
    const store = yield* JsonDocumentStore;
    const real = path.join(root, "config.json");
    const linked = path.join(root, "alias.json");
    const saved = { model: "one", extra: { keep: true } };
    const forget = (file: string) => store.removeObjectIfUnchanged(file, saved);
    yield* store.writeObject(real, saved);
    expect(yield* store.removeObjectIfUnchanged(real, { model: "one" })).toBe(false);
    yield* promise(() => fs.symlink(real, linked));
    expect((yield* Effect.flip(forget(linked))).operation).toBe("remove");
    expect(yield* isSymlink(linked)).toBe(true);
    yield* promise(() => fs.unlink(linked));
    yield* promise(() => fs.symlink(root, linked));
    expect((yield* Effect.flip(forget(path.join(linked, "config.json")))).operation).toBe("remove");
    yield* promise(() => fs.unlink(linked));
    yield* promise(() => fs.link(real, linked));
    expect((yield* Effect.flip(forget(real))).operation).toBe("remove");
    expect(yield* readJson(real)).toEqual(saved);
    yield* promise(() => fs.unlink(linked));
    expect(yield* forget(real)).toBe(true);
    expect(yield* forget(real)).toBe(false);
    expect(yield* readJson(real)).toBeUndefined();
  }).pipe(Effect.provide(fileLayer), Effect.scoped),
);

it.live("finishes the commit hook only for a successful unlink even under cancellation", () =>
  Effect.gen(function* () {
    const root = yield* temporaryDirectory("cosmic-json-remove-");
    const store = yield* JsonDocumentStore;
    const file = path.join(root, "config.json");
    yield* store.writeObject(file, { saved: true });
    const started = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    let committed = false;
    const publish = Effect.sync(() => {
      committed = true;
    });
    expect(yield* store.removeObjectIfUnchanged(file, {}, publish)).toBe(false);
    expect(committed).toBe(false);
    const hook = Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release)), Effect.andThen(publish));
    const removal = yield* store.removeObjectIfUnchanged(file, { saved: true }, hook).pipe(Effect.forkScoped);
    yield* Deferred.await(started);
    const interruption = yield* Fiber.interrupt(removal).pipe(Effect.forkScoped({ startImmediately: true }));
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(interruption);
    expect(yield* readJson(file)).toBeUndefined();
    expect(committed).toBe(true);
  }).pipe(Effect.provide(fileLayer), Effect.scoped),
);

it.live("keeps every concurrent update from separate processes", () =>
  Effect.gen(function* () {
    const root = yield* temporaryDirectory("cosmic-json-processes-");
    const document = path.join(root, "counter.json");
    const writer = yield* spawnWriter(document, "increment", 30);
    yield* writer.wait("started");
    yield* Effect.repeat(incrementDocumentCount(document), { times: 29 });
    yield* writer.wait("finished");

    expect(yield* readJson(document)).toEqual({ count: 60 });
    expect(yield* promise(() => fs.readdir(root))).toEqual([".counter.json.lock", "counter.json"]);
    expect(yield* promise(() => fs.readdir(path.join(root, ".counter.json.lock")))).toEqual([]);
  }).pipe(Effect.provide(fileLayer), Effect.scoped),
);

it.live("fails as locked while another process holds the real path, then reclaims a crash", () =>
  Effect.gen(function* () {
    const root = yield* temporaryDirectory("cosmic-json-busy-");
    const real = path.join(root, "config.json");
    const linked = path.join(root, "linked.json");
    yield* promise(() => fs.writeFile(real, "{}\n"));
    yield* promise(() => fs.symlink("config.json", linked));
    const holder = yield* spawnWriter(real, "hold");
    yield* holder.wait("locked");

    const busy = yield* Effect.flip(addField(linked, "blocked"));
    expect(busy.operation).toBe("lock");
    const removal = yield* Effect.flip(JsonDocumentStore.use((store) => store.removeObjectIfUnchanged(real, {})));
    expect(removal.operation).toBe("lock");
    expect(yield* readJson(real)).toEqual({});

    yield* killChild(holder.child);
    yield* addField(linked, "after-crash");

    expect(yield* readJson(real)).toEqual({ "after-crash": true });
  }).pipe(Effect.provide(quickLockStore), Effect.scoped),
);
