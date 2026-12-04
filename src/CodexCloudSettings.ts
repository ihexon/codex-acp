import {z} from "zod";
import type {CodexAppServerClient} from "./CodexAppServerClient";
import {isAbsoluteProtocolPath} from "./PathUtils";

export const CODEX_CLOUD_SETTINGS_METHOD = "_codexCloud/settings";

const empty = z.strictObject({});
const absolutePath = z.string().refine(isAbsoluteProtocolPath);
const page = z.strictObject({
    cursor: z.string().nullish(),
    limit: z.number().int().positive().max(1000).nullish(),
});

export const codexCloudSettingsParams = z.discriminatedUnion("method", [
    z.strictObject({method: z.literal("skills/list"), params: z.strictObject({
        cwds: z.array(absolutePath).max(16).optional(),
        forceReload: z.boolean().optional(),
    })}),
    z.strictObject({method: z.literal("skills/config/write"), params: z.strictObject({
        path: absolutePath,
        enabled: z.boolean(),
    })}),
    z.strictObject({method: z.literal("config/read"), params: z.strictObject({
        includeLayers: z.boolean().optional(),
    })}),
    z.strictObject({method: z.literal("config/batchWrite"), params: z.strictObject({
        expectedVersion: z.string().min(1),
        edits: z.array(z.strictObject({
            keyPath: z.enum(["mcp_servers", "model", "model_reasoning_effort"]),
            value: z.json(),
            mergeStrategy: z.literal("replace"),
        })).min(1).max(3),
    })}),
    z.strictObject({method: z.literal("config/mcpServer/reload"), params: empty.nullish()}),
    z.strictObject({method: z.literal("mcpServerStatus/list"), params: page}),
    z.strictObject({method: z.literal("mcpServer/oauth/login"), params: z.strictObject({
        name: z.string().min(1),
    })}),
    z.strictObject({method: z.literal("model/list"), params: page.extend({
        includeHidden: z.boolean().optional(),
    })}),
]);

export type CodexCloudSettingsRequest = z.infer<typeof codexCloudSettingsParams>;

// The box must expose this ACP connection only to its authenticated controller.
// Keep arbitrary RPC and arbitrary config-file writes out of this extension.
export async function callCodexCloudSettings(client: CodexAppServerClient, request: CodexCloudSettingsRequest): Promise<unknown> {
    switch (request.method) {
        case "skills/list":
            return client.listSkills({
                cwds: request.params.cwds ?? [],
                forceReload: request.params.forceReload ?? false,
            });
        case "skills/config/write":
            return client.skillsConfigWrite(request.params);
        case "config/read":
            return client.configRead({includeLayers: request.params.includeLayers ?? false});
        case "config/batchWrite":
            return client.configBatchWrite(request.params);
        case "config/mcpServer/reload":
            return client.mcpServerReload();
        case "mcpServerStatus/list":
            return client.listMcpServerStatus({
                cursor: request.params.cursor ?? null,
                limit: request.params.limit ?? null,
            });
        case "mcpServer/oauth/login":
            return client.mcpServerOauthLogin(request.params);
        case "model/list":
            return client.listModels({
                cursor: request.params.cursor ?? null,
                limit: request.params.limit ?? null,
                includeHidden: request.params.includeHidden ?? false,
            });
    }
}
