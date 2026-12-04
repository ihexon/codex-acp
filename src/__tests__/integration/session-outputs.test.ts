import * as acp from "@agentclientprotocol/sdk/unstable";
import * as acpV2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import {spawn} from "node:child_process";
import {once} from "node:events";
import {mkdir, mkdtemp, readFile, realpath, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {pathToFileURL} from "node:url";
import {Readable, Writable} from "node:stream";
import {expect, it, vi} from "vitest";
import {removeDirectoryWithRetry, writeCodexHomeConfig} from "../acp-test-utils";
import {describeIntegration, INTEGRATION_MODEL_ID} from "./integration-fixture";
import {startMockResponsesServer, textResponse} from "./mock-responses-server";
import {developerText, findPromptRequest} from "./model-request";

describeIntegration("integration: managed session outputs", () => {
    it("publishes standard resource links and deletes the session while retaining its files", async () => {
        const root = await mkdtemp(join(await realpath(tmpdir()), "acp-managed-"));
        const codexHome = join(root, "codex-home");
        const outputs = join(root, "outputs");
        await mkdir(codexHome);
        const mock = await startMockResponsesServer();
        writeCodexHomeConfig(codexHome, {
            model: INTEGRATION_MODEL_ID.model,
            model_reasoning_effort: INTEGRATION_MODEL_ID.effort,
            developer_instructions: "KEEP_SITE_INSTRUCTIONS",
            web_search: "disabled",
            model_provider: "integration",
            "model_providers.integration.name": "Local integration mock",
            "model_providers.integration.base_url": mock.baseUrl,
            "model_providers.integration.wire_api": "responses",
        });
        const child = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
            env: {...process.env, CODEX_HOME: codexHome, CODEX_ACP_SESSION_OUTPUTS_DIR: outputs},
            stdio: ["pipe", "pipe", "inherit"],
        });
        const settled = new Set<string>();
        const references: acpV2.ContentBlock[] = [];
        const connection = acpV2.client()
            .onNotification(acpV2.methods.client.session.update, ({params}) => {
                const update = params.update;
                if (acpV2.SessionUpdate.isAgentMessage(update)) {
                    references.push(...(update.content ?? []).filter(acpV2.ContentBlock.isResourceLink));
                }
                if (update.sessionUpdate === "state_update" && update.state === "idle" && update.stopReason === "end_turn") {
                    settled.add(params.sessionId);
                }
            })
            .connect(acp.ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>));
        const peer = connection.agent;
        const options = {cancellationSignal: AbortSignal.timeout(20_000)};
        try {
            const initialized = await peer.request(acpV2.methods.agent.initialize, {
                protocolVersion: 2,
                info: {name: "outputs-test", version: "1"},
                capabilities: {auth: {_meta: {gateway: true}}},
            }, options);
            expect(initialized.capabilities?.session?.delete).toEqual({});
            await peer.request(acpV2.methods.agent.auth.login, {
                methodId: "gateway",
                _meta: {gateway: {baseUrl: mock.baseUrl, headers: {}}},
            }, options);
            const {sessionId} = await peer.request(acpV2.methods.agent.session.new, {cwd: root}, options);
            const text = "Prepare the deliverable.";
            await mkdir(join(outputs, sessionId), {recursive: true});
            const bytes = Buffer.from([255, 216, 255, 0, 128, 254]);
            await writeFile(join(outputs, sessionId, "photo.jpg"), bytes);

            mock.enqueue(textResponse("Done."), textResponse("Output test"));
            await peer.request(acpV2.methods.agent.session.prompt, {sessionId, prompt: [{type: "text", text}]}, options);
            await vi.waitFor(() => expect(settled.has(sessionId)).toBe(true), {timeout: 10_000});
            const link = {type: "resource_link", name: "photo.jpg", uri: pathToFileURL(join(outputs, sessionId, "photo.jpg")).href, size: bytes.length};
            expect(references).toEqual([expect.objectContaining(link)]);
            references.length = 0;
            await peer.request(acpV2.methods.agent.session.resume, {sessionId, cwd: root, replayFrom: {type: "start"}}, options);
            expect(references).toEqual([expect.objectContaining(link)]);
            const developer = developerText(findPromptRequest(mock.requests, text));
            expect(developer).toContain("KEEP_SITE_INSTRUCTIONS");
            expect(developer).toContain(`'${outputs}'"/$CODEX_THREAD_ID"`);

            const remove = () => peer.request(acpV2.methods.agent.session.delete, {sessionId}, options);
            await expect(remove()).resolves.toEqual({});
            await expect(remove()).resolves.toEqual({});
            await expect(readFile(join(outputs, sessionId, "photo.jpg"))).resolves.toEqual(bytes);
            await expect(peer.request(acpV2.methods.agent.session.resume, {sessionId, cwd: root}, options)).rejects.toThrow();
        } finally {
            const exit = once(child, "exit");
            connection.close();
            child.kill();
            await exit;
            await mock.close();
            await removeDirectoryWithRetry(root);
        }
    });
});
