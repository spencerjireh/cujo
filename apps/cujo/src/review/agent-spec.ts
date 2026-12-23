import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentSpec, ModelParams, ReasoningEffort } from "@cujo/harness-contract";
import type { PullRequestInfo } from "../clients/github";
import type { ReadySettings } from "../settings";
import type { BuildFacts } from "./build-facts";
import type { CachedDetonation } from "./detonation-cache";
import type { Instructions } from "./instructions";
import type { ReviewPackage } from "./prepare";

const MANIFESTS = [
  /(^|\/)requirements[^/]*\.txt$/,
  /(^|\/)pyproject\.toml$/,
  /(^|\/)setup\.(py|cfg)$/,
  /(^|\/)Pipfile(\.lock)?$/,
  /(^|\/)uv\.lock$/,
  /(^|\/)package(-lock)?\.json$/,
  /(^|\/)pnpm-lock\.yaml$/,
  /(^|\/)yarn\.lock$/,
  /(^|\/)Cargo\.(toml|lock)$/,
  /(^|\/)go\.(mod|sum)$/,
  /(^|\/)Gemfile(\.lock)?$/,
];

export function manifestChanged(files: readonly string[]): boolean {
  return files.some((f) => MANIFESTS.some((re) => re.test(f)));
}

const DOCS_EXTENSIONS = /\.(md|txt|rst|adoc|asciidoc)$/i;
const DOCS_BASENAMES =
  /^(LICENSE|LICENCE|CHANGELOG|AUTHORS|CONTRIBUTORS|CODEOWNERS|NOTICE)(\..*)?$/i;

/**
 * True when every changed file is documentation — prose that cannot break a
 * build, a test, or a dependency. The agent uses this to choose
 * `post_advisory_review` over `post_blocking_review` (decision 79).
 *
 * An empty list is not docs-only: a PR with no files is a metadata change,
 * and treating it as advisory would hide a label or title manipulation from
 * a review that was meant to judge it.
 *
 * A file that matches `MANIFESTS` is never documentation, even if its
 * extension looks like prose (`requirements.txt`).
 */
export function isDocsOnly(files: readonly string[]): boolean {
  if (files.length === 0) return false;
  return files.every(isDocsPath);
}

/** One file of `isDocsOnly`'s rule; the diff review ranks by it (Contract 11). */
export function isDocsPath(path: string): boolean {
  if (MANIFESTS.some((re) => re.test(path))) return false;
  const base = path.split("/").pop() ?? "";
  return DOCS_EXTENSIONS.test(base) || DOCS_BASENAMES.test(base);
}

/** A dependency lockfile: never worth a model's reading, always worth naming. */
export function isLockfilePath(path: string): boolean {
  return /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|uv\.lock|Pipfile\.lock|Cargo\.lock|go\.sum|Gemfile\.lock|composer\.lock|poetry\.lock)$/.test(
    path,
  );
}

/**
 * The rubric lives in agent/SKILL.md at the repo root so a reader can review
 * it as prose. The Dockerfile copies it next to dist/.
 *
 * The candidates are a chain, not alternatives, and two of them are load
 * bearing for different environments: the four-level one is this source file
 * reaching the repo root in dev and test, and the one-level one is the bundle
 * at /app/dist reaching /app/agent in the container. Neither covers the other,
 * so neither may be dropped when this file moves.
 */
export function loadRubric(name = "SKILL.md"): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    // src/review -> apps/cujo/src -> apps/cujo -> apps -> repo root.
    resolve(here, `../../../../agent/${name}`),
    // dist -> /app, which is where the Dockerfile puts agent/.
    resolve(here, `../agent/${name}`),
    resolve(here, `agent/${name}`),
    resolve(process.cwd(), `agent/${name}`),
  ];
  for (const path of candidates) {
    try {
      return readFileSync(path, "utf8");
    } catch {
      // Try the next location.
    }
  }
  throw new Error(`agent/${name} not found`);
}

