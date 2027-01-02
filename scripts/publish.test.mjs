import test from "node:test";
import assert from "node:assert/strict";
import {
  assertRun,
  pagesClient,
  preflight,
  publish,
  verifySite,
} from "./publish.mjs";
import { digest } from "./check-dist.mjs";

const env = {
  GITHUB_EVENT_NAME: "schedule",
  GITHUB_REF: "refs/heads/main",
  GITHUB_SHA: "a".repeat(40),
  GITHUB_RUN_ID: "12345",
  GITHUB_RUN_ATTEMPT: "2",
  REPO_PRIVATE: "false",
  DEPLOY_ENABLED: "true",
  SCHEDULE_ENABLED: "true",
  MODE: "refresh",
  CLOUDFLARE_PROJECT_NAME: "techbrief",
  PAGES_ORIGIN: "https://techbrief.pages.dev",
  CLOUDFLARE_ACCOUNT_ID: "b".repeat(32),
  CLOUDFLARE_API_TOKEN: "fake",
  PAGES_PRODUCTION_ID: "old",
};
const deployment = (id, marker = "techbrief-12345-2") => ({
  id,
  environment: "production",
  deployment_trigger: {
    metadata: {
      branch: "main",
      commit_message: marker,
      commit_hash: env.GITHUB_SHA,
    },
  },
});
const project = (current) => ({
  name: "techbrief",
  subdomain: "techbrief.pages.dev",
  production_branch: "main",
  canonical_deployment: current,
});
function setup(overrides = {}) {
  const rollbackCalls = [];
  let current = deployment("old");
  const input = {
    env: { ...env },
    wait: async () => {},
    head: async () => env.GITHUB_SHA,
    api: {
      project: async () => project(current),
      empty: async () => !current,
      rollback: async (id) => {
        rollbackCalls.push(id);
        current = deployment(id);
      },
    },
    inspect: async () => ({ files: 6, bytes: 300, hashes: {} }),
    upload: async () => {
      current = deployment("new");
      return "new";
    },
    verify: async () => {},
    verifyRollback: async () => {},
    ...overrides,
  };
  return {
    input,
    rollbackCalls,
    set: (d) => {
      current = d;
    },
  };
}

test("production requires public main, latest HEAD, enabled flags and scheduled refresh only", () => {
  assertRun(env, env.GITHUB_SHA);
  for (const values of [
    { REPO_PRIVATE: "true" },
    { GITHUB_EVENT_NAME: "pull_request" },
    { GITHUB_SHA: "stale" },
    { DEPLOY_ENABLED: "" },
    { SCHEDULE_ENABLED: "false" },
    { MODE: "migrate" },
    {
      GITHUB_EVENT_NAME: "workflow_dispatch",
      GITHUB_REF: "refs/heads/deploy-free",
    },
  ])
    assert.throws(() => assertRun({ ...env, ...values }, env.GITHUB_SHA));
  for (const MODE of ["bootstrap", "migrate", "refresh", "rebuild"])
    assertRun(
      {
        ...env,
        GITHUB_EVENT_NAME: "workflow_dispatch",
        SCHEDULE_ENABLED: "false",
        MODE,
      },
      env.GITHUB_SHA,
    );
});

test("bootstrap requires a verified empty Direct Upload project", async () => {
  const { input, set } = setup();
  assert.equal(await preflight(input.env, input.api), "old");
  input.env.MODE = "bootstrap";
  await assert.rejects(preflight(input.env, input.api));
  set(null);
  assert.equal(await preflight(input.env, input.api), "none");
  input.api.empty = async () => false;
  await assert.rejects(preflight(input.env, input.api));
  input.env.MODE = "refresh";
  for (const changes of [
    { production_branch: "dev" },
    { subdomain: "wrong.pages.dev" },
    { source: { type: "github" } },
  ]) {
    input.api.project = async () => ({
      ...project(deployment("old")),
      ...changes,
    });
    await assert.rejects(preflight(input.env, input.api));
  }
});

test("no upload on stale HEAD, failed check or another deployment", async () => {
  let uploads = 0;
  for (const changes of [
    { head: async () => "stale" },
    {
      inspect: async () => {
        throw Error();
      },
    },
    { env: { ...env, PAGES_PRODUCTION_ID: "different" } },
  ]) {
    const { input } = setup({
      ...changes,
      upload: async () => {
        uploads++;
      },
    });
    await assert.rejects(publish(input));
  }
  assert.equal(uploads, 0);
});

test("slow alias retries once then succeeds without rollback", async () => {
  let attempts = 0;
  const { input, rollbackCalls } = setup({
    verify: async () => {
      if (!attempts++) throw Error();
    },
  });
  assert.equal((await publish(input)).id, "new");
  assert.equal(attempts, 2);
  assert.deepEqual(rollbackCalls, []);
});

