import { expect, test } from "bun:test";
import { homedir } from "node:os";
import { join } from "node:path";
import { getConfigDir } from "../../src/config/config-dir";
import { configDiagnosticsFromRaw } from "../../src/config/diagnostics";
import { getDefaultConfig } from "../../src/config/proxy-env";
import { DEFAULT_WORKFLOW_BUDGET_POLICY } from "../../src/lib/workflow-budget";
import { resolveWorkflowBudgetPolicy } from "../../src/lib/workflow-budget-config";

test("one invalid workflow ceiling discards the disk block without changing other settings", () => {
  const raw = { ...getDefaultConfig(), port: 2345, workflowBudget: { maxConcurrentChildren: 3, maxPhysicalSends: 0 } };
  const result = configDiagnosticsFromRaw(JSON.stringify(raw));
  expect(result.config.port).toBe(2345);
  expect(resolveWorkflowBudgetPolicy(result.config)).toEqual(DEFAULT_WORKFLOW_BUDGET_POLICY);
  expect(result.warnings?.join(" ")).toContain("workflowBudget ignored");
});

test("changing or clearing a tilde home override does not retain the previous root", () => {
  const previous = process.env.OPENCODEX_HOME;
  try {
    process.env.OPENCODEX_HOME = "  ~/fixture one  ";
    expect(getConfigDir()).toBe(join(homedir(), "fixture one"));
    process.env.OPENCODEX_HOME = "~\\fixture two";
    expect(getConfigDir()).toBe(join(homedir(), "fixture two"));
    process.env.OPENCODEX_HOME = "   ";
    expect(getConfigDir()).toBe(join(homedir(), ".opencodex"));
  } finally {
    if (previous === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = previous;
  }
});
