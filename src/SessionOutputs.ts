import {constants} from "node:fs";
import {pathToFileURL} from "node:url";
import type {ResourceLink} from "@agentclientprotocol/sdk/experimental/v2/unstable";
import {open, opendir, realpath, type FileHandle} from "node:fs/promises";
import {isAbsolute, join, resolve, sep} from "node:path";
import {RequestError} from "@agentclientprotocol/sdk/unstable";
import {z} from "zod";

const MAX_OUTPUT_ID_LENGTH = 1028;
const MAX_LIST = 500;
const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const session = z.string().uuid();

interface SessionOutput {
    id: string;
    name: string;
    ref: string;
    size: number;
    revision: string;
    modified: number;
}

export class SessionOutputs {
    static fromEnvironment(): SessionOutputs | undefined {
        const root = process.env["CODEX_ACP_SESSION_OUTPUTS_DIR"];
        return root ? new SessionOutputs(root) : undefined;
    }

    constructor(private readonly root: string) {
        if (process.platform === "win32" || !isAbsolute(root) || resolve(root) !== root || root === sep) {
            throw new Error("CODEX_ACP_SESSION_OUTPUTS_DIR must be an absolute, normalized POSIX directory");
        }
    }

    get instructions(): string {
        return [
            "For files you deliver to the user, use the session's dedicated output directory.",
            `In shell commands use OUTPUT_DIR=${shellQuote(this.root)}"/$CODEX_THREAD_ID" and mkdir -p "$OUTPUT_DIR" before saving.`,
            "Write only finished deliverables there. Use regular Markdown links with the full path to refer to them in your reply.",
        ].join(" ");
    }

    private directory(sessionId: string): string {
        return join(this.root, session.parse(sessionId));
    }

    private async list(sessionId: string): Promise<SessionOutput[]> {
        const directory = this.directory(sessionId);
        const outputs: SessionOutput[] = [];
        const cutoff = Date.now() - RETENTION_MS;
        let remaining = 4096;
        const visit = async (parent: FileHandle, relative: string, depth: number) => {
            const logical = join(directory, relative);
            const entries = await opendir(handlePath(parent, logical));
            for await (const entry of entries) {
                if (--remaining < 0 || outputs.length >= MAX_LIST) break;
                if (entry.name.startsWith(".") || !validSegment(entry.name)) continue;
                const path = relative ? relative + "/" + entry.name : entry.name;
                if (outputId(path).length > MAX_OUTPUT_ID_LENGTH) continue;
                const child = join(handlePath(parent, logical), entry.name);
                const expected = join(logical, entry.name);
                try {
                    if (entry.isDirectory() && depth < 12) {
                        const handle = await openInside(child, expected, true);
                        try { await visit(handle, path, depth + 1); }
                        finally { await handle.close(); }
                    } else if (entry.isFile()) {
                        const handle = await openInside(child, expected, false);
                        try {
                            const stat = await handle.stat({bigint: true});
                            const modified = Number(stat.mtimeMs);
                            if (stat.isFile() && stat.nlink === 1n && modified > cutoff) {
                                outputs.push({
                                    id: outputId(path), name: entry.name, ref: expected,
                                    size: Number(stat.size), revision: fileRevision(stat), modified,
                                });
                            }
                        } finally { await handle.close(); }
                    }
                } catch (error) {
                    if (!unavailable(error)) throw error;
                }
            }
        };
        try {
            const handle = await openInside(directory, directory, true);
            try { await visit(handle, "", 0); }
            finally { await handle.close(); }
        } catch (error) {
            if (!unavailable(error)) throw error;
        }
        return outputs.sort((a, b) => a.ref.localeCompare(b.ref));
    }

    async resourceLinks(sessionId: string): Promise<{id: string; revision: string; link: ResourceLink & {type: "resource_link"}}[]> {
        const outputs = await this.list(sessionId);
        return outputs.map(file => ({
            id: file.id,
            revision: file.revision,
            link: {
                type: "resource_link",
                uri: pathToFileURL(file.ref).href,
                name: file.name,
                size: file.size,
                annotations: {lastModified: new Date(file.modified).toISOString()},
            },
        }));
    }
}

function outputId(relative: string): string {
    return "acp_" + Buffer.from(relative).toString("base64url");
}

function validSegment(name: string): boolean {
    return name !== "" && name !== "." && name !== ".." && !/[\\/\u0000-\u001f\u007f]/.test(name);
}

function shellQuote(value: string): string {
    return "'" + value.replaceAll("'", "'\"'\"'") + "'";
}

function handlePath(handle: FileHandle, path: string): string {
    return process.platform === "linux" ? `/proc/self/fd/${handle.fd}` : path;
}

async function openInside(path: string, expected: string, directory: boolean): Promise<FileHandle> {
    if (await realpath(path) !== expected) throw missing();
    const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
    const handle = await open(path, flags | (directory ? constants.O_DIRECTORY : 0));
    try {
        // Linux resolves the opened fd, including any ancestor replaced during open.
        if (await realpath(handlePath(handle, path)) !== expected) throw missing();
        return handle;
    } catch (error) {
        await handle.close();
        throw error;
    }
}

function unavailable(error: unknown): boolean {
    return error instanceof RequestError && error.code === -32002
        || ["ENOENT", "ENOTDIR", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "");
}

function missing(): RequestError {
    return new RequestError(-32002, "Session output not found");
}

function fileRevision(stat: {dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint}): string {
    return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}