test("confirmed bad deployment rolls back once and still fails", async () => {
  const { input, rollbackCalls } = setup({
    verify: async () => {
      throw Error();
    },
  });
  await assert.rejects(publish(input), /RESTORED/);
  assert.deepEqual(rollbackCalls, ["old"]);
});

test("a concurrent publish during verification cannot be reported as our success", async () => {
  const { input, rollbackCalls, set } = setup();
  input.verify = async () => set(deployment("external", "other"));
  await assert.rejects(publish(input), /MANUAL_CHECK/);
  assert.deepEqual(rollbackCalls, []);
});

test("a rollback with no confirmed result keeps the release pending", async () => {
  const { input } = setup({
    verify: async () => {
      throw Error();
    },
  });
  let attempts = 0;
  input.api.rollback = async () => {
    attempts++;
    throw Error("unavailable");
  };
  await assert.rejects(publish(input), /RECOVERY_UNCONFIRMED/);
  assert.equal(attempts, 1);
});

test("lost upload response checks active release without retrying upload", async () => {
  const { input, rollbackCalls, set } = setup();
  let uploads = 0;
  input.upload = async () => {
    uploads++;
    set(deployment("new"));
    throw Error("timeout");
  };
  await assert.rejects(publish(input), /RESTORED/);
  assert.deepEqual(rollbackCalls, ["old"]);
  assert.equal(uploads, 1);
});

test("failed upload with unchanged production never rolls back", async () => {
  const { input, rollbackCalls } = setup({
    upload: async () => {
      throw Error("network");
    },
  });
  await assert.rejects(publish(input));
  assert.deepEqual(rollbackCalls, []);
});

test("first deployment or conflicting owner or ID require manual recovery", async () => {
  for (const other of [
    null,
    deployment("new", "another run"),
    deployment("other"),
  ]) {
    const { input, rollbackCalls, set } = setup();
    if (!other) {
      set(null);
      Object.assign(input.env, {
        MODE: "bootstrap",
        GITHUB_EVENT_NAME: "workflow_dispatch",
        PAGES_PRODUCTION_ID: "none",
      });
    }
    input.verify = async () => {
      if (other) set(other);
      throw Error();
    };
    await assert.rejects(publish(input));
    assert.equal(rollbackCalls.length, 0);
  }
});

test("checks exact production bytes and never sends credentials to the website", async () => {
  const hashes = {
    "/data/index.json": digest("index"),
    "/data/blocks/1.json": digest("block"),
    "/articles/49": digest("html"),
  };
  const calls = [];
  await verifySite(env.PAGES_ORIGIN, hashes, async (url, options) => {
    calls.push(url);
    assert.equal(options.headers, undefined);
    assert.equal(options.redirect, "error");
    return new Response(["index", "block", "html"][calls.length - 1]);
  });
  assert.equal(calls.length, 3);
  await assert.rejects(
    verifySite(env.PAGES_ORIGIN, hashes, async () => new Response("<html>")),
  );
});

test("Cloudflare client scopes the token, retries reads and never repeats rollback", async () => {
  const calls = [];
  const api = pagesClient(
    env,
    async (url, options) => {
      calls.push(options.method);
      assert.ok(
        url.startsWith(
          "https://api.cloudflare.com/client/v4/accounts/" +
            env.CLOUDFLARE_ACCOUNT_ID +
            "/pages/projects/techbrief",
        ),
      );
      assert.equal(options.redirect, "error");
      assert.equal(options.headers.Authorization, "Bearer fake");
      if (calls.length === 2)
        return Response.json({
          success: true,
          result: project(deployment("old")),
        });
      return new Response("private detail", { status: 503 });
    },
    async () => {},
  );
  assert.equal((await api.project()).name, "techbrief");
  await assert.rejects(api.rollback("old"));
  assert.deepEqual(calls, ["GET", "GET", "POST"]);
});

test("alias still stale after two reads can converge before rollback", async () => {
  let reads = 0;
  const delays = [];
  const { input, rollbackCalls } = setup({
    wait: async (ms) => delays.push(ms),
    verify: async () => {
      if (++reads < 4) throw Error("stale");
    },
  });
  assert.equal((await publish(input)).id, "new");
  assert.deepEqual(delays, [2000, 4000, 8000]);
  assert.deepEqual(rollbackCalls, []);
});

test("deploy failure retains safe phase after verified recovery", async () => {
  const { input } = setup({
    verify: async () => {
      throw Error("private");
    },
  });
  await assert.rejects(publish(input), {
    message: "RESTORED",
    phase: "verify",
  });
});

test("an unverified restored site never authorizes clearing the lock", async () => {
  const { input } = setup({
    verify: async () => {
      throw Error();
    },
    verifyRollback: async () => {
      throw Error();
    },
  });
  await assert.rejects(publish(input), /RECOVERY_UNCONFIRMED/);
});
