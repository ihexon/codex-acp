import {z} from "zod";
import type {UserInput} from "./app-server/v2/UserInput";

const text = z.string();
const detail = z.enum(["low", "high", "auto", "original"]).default("auto");
const location = z.union([z.object({url: text}), z.object({fileId: text})]);
const span = z.object({
    byteRange: z.object({start: z.number().int().nonnegative(), end: z.number().int().nonnegative()}),
    placeholder: text.nullable(),
});

const nativeInput = z.union([
    z.object({type: z.literal("text"), text, text_elements: z.array(span).default([])}),
    z.intersection(z.object({type: z.literal("image"), detail}), location),
    z.intersection(z.object({type: z.literal("audio")}), location),
    z.object({type: z.literal("localImage"), path: text, detail}),
    z.object({type: z.literal("localAudio"), path: text}),
    z.object({type: z.literal("skill"), name: text, path: text}),
    z.object({type: z.literal("mention"), name: text, path: text}),
]) satisfies z.ZodType<UserInput>;

const overrides = z.strictObject({
    model: text.nullish(),
    effort: text.nullish(),
    collaborationMode: z.object({
        mode: z.enum(["plan", "default"]),
        settings: z.object({model: text, reasoning_effort: text.nullable(), developer_instructions: z.null()}),
    }).nullish(),
});

// Preserve the Codex-specific type of workspace files and skill references.
// Standard ACP callers use text, image and resource blocks directly.
export function cloudInput(meta: Record<string, unknown> | null | undefined): UserInput | undefined {
    const value = meta?.["codexCloud/input"];
    if (value == null || process.env["CODEX_ACP_CLOUD_SETTINGS"] !== "1") return undefined;
    return nativeInput.parse(value);
}

export function cloudOverrides(meta: Record<string, unknown> | null | undefined) {
    const value = meta?.["codexCloud/turn"];
    if (value == null || process.env["CODEX_ACP_CLOUD_SETTINGS"] !== "1") return {};
    const turn = overrides.parse(value);
    return {
        ...(turn.model != null && {model: turn.model}),
        ...(turn.effort != null && {effort: turn.effort}),
        ...(turn.collaborationMode != null && {collaborationMode: turn.collaborationMode}),
    };
}

export function cloudMessageId(key: string): boolean {
    return process.env["CODEX_ACP_CLOUD_SETTINGS"] === "1" && z.uuidv4().safeParse(key).success;
}

// Native exact-turn preconditions and acknowledgement are stronger than session/cancel.
export const cloudTurnControl = z.discriminatedUnion("action", [
    z.strictObject({action: z.literal("interrupt"), sessionId: text, turnId: text}),
    z.strictObject({action: z.literal("steer"), sessionId: text, turnId: text,
        clientUserMessageId: z.uuidv4(), input: z.array(nativeInput).min(1)}),
]);

export type CloudTurnControl = z.infer<typeof cloudTurnControl>;
