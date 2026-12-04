import * as acp from "@agentclientprotocol/sdk/unstable";
import {describe, expect, it} from "vitest";
import {createSpawnedAgentFixture} from "./spawned-agent-fixture";

describe.skipIf(process.env["RUN_DEEPSEEK_E2E"] !== "true")("DeepSeek E2E", () => {
    it("streams a response through Codex App Server and ACP", async () => {
        if (!process.env["DEEPSEEK_API_KEY"]) {
            throw new Error("DeepSeek E2E requires DEEPSEEK_API_KEY.");
        }
        const model = "deepseek-flash";
        const fixture = await createSpawnedAgentFixture(async connection => {
            await connection.request(acp.methods.agent.initialize, {
                protocolVersion: acp.PROTOCOL_VERSION,
                clientInfo: {name: "deepseek-e2e", version: "1.0.0"},
            });
        }, {
            CODEX_CONFIG: JSON.stringify({
                model,
                model_reasoning_effort: "low",
                model_provider: "deepseek",
                model_providers: {
                    deepseek: {
                        name: "DeepSeek",
                        base_url: "https://api.deepseek.com",
                        wire_api: "responses",
                        env_key: "DEEPSEEK_API_KEY",
                    },
                },
            }),
        });
        try {
            const session = await fixture.createSession();
            expect(session.models?.currentModelId).toMatch(/^deepseek-flash\[/);
            await fixture.expectPromptText(session.sessionId, "Reply with exactly deepseek-e2e-ok and nothing else.", text => {
                expect(text.toLowerCase()).toContain("deepseek-e2e-ok");
            });
        } finally {
            await fixture.dispose();
        }
    }, 90_000);
});
