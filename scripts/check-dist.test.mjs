import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkDist, checkLimits } from "./check-dist.mjs";

test("upload budget includes HTML and assets at the exact boundaries", () => {
  assert.doesNotThrow(() => checkLimits(19000, 20 * 1024 ** 2));
  assert.throws(() => checkLimits(19001, 1));
  assert.throws(() => checkLimits(1, 20 * 1024 ** 2 + 1));
});

test("only verified production output can pass the upload gate", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "dist-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const write = (file, data) => writeFile(join(dir, file), data);
  await mkdir(join(dir, "data/blocks"), { recursive: true });
  await mkdir(join(dir, "assets"));
  await write(
    "index.html",
    '<div id="root"></div><script src="/assets/index-abc.js"></script>',
  );
  await write("assets/index-abc.js", 'console.log("OK")');
  await write(
    "_headers",
    "/data/*\n  Cache-Control: public, max-age=0, must-revalidate\n",
  );
  const item = { id: 49, categories: ["AI"] };
  const article = {
    ...item,
    canonicalUrl: "https://www.example.org/news",
    title: "News",
    summary: null,
    imageUrl: null,
    publishedAt: null,
    sources: [{ id: 1, name: "Source" }],
  };
  async function snapshot(row) {
    const body = JSON.stringify([row]);
    const sha256 = createHash("sha256").update(body).digest("hex");
    await write("data/blocks/1.json", body);
    await write(
      "data/index.json",
      JSON.stringify({
        schemaVersion: 1,
        generatedAt: new Date().toISOString(),
        items: [item],
        blocks: { 1: { revision: "1", sha256 } },
      }),
    );
  }
  await assert.rejects(checkDist(dir));
  await snapshot(article);
  assert.equal((await checkDist(dir)).files, 5);
  for (const file of [
    ".env",
    "assets/key.pem",
    "_worker.js",
    "404.html",
    "data/blocks/2.json",
  ]) {
    await write(file, "unexpected");
    await assert.rejects(checkDist(dir));
    await rm(join(dir, file));
  }
  await write("data/blocks/1.json", "[]");
  await assert.rejects(checkDist(dir));
  await snapshot({ ...article, source_text: "private" });
  await assert.rejects(checkDist(dir));
  await snapshot({ ...article, canonicalUrl: "https://example.test/post" });
  await assert.rejects(checkDist(dir));
  await checkDist(dir, { fixture: true });
  await snapshot(article);
  await write("assets/index-abc.js", "postgresql://user:private@db");
  await assert.rejects(checkDist(dir));
});
