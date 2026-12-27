import { appendFile, readFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { checkDist, digest } from "./check-dist.mjs";

const waitForAlias = () => sleep(2000);
const marker = (env) =>
  "techbrief-" + env.GITHUB_RUN_ID + "-" + env.GITHUB_RUN_ATTEMPT;
const validId = (id) =>
  typeof id === "string" && /^[a-zA-Z0-9-]{1,100}$/.test(id);

function check(ok) {
  if (!ok) throw new Error("RELEASE_CHECK_FAILED");
}

export function assertRun(env, head) {
  const allowed =
    env.GITHUB_EVENT_NAME === "workflow_dispatch"
      ? ["migrate", "bootstrap", "refresh", "rebuild"].includes(env.MODE)
      : env.GITHUB_EVENT_NAME === "schedule" &&
        env.SCHEDULE_ENABLED === "true" &&
        env.MODE === "refresh";
  check(
    allowed &&
      env.DEPLOY_ENABLED === "true" &&
      env.REPO_PRIVATE === "false" &&
      env.GITHUB_REF === "refs/heads/main" &&
      /^[0-9a-f]{40}$/.test(head) &&
      env.GITHUB_SHA === head &&
      /^techbrief-\d+-\d+$/.test(marker(env)),
  );
}

async function retryRead(read, wait) {
  try {
    return await read();
  } catch (error) {
    if (error.permanent) throw error;
    await wait();
    return read();
  }
}

async function request(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok)
    throw Object.assign(new Error("HTTP_ERROR"), {
      permanent: response.status < 500 && response.status !== 408,
    });
  return response;
}

async function mainHead() {
  const url =
    "https://api.github.com/repos/" +
    process.env.GITHUB_REPOSITORY +
    "/git/ref/heads/main";
  return retryRead(
    async () => (await (await request(url)).json()).object.sha,
    waitForAlias,
  );
}

export function pagesClient(env, send = request, wait = waitForAlias) {
  const {
    CLOUDFLARE_ACCOUNT_ID: account,
    CLOUDFLARE_PROJECT_NAME: name,
    CLOUDFLARE_API_TOKEN: token,
  } = env;
  check(token && /^[a-f0-9]{32}$/i.test(account) && /^[a-z0-9-]+$/.test(name));
  const base =
    "https://api.cloudflare.com/client/v4/accounts/" +
    account +
    "/pages/projects/" +
    name;
  async function call(path, method = "GET") {
    const response = await send(base + path, {
      method,
      headers: { Authorization: "Bearer " + token },
      redirect: "error",
    });
    check(response.ok);
    const body = await response.json();
    check(body.success && body.result);
    return body.result;
  }
  return {
    project: (retry = true) =>
      retry ? retryRead(() => call(""), wait) : call(""),
    empty: async () => {
      const list = await retryRead(() => call("/deployments"), wait);
      return Array.isArray(list) && list.length === 0;
    },
    rollback: (id) => call("/deployments/" + id + "/rollback", "POST"),
  };
}

async function production(env, api, retry = true) {
  const project = await api.project(retry);
  check(
    project.name === env.CLOUDFLARE_PROJECT_NAME &&
      !project.source?.type &&
      project.production_branch === "main" &&
      /^[a-z0-9-]+\.pages\.dev$/.test(project.subdomain) &&
      env.PAGES_ORIGIN === "https://" + project.subdomain,
  );
  const active = project.canonical_deployment;
  if (active)
    check(
      validId(active.id) &&
        active.id !== "none" &&
        active.environment === "production",
    );
  return active;
}

export async function preflight(env, api) {
  const current = await production(env, api);
  if (env.MODE === "bootstrap") {
    check(!current && (await api.empty()));
    return "none";
  }
  check(current && ["refresh", "rebuild"].includes(env.MODE));
  return current.id;
}

