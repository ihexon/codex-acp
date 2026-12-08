import {accessSync, closeSync, constants, fstatSync, openSync, readFileSync, realpathSync, statSync} from "node:fs";
import {isAbsolute, join} from "node:path";
import {pathToFileURL} from "node:url";
import {RequestError, type ContentBlock as V1ContentBlock} from "@agentclientprotocol/sdk/unstable";
import type * as acp from "@agentclientprotocol/sdk/experimental/v2/unstable";
import {z} from "zod";

export const attachmentRefCapability = "com.oomol.leina/attachmentRef";
const blockType = "_com.oomol.leina/attachmentRef";
const receiptName = ".receipt.json";
const maxAttachmentBytes = 10 * 1024 * 1024;
const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
const kind = z.enum(["image", "file"]);
const reference = z.strictObject({type: z.literal(blockType), attachmentId: uuid, kind});
const binding = z.array(uuid).min(1).max(8);
const receipt = z.object({
    attachment: z.object({
        attachment_id: uuid,
        kind,
        name: z.string().refine(name =>
            name.length > 0 && Buffer.byteLength(name) <= 255 &&
            name !== "." && name !== ".." && name !== receiptName && !/[\p{Cc}/\\]/u.test(name)),
        size: z.number().int().min(1).max(maxAttachmentBytes),
        media_type: z.string(),
    }),
});

// The native image path originates in the read-only mount and cannot be supplied on the wire.
const managedAttachment = Symbol("managedAttachment");
type LocalLink = Extract<V1ContentBlock, {type: "resource_link"}> & {
    [managedAttachment]?: {kind: z.infer<typeof kind>, path: string},
};

export function getManagedAttachment(block: V1ContentBlock) {
    return block.type === "resource_link" ? (block as LocalLink)[managedAttachment] : undefined;
}

function problem(code: "invalid_input" | "unsupported_feature" | "attachment_not_found" | "attachment_conflict", message: string) {
    return new RequestError(-32602, message, {code});
}

function openRegularFile(path: string, maxBytes: number) {
    // The index is maintained by the Supervisor. Do not follow paths outside that index.
    if (realpathSync(path) !== path) throw new Error("Unexpected managed attachment path");
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.size < 1 || stat.size > maxBytes) throw new Error("Invalid managed attachment file");
        return {fd, size: stat.size};
    } catch (error) {
        closeSync(fd);
        throw error;
    }
}

function readIndex(path: string): unknown {
    const {fd} = openRegularFile(path, 4096);
    try {
        return JSON.parse(readFileSync(fd, "utf8"));
    } finally {
        closeSync(fd);
    }
}

export class ManagedAttachmentRefs {
    private directory: string | null = null;

    negotiate(capability: unknown): boolean {
        this.directory = null;
        if (!capability || typeof capability !== "object" || !("version" in capability) || capability.version !== 1) return false;
        const directory = process.env["CODEX_ACP_MANAGED_INPUTS_DIR"];
        if (!directory || !isAbsolute(directory)) return false;
        try {
            const absolute = realpathSync(directory);
            accessSync(absolute, constants.R_OK | constants.X_OK);
            if (!statSync(absolute).isDirectory()) return false;
            this.directory = absolute;
            return true;
        } catch {
            return false;
        }
    }

    resolve(params: acp.PromptRequest): acp.PromptRequest {
        const blocks = params.prompt.filter(block => block.type === blockType);
        if (!blocks.length) return params;
        if (!this.directory) throw problem("unsupported_feature", "Managed attachments were not negotiated on this connection.");
        const {sessionId, idempotencyKey} = params;
        const refs = z.array(reference).min(1).max(8).safeParse(blocks);
        if (!refs.success || !/^[a-zA-Z0-9_-]{1,128}$/.test(sessionId) || !idempotencyKey || !/^[a-f0-9]{32}$/.test(idempotencyKey))
            throw problem("invalid_input", "Invalid managed attachment reference or message key.");

        const session = join(this.directory, sessionId);
        let bound: string[];
        try {
            bound = binding.parse(readIndex(join(session, "bindings", idempotencyKey)));
        } catch {
            throw problem("attachment_conflict", "The prompt has no matching attachment binding.");
        }
        const ids = refs.data.map(ref => ref.attachmentId);
        if (bound.length !== ids.length || new Set(ids).size !== ids.length || bound.some((id, index) => id !== ids[index]))
            throw problem("attachment_conflict", "The attachment IDs or their order differ from the binding.");

        const resolved = refs.data.map(ref => this.resolveFile(session, ref));
        let next = 0;
        return {...params, prompt: params.prompt.map(block => block.type === blockType ? resolved[next++]! : block)};
    }

    private resolveFile(session: string, ref: z.infer<typeof reference>): LocalLink {
        const directory = join(session, "uploads", ref.attachmentId);
        let attachment: z.infer<typeof receipt>["attachment"];
        let path: string;
        try {
            attachment = receipt.parse(readIndex(join(directory, receiptName))).attachment;
            if (attachment.attachment_id !== ref.attachmentId) throw new Error("Attachment ID mismatch");
            path = join(directory, attachment.name);
            const {fd, size} = openRegularFile(path, maxAttachmentBytes);
            closeSync(fd);
            if (size !== attachment.size) throw new Error("Attachment size mismatch");
        } catch {
            throw problem("attachment_not_found", "The managed attachment is missing or unreadable.");
        }
        if (attachment.kind !== ref.kind)
            throw problem("attachment_conflict", "The requested attachment kind differs from the binding.");
        return {
            type: "resource_link",
            name: attachment.name,
            uri: pathToFileURL(path).href,
            mimeType: attachment.media_type,
            size: attachment.size,
            [managedAttachment]: {kind: ref.kind, path},
        };
    }
}
