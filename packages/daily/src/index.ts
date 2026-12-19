import { input, main, textInput } from "@scarecrow173/actions-core/runner";
import { createGitHubClient, execute } from "./engine.ts";

await main(["schedule", "workflow_dispatch"], async (context) => {
  const { env, proof, workflow, dryRun, repo, token, fetchImpl, branch } = context;
  const budget = input(env, "max-auto-dispatches", "2");
  if (!/^(?:[0-9]|1[0-9]|20)$/.test(budget)) throw new Error("Invalid max-auto-dispatches");

  const { report, exitCode } = await execute({
    repo,
    client: createGitHubClient({ repo, token, proof, fetchImpl }),
    proof,
    workflow,
    mainRef: branch,
    dryRun,
    expectedShaInput: textInput(
      input(env, "expected-sha-input", "expected_sha"), "expected-sha-input", /^[A-Za-z0-9_-]+$/,
    ),
    maxAutoDispatches: Number(budget),
    maxPages: 10,
    maxRechecks: 2,
    autoActors: ["github-actions[bot]"],
    confirmTimeoutMs: 120000,
    confirmIntervalMs: 15000,
    sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
    now: () => new Date().toISOString(),
  });
  return { report, exitCode, decision: report.outcome, confirmedRun: report.dispatch?.confirmedRun };
});
