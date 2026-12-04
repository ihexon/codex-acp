import type {AnyMessage, JsonRpcId, Stream} from "@agentclientprotocol/sdk/experimental/v2/unstable";

/** Observe completed response writes without changing SDK framing. */
export class AcpResponseDelivery {
    private readonly callbacks = new Map<JsonRpcId, {after: (successful: boolean) => void; before: (() => void) | undefined}>();
    private disposed = false;

    afterWrite(requestId: JsonRpcId, callback: (successful: boolean) => void, before?: () => void): void {
        if (!this.disposed) this.callbacks.set(requestId, {after: callback, before});
    }

    observe(stream: Stream): Stream {
        return {
            readable: stream.readable,
            writable: new WritableStream<AnyMessage>({
                write: async message => {
                    const callback = "method" in message || message.id === null ? undefined : this.callbacks.get(message.id);
                    callback?.before?.();
                    const writer = stream.writable.getWriter();
                    try { await writer.write(message); }
                    finally { writer.releaseLock(); }
                    if ("method" in message || message.id === null) return;
                    this.callbacks.delete(message.id);
                    callback?.after("result" in message);
                },
                close: async () => {
                    const writer = stream.writable.getWriter();
                    try { await writer.close(); }
                    finally { this.dispose(); writer.releaseLock(); }
                },
                abort: async reason => {
                    const writer = stream.writable.getWriter();
                    try { await writer.abort(reason); }
                    finally { this.dispose(); writer.releaseLock(); }
                },
            }),
        };
    }

    dispose(): void { this.disposed = true; this.callbacks.clear(); }
}
