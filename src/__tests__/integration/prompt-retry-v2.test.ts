import * as acp from "@agentclientprotocol/sdk/experimental/v2/unstable";
import {spawn} from "node:child_process";
import {randomUUID} from "node:crypto";
import {once} from "node:events";
import {mkdirSync, mkdtempSync, writeFileSync} from "node:fs";
import {join} from "node:path";
import {Readable, Writable} from "node:stream";
import {expect, it, vi} from "vitest";
import {attachmentRefCapability} from "../../ManagedAttachmentRefs";
import {removeDirectoryWithRetry, writeCodexHomeConfig} from "../acp-test-utils";
import {describeIntegration, INTEGRATION_MODEL_ID, modelRequestInput} from "./integration-fixture";
import {startMockResponsesServer, textResponse} from "./mock-responses-server";

describeIntegration("integration: ACP v2 prompt retries", () => {
    it.each(["text", "managed images"] as const)("finds the persisted %s receipt across adapter restart and isolates forks", async kind => {
        const mock = await startMockResponsesServer();
        mock.setResponseHandler(() => textResponse("OK"));
        const temp = join(process.cwd(), "tmp");
        mkdirSync(temp, {recursive: true});
        const root = mkdtempSync(join(temp, "v2-prompt-retry-"));
        const cwd = join(root, "workspace");
        const codexHome = join(root, "codex-home");
        const inputs = join(root, "managed-inputs");
        mkdirSync(cwd);
        mkdirSync(codexHome);
        mkdirSync(inputs);
        writeCodexHomeConfig(codexHome, {
            model: INTEGRATION_MODEL_ID.model,
            model_reasoning_effort: INTEGRATION_MODEL_ID.effort,
            web_search: "disabled",
        });
        const methods = acp.methods.agent;
        const withAgent = async <T>(run: (agent: acp.ClientContext, updates: acp.UpdateSessionNotification[]) => Promise<T>): Promise<T> => {
            const child = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
                cwd: process.cwd(), env: {...process.env, CODEX_HOME: codexHome, CODEX_ACP_MANAGED_INPUTS_DIR: inputs},
                stdio: ["pipe", "pipe", "pipe"],
            });
            let stderr = "";
            child.stderr.on("data", chunk => { stderr += chunk.toString(); });
            const updates: acp.UpdateSessionNotification[] = [];
            const connection = acp.client()
                .onNotification(acp.methods.client.session.update, ({params}) => { updates.push(params); })
                .connect(acp.ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>));
            try {
                const agent = connection.agent;
                const initialized = await agent.request(methods.initialize, {
                    protocolVersion: 2, info: {name: "vitest", version: "1"},
                    capabilities: {
                        auth: {_meta: {gateway: true}},
                        ...(kind === "managed images" && {_meta: {[attachmentRefCapability]: {version: 1}}}),
                    },
                });
                if (kind === "managed images")
                    expect(initialized.capabilities?.session?.prompt?._meta?.[attachmentRefCapability]).toEqual({version: 1});
                await agent.request(methods.auth.login, {
                    methodId: "gateway", _meta: {gateway: {baseUrl: mock.baseUrl, headers: {}}},
                });
                return await run(agent, updates);
            } catch (error) {
                if (stderr) console.error(stderr);
                throw error;
            } finally {
                connection.close();
                child.stdin.end();
                if (child.exitCode === null && child.signalCode === null) {
                    const timeout = setTimeout(() => child.kill(), 4_000);
                    try { await once(child, "exit"); }
                    finally { clearTimeout(timeout); }
                }
            }
        };
        const preparePrompt = (sessionId: string): acp.PromptRequest => {
            const idempotencyKey = "1".repeat(32);
            const blocks: acp.ContentBlock[] = [{type: "text", text: "Reply with OK"}];
            if (kind === "managed images") {
                const images = [
                    "iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAKklEQVR4nGPQaLKhKWIYtWDUglELRi0YtWDUglELRi0YtWDUglELhooFAIL2mC6WGzewAAAAAElFTkSuQmCC",
                    "iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAKklEQVR4nO3NMQ0AAAgDsClBNjdSUcFB0qR/M9WnIhAIBAKBQCAQCL4ECxdZUEwg5x8vAAAAAElFTkSuQmCC",
                ];
                const ids = images.map(() => randomUUID());
                for (const [index, id] of ids.entries()) {
                    const png = Buffer.from(images[index]!, "base64");
                    const upload = join(inputs, sessionId, "uploads", id);
                    mkdirSync(upload, {recursive: true});
                    writeFileSync(join(upload, "pixel.png"), png);
                    writeFileSync(join(upload, ".receipt.json"), JSON.stringify({
                        attachment: {attachment_id: id, kind: "image", name: "pixel.png", size: png.length, media_type: "image/png"},
                    }));
                    blocks.push({type: "_com.oomol.leina/attachmentRef", attachmentId: id, kind: "image"});
                }
                const bindings = join(inputs, sessionId, "bindings");
                mkdirSync(bindings, {recursive: true});
                writeFileSync(join(bindings, idempotencyKey), JSON.stringify(ids));
            }
            return {sessionId, idempotencyKey, prompt: blocks};
        };
        const waitForIdle = (updates: acp.UpdateSessionNotification[], session: string) => vi.waitFor(() => {
            expect(updates.some(({sessionId, update}) => sessionId === session
                && acp.SessionUpdate.isStateUpdate(update) && update.state === "idle"
                && "stopReason" in update && update.stopReason === "end_turn")).toBe(true);
        }, {timeout: 10_000});
        try {
            const {sessionId, messageId, prompt} = await withAgent(async (agent, updates) => {
                const {sessionId} = await agent.request(methods.session.new, {cwd});
                const prompt = preparePrompt(sessionId);
                const {messageId} = await agent.request(methods.session.prompt, prompt);
                await waitForIdle(updates, sessionId);
                if (kind === "managed images") {
                    const images = modelRequestInput(mock, 0).flatMap(item => item.role === "user" ? item.content : [])
                        .filter(item => item.type === "input_image");
                    expect(images).toHaveLength(2);
                    for (const image of images) expect(image.image_url).toMatch(/^data:image\//);
                    expect(images[0].image_url).not.toBe(images[1].image_url);
                }
                await agent.request(methods.session.close, {sessionId});
                return {sessionId, messageId, prompt};
            });
            await withAgent(async (agent, updates) => {
                const calls = mock.promptRequests.length;
                await agent.request(methods.session.resume, {cwd, sessionId});
                await expect(agent.request(methods.session.prompt, prompt)).resolves.toEqual({messageId});
                expect(mock.promptRequests).toHaveLength(calls);
                expect(updates.some(({update}) => acp.SessionUpdate.isUserMessageChunk(update))).toBe(false);

                await agent.request(methods.session.resume, {cwd, sessionId, replayFrom: {type: "start"}});
                const replayed = updates.filter(({update}) => acp.SessionUpdate.isUserMessageChunk(update));
                expect(replayed).toHaveLength(prompt.prompt.length);
                for (const entry of replayed) expect(entry.update).toMatchObject({messageId});
                expect(JSON.stringify(updates)).not.toContain(prompt.idempotencyKey);

                const fork = await agent.request(methods.session.fork, {cwd, sessionId});
                if (kind === "managed images")
                    await expect(agent.request(methods.session.prompt, {...prompt, sessionId: fork.sessionId})).rejects.toMatchObject({
                        code: -32602, data: {code: "attachment_conflict"},
                    });
                const forkReceipt = await agent.request(methods.session.prompt, preparePrompt(fork.sessionId));
                expect(forkReceipt.messageId).not.toBe(messageId);
                await waitForIdle(updates, fork.sessionId);
                await agent.request(methods.session.close, {sessionId: fork.sessionId});
                await agent.request(methods.session.close, {sessionId});
                // Deleting the inactive session must also make its retained receipt unreachable.
                await agent.request(methods.session.delete, {sessionId});
                const missing = {code: -32002, data: {sessionId}};
                await expect(agent.request(methods.session.options, {cwd, sessionId})).rejects.toMatchObject(missing);
                await expect(agent.request(methods.session.resume, {cwd, sessionId})).rejects.toMatchObject(missing);
                await expect(agent.request(methods.session.fork, {cwd, sessionId})).rejects.toMatchObject(missing);
                await expect(agent.request(methods.session.setTitle, {sessionId, title: "Too late"})).rejects.toMatchObject(missing);
            });
            expect(mock.unexpectedRequests).toBe(0);
        } finally {
            await mock.close();
            removeDirectoryWithRetry(root);
        }
    });
});