/**
 * A digest of the instructions a spec would hand a session.
 *
 * Of the substituted string, not of `agent/SKILL.md` on disk: the tarball URL
 * is spliced in by `buildAgentSpec`, so two deploys pointing at different
 * sensor code are two different rubrics and have to hash differently.
 *
 * Recorded on a run so a verdict can be traced to the wording that produced it.
 * See `RunRecord.rubricSha256` for the caveat about which session that is
 * actually true of.
 */
/**
 * The rubric each check's sub-agent reads (decision 165): the common page
 * and its own, together a tenth of the parent's, since a fresh context
 * re-reads its system prompt on every message. Keyed by the name the parent
 * spawns the check under, which is the name Cujo matches the thread on.
 */
const CHECK_RUBRICS = ["tests", "probes", "smoke", "detonation"] as const;

export function loadCheckRubrics(names: readonly string[] = CHECK_RUBRICS): Record<string, string> {
  const common = loadRubric("checks/COMMON.md");
  const out: Record<string, string> = {};
  for (const name of names) {
    out[name] = `${common}\n\n${loadRubric(`checks/${name.toUpperCase()}.md`)}`;
  }
  return out;
}

export function specFingerprint(spec: AgentSpec): string {
  const hash = createHash("sha256").update(spec.instructions ?? "");
  // The children's pages are part of what a session is handed, so a change
  // to one is a change to the digest the run is stamped with.
  for (const name of Object.keys(spec.subagents ?? {}).sort()) {
    hash.update(`\n--- ${name}\n`).update(spec.subagents?.[name] ?? "");
  }
  return hash.digest("hex");
}

/**
 * The spec defines the session the sandbox runs under, so it is the one place
 * a server-side secret could cross the trust boundary. It takes only the two
 * fields it needs rather than the whole `Config`, which turns a future
 * `...config` spread into a compile error instead of a leak.
 */
/**
 * The model both specs run under.
 *
 * **Every key in `params` is forwarded to the provider as-is**, so an unset
 * setting has to mean an absent key and never a default. A model that does not
 * reason answers an empty `reasoning_effort` with an error rather than a
 * default, and some reasoning models reject `temperature` outright or take only
 * `1` — and the failure that produces is the invisible one: the process boots,
 * `/readyz` is green, and every webhook answers 502. Nothing in CI catches it,
 * because the contract suite runs against a stub model provider.
 *
 * So `params` is omitted entirely when nothing is configured, and each key
 * appears only when a deploy asked for it. Determinism is worth having, but it
 * is worth having as something an operator turns on once they know their
 * provider accepts it.
 */
function modelRef(
  config: Pick<
    ReadySettings,
    "model" | "modelReasoningEffort" | "modelTemperature" | "modelMaxTokens"
  >,
): AgentSpec["model"] {
  const params: ModelParams = {
    ...(config.modelReasoningEffort
      ? { reasoningEffort: config.modelReasoningEffort as ReasoningEffort }
      : {}),
    // `!= null` and not a truthiness test: `temperature: 0` is the setting
    // somebody reaching for this most likely wants, and `0` is falsy.
    ...(config.modelTemperature != null ? { temperature: config.modelTemperature } : {}),
    ...(config.modelMaxTokens != null ? { maxTokens: config.modelMaxTokens } : {}),
  };
  return Object.keys(params).length > 0 ? { name: config.model, params } : { name: config.model };
}

export function buildAgentSpec(
  config: Pick<
    ReadySettings,
    "model" | "modelReasoningEffort" | "modelTemperature" | "modelMaxTokens" | "sandboxBudgetTokens"
  >,
  rubric = loadRubric(),
  subagents: Record<string, string> = loadCheckRubrics(),
): AgentSpec {
  return {
    model: modelRef(config),
    instructions: rubric,
    subagents,
    // Nothing is gated (decision 138). A block posts at once and the human
    // decision is the dismissal on the pull request, so no tool waits for a
    // person; the harness keeps its gate as a capability nobody names here.
    // Both empty lists mean what they say (decision 128).
    mcpServers: [
      { name: "github-mcp", requireApprovalForTools: [] },
      { name: "sandbox-mcp", requireApprovalForTools: [] },
    ],
    config: {
      // On: the parent holds four full check reports and then writes the review
      // body from them, and a context that overflows the model's window is a
      // turn that ends in an error rather than a review. The harness compacts
      // against the window the provider manifest declares (decision 129) and
      // logs when it does; the hard rules survive it either way, because Cujo
      // re-derives those from the reports on its own side.
      compaction: { enabled: true },
      iterationLimit: 150,
      // The clock was the only ceiling on a sandbox run's spend (decision
      // 165); this is the other, at the fixture's p90 plus headroom. A turn
      // past it ends as an error carrying what it measured.
      tokenBudget: config.sandboxBudgetTokens,
    },
  };
}

