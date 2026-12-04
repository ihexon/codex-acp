import * as acpV2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import {spawn} from "node:child_process";
import {once} from "node:events";
import {mkdtemp} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {Readable, Writable} from "node:stream";
import {expect, it} from "vitest";
import {MANAGED_MODEL_CHECK} from "../../ManagedModelCheck";
import {removeDirectoryWithRetry, writeCodexHomeConfig} from "../acp-test-utils";
import {describeIntegration, INTEGRATION_MODEL_ID} from "./integration-fixture";

const baseUrl = "http://127.0.0.1:1";
const instanceId = "19900000-0000-4000-8000-000000000001";
const targetGeneration = "9007199254740993";

describeIntegration("integration: managed model check", () => {
    it.each([
        {requestCheck: true, expectedBaseUrl: baseUrl, status: "verified"},
        {requestCheck: true, expectedBaseUrl: baseUrl + "/different", status: "mismatch"},
        {requestCheck: true, expectedBaseUrl: null, status: undefined},
        {requestCheck: false, expectedBaseUrl: baseUrl, status: undefined},
    ])("returns $status for an opted-in instance check", async ({requestCheck, expectedBaseUrl, status}) => {
        const home = await mkdtemp(join(tmpdir(), "acp-managed-model-"));
        writeCodexHomeConfig(home, {
            model: INTEGRATION_MODEL_ID.model,
            model_reasoning_effort: INTEGRATION_MODEL_ID.effort,
            model_provider: "leina",
            "model_providers.leina.name": "Leina",
            "model_providers.leina.base_url": baseUrl,
            "model_providers.leina.env_key": "BOT_MODEL_API_KEY",
            "model_providers.leina.wire_api": "responses",
        });
        const env: NodeJS.ProcessEnv = {...process.env, CODEX_HOME: home};
        if (expectedBaseUrl === null) {
            delete env["CODEX_ACP_MANAGED_MODEL"];
        } else {
            env["CODEX_ACP_MANAGED_MODEL"] = JSON.stringify({
                instanceId,
                targetGeneration,
                name: INTEGRATION_MODEL_ID.model,
                baseUrl: expectedBaseUrl,
                reasoningEffort: INTEGRATION_MODEL_ID.effort,
            });
        }
        const child = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
            env,
            stdio: ["pipe", "pipe", "inherit"],
        });
        const exited = once(child, "exit");
        const connection = acpV2.client().connect(acpV2.ndJsonStream(
            Writable.toWeb(child.stdin),
            Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
        ));
        try {
            const result = await connection.agent.request(acpV2.methods.agent.initialize, {
                protocolVersion: 2,
                info: {name: "managed-model-test", version: "1"},
                ...(requestCheck && {_meta: {[MANAGED_MODEL_CHECK]: true}}),
            }, {cancellationSignal: AbortSignal.timeout(10_000)});
            expect(result.protocolVersion).toBe(2);
            expect(result._meta?.[MANAGED_MODEL_CHECK]).toEqual(
                status === undefined ? undefined : {instanceId, targetGeneration, status},
            );
        } finally {
            connection.close();
            child.stdin.end();
            await exited;
            await removeDirectoryWithRetry(home);
        }
    });
});
