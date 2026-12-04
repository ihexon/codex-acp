import {randomUUID} from "node:crypto";
import {mkdir, mkdtemp, realpath, rm, symlink, utimes, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {expect, it} from "vitest";
import {SessionOutputs} from "../SessionOutputs";

it("publishes only current files from the requested session", async () => {
    const root = await mkdtemp(join(await realpath(tmpdir()), "acp-outputs-"));
    const sessionId = randomUUID();
    const other = randomUUID();
    const outputs = new SessionOutputs(root);
    const relative = "results/壁纸.zip";
    const file = join(root, sessionId, relative);
    try {
        await expect(outputs.resourceLinks(sessionId)).resolves.toEqual([]);
        await mkdir(join(root, sessionId, "results"), {recursive: true});
        await mkdir(join(root, other));
        await writeFile(join(root, other, "shared.pdf"), "other session");
        await symlink(join(root, other), join(root, sessionId, "escape"), "dir");
        const contents = Buffer.from([0x50, 0x4b, 0xff, 0x00, 0x80, 0xfe]);
        await writeFile(file, contents);
        const [entry] = await outputs.resourceLinks(sessionId);
        expect(entry?.link).toMatchObject({type: "resource_link", name: "壁纸.zip", size: contents.length});
        await writeFile(file, "updated");
        const [updated] = await outputs.resourceLinks(sessionId);
        expect(updated?.id).toBe(entry?.id);
        expect(updated?.revision).not.toBe(entry?.revision);
        const expired = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
        await utimes(file, expired, expired);
        await expect(outputs.resourceLinks(sessionId)).resolves.toEqual([]);
    } finally {
        await rm(root, {recursive: true, force: true});
    }
});
