import { execFileSync, type ExecFileSyncOptionsWithStringEncoding } from "node:child_process";
import { input, main, textInput } from "@scarecrow173/actions-core/runner";
import { makeGhClient, run, validateTrackerHistoryPolicy } from "./engine.ts";

function allowedEvents(raw: string): string[] {
  const events = raw.split(",").map(event => event.trim());
  const supported = ["workflow_dispatch", "schedule", "push"];
  if (!events.length || events.some(event => !supported.includes(event)) ||
      new Set(events).size !== events.length) throw new Error("Invalid allowed-events");
  return events;
}

await main(["workflow_run", "schedule", "workflow_dispatch"], async (context) => {
  const { env, proof, workflow, dryRun, repo, token, branch, event, payload } = context;
  // Separate the rules for recognizing proof from the rules for applying it
  // to old issue history. Neither half may silently fall back to defaults.
  const rawHistory = input(env, "history-policy", "");
  const historyPolicy = rawHistory === "" ? undefined : validateTrackerHistoryPolicy(JSON.parse(rawHistory));
  if (Boolean(proof.profile.generations) !== Boolean(historyPolicy)) {
    throw new Error("Invalid history-policy");
  }
  const workflowName = textInput(input(env, "workflow-name", ""), "workflow-name", /^[^\x00-\x1f\x7f]+$/);
  const label = textInput(input(env, "issue-label", "ci-failure"), "issue-label", /^[A-Za-z0-9][A-Za-z0-9._ -]{0,49}$/);
  const subject = input(env, "issue-subject", "");
  const scope = {
    repo, workflow: workflowName, workflowFile: workflow, branch, label,
    ...(subject ? { title: textInput(subject, "issue-subject", /^[^\x00-\x1f\x7f`|]{1,60}$/) } : {}),
    allowedEvents: allowedEvents(input(env, "allowed-events", "workflow_dispatch,push")),
  };
  const execFile = (file: string, args: string[], options: ExecFileSyncOptionsWithStringEncoding) =>
    execFileSync(file, args, {
      ...options,
      env: { PATH: env.PATH, HOME: env.HOME, GH_HOST: "github.com", GH_TOKEN: token, GH_PROMPT_DISABLED: "1", NO_COLOR: "1" },
    });
  const report = await run({
    payload: event === "workflow_run" ? payload : null,
    client: makeGhClient({ repo, proof, execFile }),
    scope, proof, historyPolicy, reconcile: event !== "workflow_run", dryRun,
  });
  return { report, exitCode: 0, decision: report.effective?.kind ?? "ignored" };
});
