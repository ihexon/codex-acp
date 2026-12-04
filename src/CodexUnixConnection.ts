import {once} from "node:events";
import type {ChildProcessWithoutNullStreams} from "node:child_process";
import {Readable} from "node:stream";
import {setTimeout as delay} from "node:timers/promises";
import {Emitter, type Message, type MessageWriter} from "vscode-jsonrpc/node";
import WebSocket from "ws";
import {createJSONRPCReader} from "./StdUtils";

export function connectCodexUnix(path: string, child: ChildProcessWithoutNullStreams) {
    const incoming = new Readable({read() {}});
    const reader = createJSONRPCReader(incoming);
    if (process.env["CODEX_ACP_CLOUD_SETTINGS"] === "1") {
        const listen = reader.listen.bind(reader);
        reader.listen = deliver => listen(message => {
            // The Cloud client registers the dynamic tools. App Server broadcasts pending
            // requests on resume. An ACP "method not found" would complete the request
            // before its owner can reconnect and send the real tool result.
            if ("method" in message && message.method === "item/tool/call" && "id" in message) return;
            deliver(message);
        });
    }
    const closed = new Emitter<void>();
    const errors = new Emitter<[Error, Message | undefined, number | undefined]>();
    const controller = new AbortController();
    let live: WebSocket | undefined;
    child.once("exit", () => {
        controller.abort();
        // The socket's close event drains messages received before exit.
        if (!live) incoming.push(null);
    });

    const ready = open(path, controller.signal).then(socket => {
        live = socket;
        socket.on("message", (data, binary) => {
            if (binary) {
                socket.close(1003);
                return;
            }
            if (!incoming.push(Buffer.from(data.toString() + "\n"))) socket.close(1011);
        });
        socket.on("error", error => errors.fire([error, undefined, undefined]));
        socket.once("close", () => {
            incoming.push(null);
            if (!controller.signal.aborted) child.kill();
            closed.fire();
        });
        return socket;
    });
    void ready.catch(() => {
        incoming.push(null);
        if (!controller.signal.aborted) child.kill();
        closed.fire();
    });

    const writer: MessageWriter = {
        async write(message) {
            const socket = await ready;
            await new Promise<void>((resolve, reject) =>
                socket.send(JSON.stringify(message), error => error ? reject(error) : resolve()));
        },
        onError: errors.event,
        onClose: closed.event,
        end() {
            controller.abort();
            live?.close();
        },
        dispose() {
            controller.abort();
            live?.terminate();
            closed.dispose();
            errors.dispose();
        },
    };
    return {reader, writer, incoming};
}

async function open(path: string, signal: AbortSignal): Promise<WebSocket> {
    const deadline = Date.now() + 10_000;
    for (;;) {
        signal.throwIfAborted();
        const socket = new WebSocket(`ws+unix://${path}:/rpc`, {
            maxPayload: 128 * 1024 * 1024,
            handshakeTimeout: 1_000,
            perMessageDeflate: false,
        });
        // Errors may arrive after an aborted or unsuccessful handshake.
        socket.on("error", () => {});
        try {
            await once(socket, "open", {signal});
            return socket;
        } catch (error) {
            socket.terminate();
            if (signal.aborted || Date.now() >= deadline) throw error;
            await delay(50, undefined, {signal});
        }
    }
}
