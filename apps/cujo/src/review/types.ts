/**
 * The run projection (docs/spec.md Contract 6). Everything here is derived from
 * harness events; the harness's event log stays the source of truth (decision
 * 18, as refined by 123).
 */

import type { RunLedger } from "./ledger";
import type { CheckTimings, SetupTimings } from "./timings";

export type RunStatus =
  | "running"
  | "clean"
  /**
   * A `post_blocking_review` posted: REQUEST_CHANGES on the pull request and
   * the `cujo/guard` check run failing on its head (decision 138). Terminal —
   * the review is on the pull request and nothing is followed — and a status
   * a person can move, with `/cujo dismiss`, as they can `error` and
   * `unproven`, whose checks fail too (decision 182). `approver` is null until
   * they do.
   */
  | "blocked"
  /**
   * A person lifted the block: the review is dismissed on GitHub, the check
   * run is neutral, and `approver` names who, as `github:<login>` (decision
   * 139). Terminal. Distinct from `clean`, which never blocked, and from
   * `superseded`, where a newer commit and not a person moved the run on.
   */
  | "dismissed"
  /**
   * The run did not finish: a turn failed, a sandbox could not be made, or a
   * report was unreadable. Terminal. The check run fails (decision 182): the
   * commit was not checked, and a check that said so with `neutral` would
   * count as passed where branch protection requires it.
   */
  | "error"
  /**
   * A review posted and not one check produced a report, so the run proved
   * nothing about the pull request (decision 107). Distinct from `clean`, which
   * the fold reached for this case until then, and distinct from `error`,
   * because Cujo did not fall over — it ran, posted, and had no evidence to
   * post. The two are opposite claims and a list view shows only the status.
   * The check run fails on both (decision 182), for the same reason.
   *
   * Terminal. `TERMINAL_STATUSES_SQL` in `store/db.ts` has to name it or the
   * partial index treats the run as active and refuses the next run on that
   * head.
   */
  | "unproven"
  /** A newer head on the same PR replaced this run before it finished. */
  | "superseded";

/**
 * The statuses a person may lift with `/cujo dismiss`: the ones whose
 * `cujo/guard` check fails (decisions 138, 182). `blocked` is a verdict;
 * `error` and `unproven` are the absence of one, and the check fails closed
 * on both, so the same dismissal has to reach them. One list, read by the
 * runner's refusal and by the store's claim, so the two cannot disagree.
 */
export const DISMISSABLE_STATUSES = ["blocked", "error", "unproven"] as const satisfies RunStatus[];

/**
 * The two reviews (decision 133). `sandbox` runs the pull request; `diff`
 * reads it. A run is one or the other for its whole life.
 */
export const REVIEW_MODES = ["sandbox", "diff"] as const;
export type ReviewMode = (typeof REVIEW_MODES)[number];

export const CHECK_NAMES = ["tests", "probes", "smoke", "detonation"] as const;
export type CheckName = (typeof CHECK_NAMES)[number];

/**
 * What a stretch of a run cost, in tokens.
 *
 * Two producers fill this in and they are not interchangeable. The run's total
 * comes from `TurnStateDone.metrics`, which the harness computes for the whole
 * turn and is the only place `reasoningTokens` and `costUsd` exist. A check's
 * share comes from summing the `usage` on its own thread's `model.message`
 * events, which is the only way to attribute anything per check.
 *
 * `messages` is the count that went into the sum, so a reader can tell a check
 * that cost nothing from one nothing was counted for. On the run's total it is
 * every message on every thread, counted by the fold as they arrive (decision
 * 141), since turn metrics carry no count.
 */
export interface UsageTotals {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Absent until some message or turn reports one. */
  reasoningTokens?: number;
  /** The harness's own estimate. Cujo keeps no price table (decision 53's spirit). */
  costUsd?: number;
  messages: number;
}

