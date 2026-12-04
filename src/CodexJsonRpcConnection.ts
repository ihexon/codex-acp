import * as rpc from "vscode-jsonrpc/node";
import type {Message} from "vscode-jsonrpc/node";
import type {MessageConnection} from "vscode-jsonrpc/node";
import {spawn, type ChildProcessWithoutNullStreams} from "node:child_process";
import {createRequire} from "node:module";
import crossSpawn from "cross-spawn";

import {createJSONRPCReader, createJSONRPCWriter} from "./StdUtils";
import {logger} from "./Logger";
import {connectCodexUnix} from "./CodexUnixConnection";

const require = createRequire(import.meta.url);

export interface CodexConnection {
    readonly connection: MessageConnection
    readonly process: ChildProcessWithoutNullStreams;
    /**
     * Settles once the connection has handled every message that the process wrote before its stdout ended.
     * `CodexAppServerSupervisor` waits for it before it disposes the connection of a dead process.
     */
    readonly drained?: Promise<void>;
}

/** A notification that the adapter feeds into the connection after the last message of the process. */
const DRAINED_MARKER_METHOD = "codex-acp/stdoutDrained";

export interface StartCodexConnectionOptions {
    /**
     * Dispose the connection when the process exits (default). `CodexAppServerSupervisor` turns it off: it disposes
     * the connection itself, after the last output of the process was read.
     */
    disposeOnExit?: boolean;
}

export function startCodexConnection(
    codexPath?: string,
    env?: NodeJS.ProcessEnv,
    appServerStartupArgs: string[] = ["app-server"],
    options: StartCodexConnectionOptions = {},
): CodexConnection {
    const spawnEnv = env ?? process.env;

    let codex: ChildProcessWithoutNullStreams;
    const appServerPath = spawnEnv["CODEX_APP_SERVER_PATH"];
    const socket = spawnEnv["CODEX_APP_SERVER_SOCKET"];
    if (socket && (!appServerPath || !socket.startsWith("/") || socket.includes(":"))) {
        throw new Error("CODEX_APP_SERVER_SOCKET requires an absolute Unix path and CODEX_APP_SERVER_PATH");
    }
    if (appServerPath) {
        if (codexPath || appServerStartupArgs[0] !== "app-server") {
            throw new Error("CODEX_APP_SERVER_PATH requires App Server arguments and cannot be combined with CODEX_PATH");
        }
        const args = appServerStartupArgs.slice(1);
        const extra = spawnEnv["CODEX_APP_SERVER_ARGS"];
        if (extra) {
            const values: unknown = JSON.parse(extra);
            if (!Array.isArray(values) || !values.every(value =>
                typeof value === "string" && value !== "--listen" && !value.startsWith("--listen=") && value !== "--stdio")) {
                throw new Error("CODEX_APP_SERVER_ARGS must contain only App Server configuration arguments");
            }
            args.push(...values);
        }
        if (socket) args.push("--listen", `unix://${socket}`);
        codex = spawn(appServerPath, args, {env: spawnEnv});
    } else if (codexPath) {
        // cross-spawn runs `.cmd` shims through cmd.exe with correct escaping for the TOML hook override.
        codex = process.platform === "win32"
            ? crossSpawn(codexPath, appServerStartupArgs, {env: spawnEnv}) as ChildProcessWithoutNullStreams
            : spawn(codexPath, appServerStartupArgs, {env: spawnEnv});
    } else {
        const bundledCodexPath = require.resolve("@openai/codex/bin/codex.js");
        codex = spawn(process.execPath, [bundledCodexPath, ...appServerStartupArgs], {env: spawnEnv});
    }

    attachLogs(codex);
    // A write to a process that is dying fails with EPIPE. Without a listener that error would end the adapter.
    codex.stdin.on("error", (error) => logger.log(`[STDIN ERROR] ${error.message}`));
    codex.stdout.on("error", (error) => logger.log(`[STDOUT ERROR] ${error.message}`));

    const unix = socket ? connectCodexUnix(socket, codex) : undefined;
    const source = unix?.incoming ?? codex.stdout;
    const reader = unix?.reader ?? createJSONRPCReader(source);
    const writer = unix?.writer ?? createJSONRPCWriter(codex.stdin);

    let connection = rpc.createMessageConnection(reader, writer);

    connection.listen();

    // vscode-jsonrpc handles the messages that it read one by one, after the read. The marker comes after the last
    // message of the process, so its handler runs only when every earlier message was handled.
    const drained = new Promise<void>(resolve => {
        connection.onNotification(DRAINED_MARKER_METHOD, () => resolve());
    });
    source.on("end", () => reader.deliver?.({jsonrpc: "2.0", method: DRAINED_MARKER_METHOD} as Message));

    if (options.disposeOnExit ?? true) {
        // Terminate all current activities on process termination
        codex.on("exit", _ => {
            connection.dispose();
        });
    }

    return {connection: connection, process: codex, drained};
}

/**
 * Logs the traffic of the app-server.
 * The listeners stay attached when logging is off, so that stderr keeps draining,
 * but a chunk is turned into a string only when the logger writes it.
 */
export function attachLogs(proc: ChildProcessWithoutNullStreams) {
    const originalWrite = proc.stdin.write.bind(proc.stdin);
    proc.stdin.write = (chunk: any, encoding?: any, callback?: any): boolean => {
        if (logger.enabled) {
            // The writer sends one complete JSON message. Keep MCP endpoint credentials out of its trace.
            const line = chunk.toString().replace(/("Authorization"\s*:\s*")Bearer [^"]+"/gi, '$1Bearer [REDACTED]"');
            logger.log(`[IN] ${line}`);
        }
        return originalWrite(chunk, encoding, callback);
    };

    proc.stderr.on("data", (data) => {
        if (logger.enabled) logger.log(`[ERR] ${data.toString()}`);
    });
    proc.stdout.on("data", (data: Buffer) => {
        if (logger.enabled) logger.log(`[OUT] ${data.toString()}`);
    });
    proc.on("exit", (code) => {
        logger.log(`[EXIT] code: ${code?.toString()}`);
    });
}