/**
 * The diff review (decision 133, Contract 11): the parent reads a prepared
 * package and posts one advisory review, on a session with no sandbox.
 *
 * `github-mcp` and nothing else, ungated. There is no `sandbox-mcp` on this
 * session, so the untrusted text this agent reads — the diff, the standards
 * files — can at most waste a model turn; it cannot provision a box or run a
 * command. Nothing is gated, as on every spec since decision 138; a call to
 * the blocking tool is caught by the fold, not held by the harness.
 *
 * The model is `diffModel`. When it is the review model, the same params go
 * with it; when it is a different model, none do — the three sampling settings
 * were tuned for the other one, and `modelRef`'s warning about a rejected key
 * applies twice over to a model nobody has tried them on.
 */
/**
 * The judge spec (decision 161): the sandbox spec on `JUDGE.md`. Both MCP
 * servers, since the parent still probes on the box the executor handed it
 * and posts through github-mcp; a lower iteration limit, since setup and
 * the tests are no longer its turns to spend.
 */
export function buildJudgeSpec(
  config: Pick<
    ReadySettings,
    "model" | "modelReasoningEffort" | "modelTemperature" | "modelMaxTokens" | "sandboxBudgetTokens"
  >,
  rubric = loadRubric("JUDGE.md"),
  subagents: Record<string, string> = loadCheckRubrics(["probes", "smoke", "detonation"]),
): AgentSpec {
  return {
    model: modelRef(config),
    instructions: rubric,
    mcpServers: [
      { name: "github-mcp", requireApprovalForTools: [] },
      { name: "sandbox-mcp", requireApprovalForTools: [] },
    ],
    subagents,
    config: {
      compaction: { enabled: true },
      iterationLimit: 80,
      tokenBudget: config.sandboxBudgetTokens,
    },
  };
}

export function buildDiffSpec(
  config: Pick<
    ReadySettings,
    | "model"
    | "modelReasoningEffort"
    | "modelTemperature"
    | "modelMaxTokens"
    | "diffModel"
    | "diffBudgetTokens"
  >,
  rubric = loadRubric("DIFF.md"),
): AgentSpec {
  return {
    model: config.diffModel === config.model ? modelRef(config) : { name: config.diffModel },
    instructions: rubric,
    mcpServers: [{ name: "github-mcp", requireApprovalForTools: [] }],
    config: {
      // Off: the package is the whole context and it was cut to a cap before
      // the model saw it, so an overflow is a misconfigured cap and worth
      // failing loudly, not a brief to summarise away.
      compaction: { enabled: false },
      // One reading and one call. The ceiling is for a model that loops on a
      // refused anchor; the budget below is the one that bounds the spend.
      iterationLimit: 12,
      tokenBudget: config.diffBudgetTokens,
    },
  };
}

/**
 * The agent that answers `@cujo-guard` (Design 3).
 *
 * Two differences from the reviewer, and both are the design:
 *
 * `mcpServers: []` — **no review tools at all**, structurally rather than by
 * prose. The message this agent reads was written by whoever could reach the
 * pull request, so it is an untrusted-instruction channel published to the
 * internet. With no tool that can write to GitHub, the worst a prompt injection
 * achieves is a wasted sandbox. `apps/cujo` posts the reply itself, after the
 * turn ends, from the final assistant message.
 *
 * The sandbox tools stay. Re-execution is the whole point — every other
 * review bot can re-read a diff, and only this one still has the recipe — so
 * removing the sandbox would leave a conversation agent that can only
 * paraphrase the report it was handed.
 */
