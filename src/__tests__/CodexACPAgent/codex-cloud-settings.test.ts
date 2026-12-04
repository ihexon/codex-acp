import * as acp from "@agentclientprotocol/sdk/unstable";
import * as acpV2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import {afterEach, describe, expect, it, vi} from "vitest";
import {ResponseError} from "vscode-jsonrpc/node";
import {createAcpAgentRouter} from "../../AcpAgentRouter";
import {CodexAcpClient} from "../../CodexAcpClient";
import {CodexAcpServer} from "../../CodexAcpServer";
import {CodexAppServerClient} from "../../CodexAppServerClient";
import {CODEX_CLOUD_SETTINGS_METHOD} from "../../CodexCloudSettings";
import {createMockConnections} from "./test-utils";

const cleanup: (() => void)[] = [];
afterEach(() => cleanup.splice(0).reverse().forEach(close => close()));

async function connect(version: 1 | 2, enabled: boolean) {
    const {mockCodexConnection} = createMockConnections();
    mockCodexConnection.sendRequest.mockResolvedValue({});
    const client = new CodexAcpClient(new CodexAppServerClient(mockCodexConnection));
    vi.spyOn(client, "readAuthRequirement").mockResolvedValue({required: false, account: null});
    vi.spyOn(client, "getAgentConfiguredModelProvider").mockResolvedValue("openai");
    vi.spyOn(client, "getAccount").mockResolvedValue({account: null, userId: null, requiresOpenaiAuth: false});
    const router = createAcpAgentRouter(connection => new CodexAcpServer(connection, client), {codexCloudSettings: enabled});
    const incoming = new TransformStream<Uint8Array, Uint8Array>();
    const outgoing = new TransformStream<Uint8Array, Uint8Array>();
    router.connect(acp.ndJsonStream(outgoing.writable, incoming.readable));
    const protocol = version === 1 ? acp : acpV2;
    const connection = protocol.client({name: "codex-cloud-test"}).connect(acp.ndJsonStream(incoming.writable, outgoing.readable));
    cleanup.push(() => connection.close());
    const request = (method: string, params: unknown) => (connection.agent.request as (m: string, p: unknown) => Promise<unknown>)(method, params);
    await request("initialize", version === 1
        ? {protocolVersion: 1}
        : {protocolVersion: 2, info: {name: "codex-cloud-test", version: "1"}});
    mockCodexConnection.sendRequest.mockClear();
    return {
        request,
        settings: (params: unknown) => request(CODEX_CLOUD_SETTINGS_METHOD, params),
        native: mockCodexConnection.sendRequest,
    };
}

describe("Codex Cloud settings over ACP v2", () => {
    const version = 2;

    it("rejects an ACP v1 handshake in the Cloud runtime", async () => {
        await expect(connect(1, true)).rejects.toMatchObject({code: expect.any(Number)});
    });
    it("is unavailable unless the deployment explicitly enables it", async () => {
        const {settings, native} = await connect(version, false);
        await expect(settings({method: "skills/list", params: {}})).rejects.toMatchObject({code: -32601});
        expect(native).not.toHaveBeenCalled();
    });

    it("never steers a newer turn when the caller supplied a stale turn ID", async () => {
        const {request, native} = await connect(2, true);
        native.mockRejectedValueOnce(new ResponseError(-32602, "expected turn already finished"));
        await expect(request("_codexCloud/turnControl", {
            action: "steer", sessionId: "thread-1", turnId: "old-turn",
            clientUserMessageId: "8bb96e34-d45c-46ca-8d4a-77bb36784c28",
            input: [{type: "text", text: "steer"}],
        })).rejects.toThrow();
        expect(native).toHaveBeenCalledTimes(1);
        expect(native.mock.calls[0]?.[0]).toBe("turn/steer");
        expect(native.mock.calls[0]?.[1]).toMatchObject({threadId: "thread-1", expectedTurnId: "old-turn"});
    });

    it("uses the ACP agent's App Server for settings and rejects other operations", async () => {
        const {settings, native} = await connect(version, true);
        const params = {path: "/workspace/.agents/skills/review/SKILL.md", enabled: false};
        native.mockResolvedValueOnce({effectiveEnabled: false});
        await expect(settings({method: "skills/config/write", params})).resolves.toEqual({effectiveEnabled: false});
        expect(native.mock.calls).toEqual([["skills/config/write", params]]);
        native.mockClear();
        for (const request of [
            {method: "command/exec", params: {}},
            {method: "config/batchWrite", params: {
                expectedVersion: "1",
                filePath: "/workspace/config.toml",
                edits: [{keyPath: "model", mergeStrategy: "replace", value: "example"}],
            }},
            {method: "config/batchWrite", params: {
                expectedVersion: "1",
                edits: [{keyPath: "approval_policy", mergeStrategy: "replace", value: "never"}],
            }},
        ]) {
            await expect(settings(request)).rejects.toMatchObject({code: -32602});
        }
        expect(native).not.toHaveBeenCalled();
    });

    it("returns a native write rejection without retrying the edit", async () => {
        const {settings, native} = await connect(version, true);
        const params = {
            expectedVersion: "stale-version",
            edits: [{keyPath: "mcp_servers", mergeStrategy: "replace", value: {}}],
        };
        native.mockRejectedValueOnce(new ResponseError(-32001, "config version conflict"));
        await expect(settings({method: "config/batchWrite", params})).rejects.toMatchObject({
            code: -32001, message: "config version conflict",
        });
        expect(native.mock.calls).toEqual([["config/batchWrite", params]]);
    });
});