export interface CheckState {
  threadId: string;
  title: string;
  /** True when the title is one of the four check names. */
  isCheck: boolean;
  status: "running" | "done" | "error";
  report: unknown | null;
  error: string | null;
  /**
   * Event timestamps, taken from the thread's own `createdAt` rather than the
   * clock, so the fold stays pure and a rehydrated run keeps the timing it had.
   * The UI puts the four checks on one time axis with these.
   */
  startedAt: string | null;
  endedAt: string | null;
  /**
   * Why the sub-agent's final message ended, as the provider reported it —
   * `stop`, `length`, `tool_calls`, `content_filter`. Without it a report cut
   * off at the model's output limit is indistinguishable from one that was
   * never written: both parse to `null` and both land as `check_missing`, and
   * only one of them is a cap somebody should raise.
   *
   * Optional, and it must stay optional: `apps/web` mirrors this type by hand
   * and assigns its copy into this one, so a new required field here breaks a
   * build in another app. Absent on a projection stored before it existed.
   */
  finishReason?: string | null;
  /**
   * Whether the model returned a refusal instead of a report. A boolean and not
   * the text: the finding it produces is published, and a refusal can quote the
   * pull request it was reading — which would put model-chosen prose on a public
   * page by a route that never passed the sandbox's escaping.
   */
  refused?: boolean;
  /**
   * How many threads the rubric opened for this check's name, this one
   * included. 1 on the common path; 2 when the first sub-agent returned an
   * error rather than a report and the parent respawned it (decision 108).
   *
   * Recorded because a retry that is invisible is worse than no retry: a review
   * that says "the tests check returned no report" when the first attempt died
   * on a 429 and the second one worked is describing a run that did not happen.
   * A count and not a list of attempts, because what a reader needs is whether
   * this evidence came first time.
   *
   * Optional, and it must stay optional: `apps/web` mirrors this type by hand
   * and assigns its copy into this one, so a new required field here breaks a
   * build in another app. Absent on a projection stored before it existed,
   * which is read as 1.
   */
  attempts?: number;
  /** This check's own tokens, summed over its thread's model messages. */
  usage?: UsageTotals;
  /**
   * Where this check's time went. Stored rather than computed at serialize
   * time, because `http/public/` has an import allowlist its own test enforces
   * and the serializer is better off copying a field than reaching for a helper.
   */
  timings?: CheckTimings;
}

export interface ReviewComment {
  path: string;
  line: number;
  side?: "LEFT" | "RIGHT";
  body: string;
}

export type Severity = "info" | "warn" | "critical";

/**
 * Which Layer 1 rule produced a hard-rule finding. Present so the trusted side
 * can tell a correctness claim from a malice claim without matching on prose:
 * `tests_failed` says the pull request broke something, and the other four
 * accuse code of acting against the person running it. Optional because a
 * projection stored before this field existed rehydrates without it, and
 * because an agent finding has no rule at all.
 */
export type HardRule =
  | "tests_failed"
  | "decoy_read"
  | "decoy_in_egress"
  | "wrote_sensitive"
  | "egress_to_unknown_host"
  | "check_missing"
  // Not an accusation and not a defect: a sensor that was not watching, so the
  // clean report it produced is worth less than it looks. `warn`, like
  // `check_missing`, and for the same reason — it says the evidence is thin,
  // not that the code did anything.
  | "sensor_unarmed"
  // The report is not the shape it claims to be. Third in this family of three
  // — with `check_missing` and `sensor_unarmed` — and the same `warn` for the
  // same reason: it says something about the evidence, never about the code.
  //
  // It is purely additive. The rules still read the report it describes, field
  // by field and leniently, so a report that fails validation for one reason
  // still trips every tripwire the rest of it sets off. Anything else would let
  // a misplaced roll-up turn a `decoy_read` into silence.
  | "report_invalid";

/**
 * One finding (Contract 3). `source` says which layer produced it.
 *
 * `build_fact` is the trusted side reading how a service is packaged
 * (decision 170) — derived before the turn and merged the way a hard rule is,
 * so the model can add to it and cannot drop it. It is deliberately not a
 * `HardRule`: hard-rule findings are kept out of `previous_findings` because a
 * diff run cannot reproduce them, and a build fact is exactly the kind a diff
 * run reproduces on every head.
 */
