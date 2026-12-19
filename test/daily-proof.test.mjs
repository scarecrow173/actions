import assert from "node:assert/strict";
import test from "node:test";
import { createGitHubClient, execute } from "../.test-build/actions/daily/engine.js";
import { createProof } from "../.test-build/shared/proof.js";

test("production REST reader and proof compose over a partial rerun", async () => {
  const proof = createProof({ workflowFile: "verify.yaml", checkoutStep: "Check SHA", requiredJobs: ["linux", "windows"] });
  const repo = "sample/work", sha = "a".repeat(40);
  const fullRun = {
    id: 7, head_sha: sha, head_branch: "stable", head_repository: { full_name: repo },
    event: "workflow_dispatch", path: ".github/workflows/verify.yaml@refs/heads/stable",
    run_attempt: 2, status: "completed", conclusion: "success",
    created_at: "2026-01-01T00:00:00Z", run_started_at: "2026-01-02T00:00:00Z",
  };
  const job = (name, id, run_attempt) => ({
    name, id, run_id: fullRun.id, run_attempt, head_sha: sha, status: "completed", conclusion: "success",
    steps: [{ name: "Check SHA", number: 1, status: "completed", conclusion: "success" }],
  });
  const a = job("linux", 31, 2), b = job("windows", 22, 1);
  let changeAttempt = false;
  const requests = [];
  const client = createGitHubClient({
    repo, token: "not-a-real-token", proof, fetchImpl: async (url, init) => {
      assert.equal(init.method, "GET");
      const target = new URL(url);
      requests.push(target.pathname + target.search);
      if (target.pathname.includes("/git/ref/")) return Response.json({ object: { sha } });
      if (target.pathname.endsWith("/workflows/verify.yaml/runs")) {
        assert.equal(target.searchParams.get("head_sha"), sha);
        return Response.json({ workflow_runs: [fullRun], total_count: 1 });
      }
      if (target.pathname.endsWith("/attempts/2/jobs")) return Response.json({ jobs: [a], total_count: 1 });
      if (target.pathname.endsWith("/runs/7/jobs")) return Response.json({ jobs: [a, b], total_count: 2 });
      if (target.pathname.endsWith("/runs/7")) return Response.json({ ...fullRun, run_attempt: changeAttempt ? 3 : 2 });
      assert.fail("unexpected GitHub REST request");
    },
  });
  const config = { repo, mainRef: "stable", workflow: "verify.yaml", proof, client };
  const good = await execute(config);
  assert.equal(good.outcome, "skip-verified");
  assert.deepEqual(requests.slice(-3), [
    "/repos/sample/work/actions/runs/7/attempts/2/jobs?per_page=100&page=1",
    "/repos/sample/work/actions/runs/7/jobs?filter=all&per_page=100&page=1",
    "/repos/sample/work/actions/runs/7",
  ]);
  changeAttempt = true;
  assert.equal((await execute(config)).outcome, "error");
});