export function buildConverseSpec(
  config: Pick<
    ReadySettings,
    "model" | "modelReasoningEffort" | "modelTemperature" | "modelMaxTokens"
  >,
  rubric = loadRubric("CONVERSE.md"),
): AgentSpec {
  return {
    model: modelRef(config),
    instructions: rubric,
    // `sandbox-mcp` and nothing else. Conversation has no write tool and is
    // never the Runner (47), and that is unchanged: `github-mcp` is absent here,
    // so there is no tool on this session that can reach a pull request.
    // Re-execution is still the whole point of it, which is why the sandbox
    // tools are present at all.
    mcpServers: [{ name: "sandbox-mcp", requireApprovalForTools: [] }],
    config: {
      // No compaction: this answers one question against a brief already
      // collected, so it never holds the evidence a compaction would summarise
      // away, and an overflow is an answer worth failing loudly.
      compaction: { enabled: false },
      // Lower than the review's 150: this answers one question against a brief
      // that is already collected, and a conversation that needs a hundred
      // steps has misunderstood what it was asked.
      iterationLimit: 60,
    },
  };
}

/**
 * Contract 1 step 3: the single user message that starts a turn.
 *
 * `runId` is this run's id when it has a public page and `""` when it does not,
 * and the key is left out of the payload entirely in the second case
 * (decision 36). Omitting rather than sending `""` keeps one rule at both ends:
 * the key is absent and `run_id` is optional on the review tool, so a private
 * repo's review needs no special case anywhere downstream.
 *
 * It is an id rather than a URL so that nothing the agent reads in the pull
 * request can choose the host the review's footer points at; `github-mcp` owns
 * that.
 */
export function buildTurnMessage(
  pr: PullRequestInfo,
  runId = "",
  cached: readonly CachedDetonation[] = [],
  instructions: Instructions | null = null,
  /**
   * The staging ticket for a private repository (decision 158), or `""`. One
   * of `clone_url` and `staged` is in the brief and never both: a public
   * repository's box clones for itself, a private one's trees were copied in.
   */
  staged = "",
  /** The turn's ceiling, so the parent can bound its setup (decision 165); 0 omits it. */
  turnBudgetMs = 0,
  /**
   * How the services this change touches are built (decisions 170, 171).
   * Null in a composition that reads none, which is every test that predates
   * the block; the key is then absent and the brief reads as it always did.
   */
  buildFacts: BuildFacts | null = null,
): string {
  const docsOnly = isDocsOnly(pr.changedFiles);
  const payload = {
    repo: pr.repo,
    pr_number: pr.prNumber,
    pr_title: pr.title,
    pr_body: pr.body,
    base_sha: pr.baseSha,
    head_sha: pr.headSha,
    ...(staged ? { staged } : { clone_url: pr.cloneUrl }),
    ...(turnBudgetMs > 0 ? { turn_budget_ms: turnBudgetMs } : {}),
    changed_files: pr.changedFiles,
    manifest_changed: manifestChanged(pr.changedFiles),
    ...(docsOnly ? { docs_only: true } : {}),
    ...(runId ? { run_id: runId } : {}),
    // Detonations this instance already ran for exact specifiers this head
    // adds (decision 145). Omitted when empty, like the two above, so a
    // brief with nothing cached reads as it always did.
    ...(cached.length > 0 ? { detonation_cached: cached } : {}),
    // The owner's own guidance for this repository (decision 155), when
    // there is any. Omitted when there is none, like the keys above.
    ...(instructions ? { instructions } : {}),
    ...(buildFacts ? { build_facts: buildFacts } : {}),
  };
  return `Review this pull request. Input:\n\`\`\`json\n${JSON.stringify(payload, null, 2)}\n\`\`\``;
}

