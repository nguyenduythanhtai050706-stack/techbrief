import { createHash } from "node:crypto";
import { lstat, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  blockId,
  groupItems,
  readBlock,
  readIndex,
} from "../apps/api/src/worker/snapshot-format.ts";

export const digest = (bytes) =>
  createHash("sha256").update(bytes).digest("hex");

export function checkLimits(count, size) {
  if (count > 19_000 || size > 20 * 1024 ** 2) throw new Error("DIST_LIMIT");
}

function requireValid(condition) {
  if (!condition) throw new Error("DIST_INVALID");
}

export async function checkDist(root, { fixture = false } = {}) {
  const paths = new Set();
  let bytes = 0;
  async function walk(prefix) {
    for (const entry of await readdir(join(root, prefix), {
      withFileTypes: true,
    })) {
      const path = prefix + entry.name;
      if (entry.isDirectory()) {
        requireValid(["assets", "data", "data/blocks"].includes(path));
        await walk(path + "/");
        continue;
      }
      requireValid(entry.isFile());
      const { size } = await lstat(join(root, path));
      paths.add(path);
      checkLimits(paths.size, size);
      bytes += size;
      requireValid(
        /^(index\.html|_headers|favicon\.svg|assets\/[\w.-]+\.(js|css|woff2)|data\/(index|blocks\/\d+)\.json)$/.test(
          path,
        ),
      );
      if (!path.endsWith(".woff2")) {
        const text = await readFile(join(root, path), "utf8");
        requireValid(
          !/postgres(ql)?:\/\/|AIza[\w-]{35}|-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:GEMINI_API_KEY|CLOUDFLARE_API_TOKEN|DATABASE_URL)\s*[:=]/i.test(
            text,
          ),
        );
        if (path.endsWith(".js"))
          requireValid(!text.includes("/ingestion/run"));
      }
    }
  }
  await walk("");
  const read = (name) => readFile(join(root, name));
  const html = (await read("index.html")).toString();
  requireValid(html.includes('id="root"') && html.includes('src="/assets/'));
  for (const [, file] of html.matchAll(/(?:src|href)="\/(assets\/[^"]+)"/g))
    requireValid(paths.has(file));
  requireValid(
    /\/data\/\*\s+Cache-Control: public, max-age=0, must-revalidate/i.test(
      await read("_headers"),
    ),
  );
  const manifest = await read("data/index.json");
  const index = readIndex(JSON.parse(manifest));
  requireValid(
    Object.keys(index).length === 4 &&
      index.items.every((row) => Object.keys(row).length === 2),
  );
  const groups = groupItems(index.items);
  requireValid(
    [...paths].filter((p) => p.startsWith("data/blocks/")).length ===
      groups.size,
  );
  for (const [key, expected] of groups) {
    const data = await read("data/blocks/" + key + ".json");
    const info = index.blocks[key];
    requireValid(
      Object.keys(info).length === 2 && digest(data) === info.sha256,
    );
    const rows = JSON.parse(data);
    const articles = readBlock(rows, expected);
    requireValid(isDeepStrictEqual(rows, articles));
    if (!fixture)
      requireValid(
        articles.every(
          (a) =>
            !new URL(a.canonicalUrl).hostname.endsWith(".test") &&
            !a.title.startsWith("TechBrief fixture "),
        ),
      );
  }
  const id = index.items[0].id;
  const key = blockId(id);
  return {
    files: paths.size,
    bytes,
    id,
    hashes: {
      "/data/index.json": digest(manifest),
      ["/data/blocks/" + key + ".json"]: index.blocks[key].sha256,
      ["/articles/" + id]: digest(html),
    },
  };
}

if (import.meta.main) {
  try {
    const { files, bytes } = await checkDist("apps/web/dist", {
      fixture: process.argv[2] === "--fixture",
    });
    console.log(JSON.stringify({ stage: "dist", files, bytes }));
  } catch {
    console.error("DIST_CHECK_FAILED");
    process.exitCode = 1;
  }
}