export interface Finding {
  source: "hard_rule" | "agent" | "build_fact";
  check: string;
  severity: Severity;
  title: string;
  evidence: string;
  rule?: HardRule;
  path?: string;
  line?: number;
  side?: "LEFT" | "RIGHT";
}

/** The two review tools (Contract 4). Neither waits for anyone. */
type ReviewTool = "post_advisory_review" | "post_blocking_review";

export interface DraftedReview {
  tool: ReviewTool;
  toolCallId: string;
  /** What the model sent: one sentence since decision 74, prose before it. */
  body: string;
  /**
   * What `github-mcp` posted, reproduced here with the same renderer
   * (decision 74).
   *
   * `body` alone stopped being the review when the server started composing
   * it: a reader of the board would see the one-sentence lede where GitHub has
   * the verdict, the findings, the coverage and the egress. Two things differ
   * from the posted copy and neither is knowable here — the machine block's
   * `run_url` is null, because the board *is* that page, and no finding is
   * marked `(not in this diff)`, because the diff is not on this side.
   */
  composedBody: string;
  comments: ReviewComment[];
  /** The agent's own findings, as passed on the review tool call. */
  findings: unknown[];
}

export interface Projection {
  status: RunStatus;
  turnIds: string[];
  checks: CheckState[];
  /**
   * The review that reached the pull request. A recorded call is a posted
   * review: both tools post the moment the model calls them (decision 138).
   */
  review: DraftedReview | null;
  /** Hard-rule hits re-derived from the check reports (decision 21). */
  hardRuleHits: Finding[];
  /** Hard-rule hits merged with the agent's findings, critical first. */
  findings: Finding[];
  error: string | null;
  /** Final text of the parent thread, when the turn produced one. */
  summary: string | null;
  /**
   * What the whole run cost, summed over every `turn.done` on it — a run holds
   * more than one turn whenever a turn was retried.
   *
   * Taken from `TurnStateDone.metrics` rather than added up from the messages,
   * because the harness computes it and is the only side that knows the reasoning
   * tokens and the cost. Every field of `TurnMetrics` is optional there, so
   * anything absent contributes nothing rather than a zero.
   *
   * It arrives late and in a jump, which is expected and should not be
   * "fixed": the streamed `model.message` is a stub, and usage lands with the
   * persisted copy that `Runner.hydrate` fetches at the terminal event. So this
   * reads zero for most of a run and then fills in at the end.
   */
  usage: UsageTotals;
  /**
   * Where the run went before the first check existed (see `SetupTimings`).
   *
   * Required here and defaulted by `emptyProjection`, like `usage` — but read
   * defensively everywhere, because `getProjection` parses a stored blob
   * straight into this type and a projection written before this field existed
   * rehydrates without it, whatever the compiler believes.
   */
  setup: SetupTimings;
  /**
   * Where the tokens went, thread by thread, and the largest tool results
   * (see `RunLedger`, decision 141). Required and defaulted like `setup`, and
   * read defensively for the same reason: a projection stored before the
   * field existed rehydrates without it.
   */
  ledger: RunLedger;
}

