import {mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, beforeEach, expect, it, vi} from "vitest";
import {attachmentRefCapability} from "../../ManagedAttachmentRefs";
import {connectSession, itemCompleted, sessionId, turnCompleted, turnStarted, userMessageItem} from "./v2-prompt-harness";

const key = "1".repeat(32);
const image = {type: "_com.oomol.leina/attachmentRef", attachmentId: "11111111-1111-4111-8111-111111111111", kind: "image"};
const file = {type: image.type, attachmentId: "22222222-2222-4222-8222-222222222222", kind: "file"};
const text = {type: "text", text: "Read both attachments"};
const clientCapabilities = {_meta: {[attachmentRefCapability]: {version: 1}}};
let root: string;

function fixture(ref: typeof image, name: string, mediaType: string) {
    const directory = join(root, sessionId, "uploads", ref.attachmentId);
    mkdirSync(directory, {recursive: true});
    writeFileSync(join(directory, ".receipt.json"), JSON.stringify({
        attachment: {attachment_id: ref.attachmentId, kind: ref.kind, name, media_type: mediaType, size: 5},
    }));
    const path = join(directory, name);
    writeFileSync(path, "bytes");
    return path;
}

beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "managed-acp-inputs-")));
    vi.stubEnv("CODEX_ACP_MANAGED_INPUTS_DIR", root);
    const directory = join(root, sessionId, "bindings");
    mkdirSync(directory, {recursive: true});
    writeFileSync(join(directory, key), JSON.stringify([image.attachmentId, file.attachmentId]));
});

afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, {recursive: true, force: true});
});

it("negotiates managed attachments and inserts a single native turn with the image and file in order", async () => {
    const path = fixture(image, "chart.png", "image/png");
    fixture(file, "notes.pdf", "application/octet-stream");
    const session = await connectSession(2, {clientCapabilities});
    expect(session.initialize.capabilities.session.prompt._meta).toEqual({[attachmentRefCapability]: {version: 1}});
    const commandText = {type: "text", text: "/status with these attachments"};
    const params = {sessionId, idempotencyKey: key, prompt: [commandText, image, file]};
    const first = session.request("session/prompt", params);
    const retry = session.request("session/prompt", params);
    await vi.waitFor(() => expect(session.turnStartParams).toHaveLength(1));
    const turn = session.turnStartParams[0]!;
    expect(turn["input"]).toEqual([
        {...commandText, text_elements: []},
        {type: "localImage", path},
        {type: "text", text: expect.stringContaining("notes.pdf"), text_elements: []},
    ]);
    const messageId = turn["clientUserMessageId"] as string;
    session.emit(turnStarted());
    session.emit(itemCompleted(userMessageItem(messageId)));
    expect(await Promise.all([first, retry])).toEqual([{messageId}, {messageId}]);
    session.emit(turnCompleted());
    await session.promptRunFinished();
});

it("rejects invalid bindings and unreadable files before any user message or native turn", async () => {
    const path = fixture(image, "chart.png", "image/png");
    const filePath = fixture(file, "notes.pdf", "application/octet-stream");
    const session = await connectSession(2, {clientCapabilities});
    const params = {sessionId, idempotencyKey: key};
    const wrongKey = "2".repeat(32);
    const reject = (prompt: unknown[], code: string, idempotencyKey: string | undefined = key) =>
        expect(session.request("session/prompt", {...params, idempotencyKey, prompt})).rejects.toMatchObject({code: -32602, data: {code}});
    await reject([text, image, file], "attachment_conflict", wrongKey);
    await reject([text, file, image], "attachment_conflict");
    await reject([text, {...image, kind: "file"}, file], "attachment_conflict");
    await reject([text, {...image, path}, file], "invalid_input");
    await expect(session.request("session/prompt", {sessionId, prompt: [image, file]})).rejects.toMatchObject({
        code: -32602, data: {code: "invalid_input"},
    });
    rmSync(filePath);
    symlinkSync(path, filePath);
    await reject([text, image, file], "attachment_not_found");
    expect(session.turnStartParams).toEqual([]);
    expect(session.transcript.some(entry => "sessionUpdate" in entry)).toBe(false);
});

it("rejects extension blocks without negotiation and omits the capability if the index is absent", async () => {
    const unnegotiated = await connectSession();
    expect(unnegotiated.initialize.capabilities.session.prompt._meta?.[attachmentRefCapability]).toBeUndefined();
    await expect(unnegotiated.request("session/prompt", {sessionId, idempotencyKey: key, prompt: [image, file]})).rejects.toMatchObject({
        code: -32602, data: {code: "unsupported_feature"},
    });
    expect(unnegotiated.turnStartParams).toEqual([]);
    vi.stubEnv("CODEX_ACP_MANAGED_INPUTS_DIR", join(root, "missing"));
    const unavailable = await connectSession(2, {clientCapabilities});
    expect(unavailable.initialize.capabilities.session.prompt._meta?.[attachmentRefCapability]).toBeUndefined();
});