/** What the judge's brief carries beyond the sandbox brief (decision 161). */
export interface JudgeBrief {
  sandbox: { id: string; env: Record<string, string> };
  policy: { install?: string; test?: string; boot?: string; smoke?: string[] };
  /** Each executed check's envelope, cut to `reportBytes` for the brief. */
  executed: readonly { check: string; report: unknown }[];
  coverage: {
    ran: { check: string; note: string }[];
    skipped: { check: string; reason: string }[];
  };
}

/**
 * The judge run's single user message (decision 161): the sandbox brief with
 * no clone URL and no ticket — the box is prepared — plus the box, the
 * policy, the executed reports and the coverage they earn. A report is cut
 * to `reportBytes` on its JSON text with a `truncated` flag beside it; the
 * fold read the whole from the store, so a cut here costs the model context
 * and the run nothing.
 */
export function buildJudgeTurnMessage(
  pr: PullRequestInfo,
  runId: string,
  instructions: Instructions | null,
  judge: JudgeBrief,
  reportBytes: number,
  /** As on the sandbox brief (decisions 170, 171); null in a composition with none. */
  buildFacts: BuildFacts | null = null,
): string {
  const docsOnly = isDocsOnly(pr.changedFiles);
  const executed: Record<string, { report: unknown; truncated: boolean }> = {};
  for (const entry of judge.executed) {
    const text = JSON.stringify(entry.report);
    const truncated = Buffer.byteLength(text, "utf8") > reportBytes;
    executed[entry.check] = truncated
      ? { report: cutJson(text, reportBytes), truncated }
      : { report: entry.report, truncated };
  }
  const payload = {
    repo: pr.repo,
    pr_number: pr.prNumber,
    pr_title: pr.title,
    pr_body: pr.body,
    base_sha: pr.baseSha,
    head_sha: pr.headSha,
    changed_files: pr.changedFiles,
    manifest_changed: manifestChanged(pr.changedFiles),
    ...(docsOnly ? { docs_only: true } : {}),
    ...(runId ? { run_id: runId } : {}),
    ...(instructions ? { instructions } : {}),
    ...(buildFacts ? { build_facts: buildFacts } : {}),
    sandbox: judge.sandbox,
    policy: judge.policy,
    executed,
    coverage: judge.coverage,
  };
  return `Review this pull request. Input:\n\`\`\`json\n${JSON.stringify(payload, null, 2)}\n\`\`\``;
}

/** The first `bytes` of a report's JSON, as a string the model can still read. */
function cutJson(text: string, bytes: number): string {
  return `${Buffer.from(text, "utf8").subarray(0, bytes).toString("utf8")}…`;
}

/**
 * The diff review's single user message (Contract 11): the package `prepare`
 * built, under the same fence and the same `run_id` rule as above. No
 * `clone_url` — this session has nothing to clone with and the URL would be
 * the one host name in the brief — and no author: the review is about the
 * change, and a login in the brief is a person for the model to address.
 */
export function buildDiffTurnMessage(pkg: ReviewPackage, runId = ""): string {
  const docsOnly = isDocsOnly(pkg.pr.changedFiles);
  const payload = {
    repo: pkg.pr.repo,
    pr_number: pkg.pr.prNumber,
    pr_title: pkg.pr.title,
    pr_body: pkg.pr.body,
    base_sha: pkg.pr.baseSha,
    head_sha: pkg.pr.headSha,
    manifest_changed: manifestChanged(pkg.pr.changedFiles),
    ...(docsOnly ? { docs_only: true } : {}),
    ...(runId ? { run_id: runId } : {}),
    standards: pkg.standards,
    ...(pkg.instructions ? { instructions: pkg.instructions } : {}),
    diff: {
      files: pkg.diff.kept,
      omitted: pkg.diff.omitted,
      bytes: pkg.diff.bytes,
      cap: pkg.diff.cap,
    },
    build_facts: pkg.buildFacts,
    previous_findings: pkg.previousFindings,
  };
  return `Review this pull request by reading it. Input:\n\`\`\`json\n${JSON.stringify(payload, null, 2)}\n\`\`\``;
}
