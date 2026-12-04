import {z} from "zod";
import type {CodexAppServerClient} from "./CodexAppServerClient";
import {recordOrNull} from "./permissions/json";

export const MANAGED_MODEL_CHECK = "com.oomol.leina/runtimeModelCheck";

const expectedModel = z.strictObject({
    instanceId: z.uuid(),
    targetGeneration: z.string().regex(/^[1-9]\d*$/),
    name: z.string().min(1),
    baseUrl: z.string().min(1),
    reasoningEffort: z.string().nullish(),
});

export async function checkManagedModel(client: CodexAppServerClient, encoded: string) {
    const expected = expectedModel.parse(JSON.parse(encoded));
    const {config} = await client.configRead({includeLayers: false});
    const provider = recordOrNull(recordOrNull(config["model_providers"])?.["leina"]);
    const verified = config.model === expected.name
        && config.model_provider === "leina"
        && provider?.["base_url"] === expected.baseUrl
        && provider["env_key"] === "BOT_MODEL_API_KEY"
        && provider["wire_api"] === "responses"
        && (expected.reasoningEffort == null || config.model_reasoning_effort === expected.reasoningEffort);
    return {
        instanceId: expected.instanceId,
        targetGeneration: expected.targetGeneration,
        status: verified ? "verified" : "mismatch",
    };
}