export async function verifySite(origin, hashes, send = request) {
  for (const [path, hash] of Object.entries(hashes)) {
    const result = await send(origin + path, {
      redirect: "error",
      cache: "no-cache",
    });
    check(
      result.ok && digest(Buffer.from(await result.arrayBuffer())) === hash,
    );
  }
}

async function upload(env) {
  const output = join(env.RUNNER_TEMP, marker(env) + ".jsonl");
  await promisify(execFile)(
    "pnpm",
    [
      "exec",
      "wrangler",
      "pages",
      "deploy",
      "apps/web/dist",
      "--project-name",
      env.CLOUDFLARE_PROJECT_NAME,
      "--branch",
      "main",
      "--commit-message",
      marker(env),
      "--commit-hash",
      env.GITHUB_SHA,
    ],
    {
      timeout: 180_000,
      env: {
        ...env,
        WRANGLER_SEND_METRICS: "false",
        WRANGLER_OUTPUT_FILE_PATH: output,
      },
    },
  );
  const rows = (await readFile(output, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const result = rows.find(
    (row) =>
      row.type === "pages-deploy" &&
      row.pages_project === env.CLOUDFLARE_PROJECT_NAME,
  );
  check(validId(result?.deployment_id));
  return result.deployment_id;
}

function owned(active, env, id) {
  const meta = active?.deployment_trigger?.metadata;
  return (
    active &&
    active.id !== env.PAGES_PRODUCTION_ID &&
    (!id || active.id === id) &&
    meta?.commit_message === marker(env) &&
    meta.commit_hash === env.GITHUB_SHA &&
    meta.branch === "main"
  );
}

export async function publish({
  env,
  api,
  head = mainHead,
  inspect = checkDist,
  upload: push = upload,
  verify = verifySite,
  wait = waitForAlias,
}) {
  const { files, bytes, hashes } = await inspect("apps/web/dist");
  const previous = env.PAGES_PRODUCTION_ID;
  check((await preflight(env, api)) === previous);
  assertRun(env, await head());
  let id;
  try {
    id = await push(env);
    check(validId(id));
    await retryRead(async () => {
      check(owned(await production(env, api, false), env, id));
      await verify(env.PAGES_ORIGIN, hashes);
    }, wait);
    check(owned(await production(env, api), env, id));
    return { id, files, bytes };
  } catch {
    // Even a timeout can leave a live deployment. Never repeat the upload.
    let status = "MANUAL_CHECK";
    try {
      const active = await production(env, api);
      if (previous !== "none" && owned(active, env, id)) {
        await api.rollback(previous);
        await retryRead(
          async () =>
            check((await production(env, api, false))?.id === previous),
          wait,
        );
        status = "RESTORED";
      }
    } catch {
      status = "RECOVERY_UNCONFIRMED";
    }
    throw new Error(status);
  }
}

async function report(message) {
  console.log(message);
  if (process.env.GITHUB_STEP_SUMMARY)
    await appendFile(process.env.GITHUB_STEP_SUMMARY, message + "\n\n");
}

async function main(env, command) {
  if (command === "guard") return assertRun(env, await mainHead());
  const api = pagesClient(env);
  if (command === "preflight") {
    const previous = await preflight(env, api);
    await appendFile(env.GITHUB_OUTPUT, "previous=" + previous + "\n");
    return report("Pages previous=" + previous);
  }
  check(command === "publish");
  const started = Date.now();
  const { id, files, bytes } = await publish({ env, api });
  await report(
    marker(env) +
      " verified deployment=" +
      id +
      " files=" +
      files +
      " bytes=" +
      bytes +
      " durationMs=" +
      (Date.now() - started),
  );
}

if (import.meta.main) {
  main(process.env, process.argv[2]).catch(async (error) => {
    process.exitCode = 1;
    const status = [
      "RESTORED",
      "MANUAL_CHECK",
      "RECOVERY_UNCONFIRMED",
    ].includes(error.message)
      ? error.message
      : "RELEASE_CHECK_FAILED";
    await report(marker(process.env) + " " + status);
  });
}