export interface RunRecord {
  id: string;
  repo: string;
  prNumber: number;
  headSha: string;
  sessionId: string;
  turnIds: string[];
  status: RunStatus;
  /**
   * Who lifted a block and when (decision 138): `github:<login>` of the person
   * whose `/cujo dismiss` moved the run to `dismissed`, set by the claim that
   * makes a dismissal one person's. Both null on every other run. Never
   * served on the public plane, since a login is a person.
   */
  approver: string | null;
  decidedAt: string | null;
  /**
   * Was the repo public when this run was claimed (decision 34). The stored
   * column is nullable, and the unanswered case collapses to `false` here so
   * no consumer has to carry a third state; the read paths that matter filter
   * in SQL anyway.
   */
  isPublic: boolean;
  /**
   * The `X-GitHub-Delivery` of the webhook that claimed this run, or null for
   * a run claimed before the column existed. Every log line for the run
   * carries it as `ray`, which is what survives the request ending while the
   * run does not (decision 37). Published on the board since decision 57: it
   * is the id a reader needs to correlate what they are looking at with a log
   * line, and it authorizes nothing on its own.
   */
  deliveryId: string | null;
  /**
   * What the pull request says about itself: its title, and who opened it
   * (decision 55). Read from GitHub once when the run is claimed and joined
   * onto every run read, so a card and a run page name the same two parties
   * without either asking GitHub again.
   *
   * All three are null for a run recorded before the columns existed, or one
   * whose PR read never completed; `authorLogin` and `authorId` are also both
   * null when the account has since been deleted. Untrusted, like every other
   * string GitHub hands over.
   */
  /**
   * The model name and a SHA-256 of the instructions — `agent/SKILL.md` after
   * the tarball URL is substituted in, so it is the string a session would
   * actually be given — held by the process that claimed this run.
   *
   * **Read what that says carefully.** `buildAgentSpec` runs once at boot, and
   * a session is created once per pull request and then kept (decision 16). A
   * run claimed on a session three deploys old is stamped with *today's* model
   * and rubric, not the ones that session is pinned to. These describe the
   * configuration of the process that claimed the run, and describe the session
   * only when that process also created it.
   *
   * Both null for a run claimed before the columns existed. They name no person
   * and authorize nothing, so both are published (decision 34's test).
   */
  model: string | null;
  rubricSha256: string | null;
  /**
   * Which review this run is (decision 135): `sandbox` clones the pull
   * request into a box and runs the four checks; `diff` reads the diff against
   * the repository's own standards on the trusted side and never provisions
   * a sandbox. Resolved in `startRun` once the pull request has been read,
   * so a claimed row says `sandbox` until then, and a row from before the
   * column existed reads as `sandbox` too — the only review there was.
   */
  mode: ReviewMode;
  /**
   * The turn's token budget as stamped at start (decision 132), or null when
   * the spec carried none — every sandbox run, and every run from before the
   * column existed. Read beside `usage` on the run page.
   */
  budgetTokens: number | null;
  prTitle: string | null;
  prAuthorLogin: string | null;
  prAuthorId: number | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * A run's checks and findings reduced to what a list row can hold
 * (decision 65).
 *
 * `Projection` carries every sensor report in full, which is the right shape
 * for one run and the wrong one for a hundred: the public list would have to
 * parse a sensor report per row to answer "how long did tests take". This is
 * that answer, derived once by `deriveDigest` and stored beside the projection
 * it came from. It holds no fact the run's own detail route does not already
 * publish.
 */
export interface RunDigest {
  /**
   * Keyed by `CHECK_NAMES`. A missing key means the check never appeared,
   * which is not the same fact as a check that failed — `check_missing` is a
   * hard rule precisely because those two differ.
   */
  checks: Partial<Record<CheckName, DigestCheck>>;
  /** How many findings of each severity, at the time of the fold. */
  findings: Record<Severity, number>;
  /**
   * Wall clock across the checks: the last `endedAt` minus the first
   * `startedAt`. Null while a check is still running, and on a run recorded
   * before those stamps existed. Deliberately not `updatedAt - createdAt`,
   * which on a dismissed run counts the hours until a person lifted it.
   */
  durationMs: number | null;
}

export interface DigestCheck {
  status: CheckState["status"];
  /** How long the check ran, or null while it runs and on an unstamped run. */
  ms: number | null;
  /**
   * How much of that was the sandbox executing the pull request, from
   * `CheckTimings.sandboxMs`. The rest is the sub-agent deciding what to do
   * next, which is the difference between a slow suite and a slow reviewer.
   *
   * Null is three different facts and the shape cannot tell them apart, which
   * is why it is null rather than zero: the check is still running, or its
   * report carried no `runs[]` to measure, or the digest was stored before this
   * field existed and nothing re-derives a digest that is merely stale
   * (`RunStore.backfillDigest` fires only on a missing row). A zero would claim
   * the sandbox did nothing, and on a check that ran a test suite that is the
   * one reading it certainly was not.
   *
   * Required rather than optional on purpose. `apps/web` mirrors this type by
   * hand and assigns its copy into this one, so a required field is a red build
   * there until the mirror gains it; an optional one compiles green with the
   * board silently reading `undefined`.
   */
  sandboxMs: number | null;
}
