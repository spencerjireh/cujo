/**
 * The GitHub webhook (spec Contract 1). Reachable from the internet, and the
 * HMAC on the raw body is the only thing standing between it and anyone —
 * GitHub cannot solve a Cloudflare Access challenge, so this route lives on
 * the webhook host rather than behind Access (decision 7).
 *
 * Its job ends when the run row is claimed. Everything after that is
 * `review/start-run.ts`, running in the background so GitHub's ten-second
 * delivery timeout is never in play.
 */

import { createHmac, timingSafeEqual } from "node:crypto";
import { type Logger, errorFields } from "@cujo/log";
import { type Context, Hono } from "hono";
import type { ConverseService } from "../../converse/converse.service";
import type { PrCommandService } from "../../review/commands/pr-command.service";
import type { PushDebounce } from "../../review/push-debounce";
import { type StartRunDeps, startRun } from "../../review/start-run";
import type { RunStore } from "../../store";
import type { PullRequestStore } from "../../store/pull-requests";
import type { RepositoryStore } from "../../store/repositories";
import type { RequestEnv } from "../request-log";

const HEX_SHA256 = /^[0-9a-f]{64}$/;

/** X-Hub-Signature-256 check, constant time. */
export function verifySignature(secret: string, body: string, header: string | undefined): boolean {
  if (!header?.startsWith("sha256=")) return false;
  const given = header.slice("sha256=".length);
  // A same-length non-hex string would decode to a shorter buffer and make
  // timingSafeEqual throw; reject it outright instead.
  if (!HEX_SHA256.test(given)) return false;
  const expected = createHmac("sha256", secret).update(body).digest("hex");
  return timingSafeEqual(Buffer.from(given, "hex"), Buffer.from(expected, "hex"));
}

/** The label used to opt a pull request out of review (decision 79). */
const SKIP_LABEL = "cujo:skip";

interface PullRequestEvent {
  action: string;
  number: number;
  /**
   * `private` is optional so the read below has to be an explicit `=== false`.
   * A missing field then means "not known to be public", which is the safe
   * reading; `!private` would call it public (decision 34).
   */
  repository: { full_name: string; private?: boolean };
  pull_request: {
    head: { sha: string };
    /** Explicit `=== true`, same reasoning as `private` above (decision 79). */
    draft?: boolean;
    labels?: Array<{ name: string }>;
    /** On `closed`: true when it closed by merging (decision 179). */
    merged?: boolean;
    closed_at?: string | null;
  };
}

export interface WebhookDeps extends StartRunDeps {
  secret: string;
  store: RunStore;
  createSession: (repo: string, prNumber: number) => Promise<string>;
  /** False until the harness bootstrap has completed every registration. */
  isReady?: () => boolean;
  /**
   * False while no model is configured (decision 174). Absent means
   * configured, which is what every test that predates it assumes.
   */
  configured?: () => boolean;
  /** The neutral check such a head gets; absent when checks are off. */
  notConfigured?: (repo: string, sha: string) => void;
  /** Absent means `/cujo` on a pull request is off; deliveries are still 200. */
  prCommands?: Pick<PrCommandService, "handle">;
  /** Absent means `@cujo-guard` is off; deliveries are still 200. */
  converse?: Pick<ConverseService, "handle">;
  /**
   * What produced the verdict, stamped on every run this route claims: the
   * configured model, and a digest of the instructions a session would be
   * given. Optional so a test can compose this route without them.
   */
  provenance?: { model: string | null; rubricSha256: string };
  /**
   * Holds a `synchronize` start for the push window (decision 144). Absent
   * means every delivery starts at once, which is what a test wants.
   */
  debounce?: Pick<PushDebounce, "schedule" | "cancel">;
  /**
   * Whether each pull request is open (decision 179), from `closed` and
   * `reopened`. Absent means those actions are ignored like any other,
   * which is what every test that predates it assumes.
   */
  pullRequests?: Pick<PullRequestStore, "set">;
  /**
   * The repository registry (decision 151): fed by the installation events
   * and asked, on every other delivery, whether the owner turned the
   * repository off. Absent means no registry and nothing is ever disabled,
   * which is what every test that predates it assumes.
   */
  repositories?: Pick<
    RepositoryStore,
    "upsertInstalled" | "markRemoved" | "markInstallationRemoved" | "isDisabled"
  >;
}

/**
 * The owner's switch (decision 151). `info`, like `draft` and the skip label:
 * a deliberate choice that answers "why was this never reviewed?" in the
 * audit trail. Answered 200 so GitHub does not retry a delivery nobody wants.
 */
function disabled(
  deps: WebhookDeps,
  c: Context<RequestEnv>,
  log: Logger,
  eventType: string,
  repo: string,
  prNumber?: number,
): Response | null {
  if (!deps.repositories?.isDisabled(repo)) return null;
  log.info("webhook.ignored", {
    event_type: eventType,
    reason: "disabled",
    repo,
    ...(prNumber !== undefined ? { pr_number: prNumber } : {}),
  });
  return c.json({ ok: true, ignored: "disabled" }, 200);
}

interface IssueCommentEvent {
  action: string;
  repository: { full_name: string };
  issue: {
    number: number;
    /**
     * Present only when the issue is a pull request. `issue_comment` fires for
     * both, and Cujo reviews neither issues nor their comments.
     */
    pull_request?: unknown;
  };
  comment: {
    id: number;
    body: string;
    /**
     * `type` is GitHub's own word for the account — `User`, `Bot`,
     * `Organization` — and the one fact the dismissal refuses on without a
     * read (decision 138). Null when the payload did not say.
     */
    user: { login: string; type: string | null } | null;
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The payload, or null if it is not the shape GitHub documents.
 *
 * A cast is a claim about a stranger's JSON, and this is the one route that
 * turns a stranger's JSON into a decision on a review. Every field the handler
 * or the command service reads is checked here, once, so nothing downstream
 * touches a property of something that might be a number. `user` is nullable
 * for real — a deleted account — and stays that way.
 */
function parseIssueComment(body: string): IssueCommentEvent | null {
  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch {
    return null;
  }
  if (!isRecord(raw)) return null;
  const { action, repository, issue, comment } = raw;
  if (typeof action !== "string") return null;
  if (!isRecord(repository) || typeof repository.full_name !== "string") return null;
  if (!isRecord(issue) || typeof issue.number !== "number") return null;
  if (!isRecord(comment) || typeof comment.id !== "number" || typeof comment.body !== "string") {
    return null;
  }
  const user = comment.user;
  if (user !== null && user !== undefined && !(isRecord(user) && typeof user.login === "string")) {
    return null;
  }
  return {
    action,
    repository: { full_name: repository.full_name },
    issue: { number: issue.number, pull_request: issue.pull_request },
    comment: {
      id: comment.id,
      body: comment.body,
      user:
        isRecord(user) && typeof user.login === "string"
          ? { login: user.login, type: typeof user.type === "string" ? user.type : null }
          : null,
    },
  };
}

/**
 * A comment on a pull request, which may be a `/cujo` command (Design 2).
 *
 * The signature was already checked, above and before the event type, and that
 * is what makes this plane trustworthy enough to decide a review on — the same
 * argument the `repository` event rests on. Decision 44 has the rest.
 *
 * Answers 200 immediately and does the work after, like the pull request path:
 * the command needs two GitHub reads and a resume, and GitHub's delivery
 * timeout is ten seconds.
 */
function handleIssueComment(
  deps: WebhookDeps,
  c: Context<RequestEnv>,
  body: string,
  log: Logger,
): Response {
  const event = parseIssueComment(body);
  if (!event) {
    log.debug("webhook.ignored", { event_type: "issue_comment", reason: "malformed" });
    return c.json({ ok: true, ignored: "malformed" }, 200);
  }
  // `edited` and `deleted` are deliberately not acted on. A command that can be
  // typed into an existing comment is a command whose author is not the person
  // the payload names at the time it fires.
  if (event.action !== "created") {
    log.debug("webhook.ignored", {
      event_type: "issue_comment",
      action: event.action,
      reason: "action",
    });
    return c.json({ ok: true, ignored: "action" }, 200);
  }
  if (!event.issue.pull_request) {
    log.debug("webhook.ignored", { event_type: "issue_comment", reason: "not_a_pull_request" });
    return c.json({ ok: true, ignored: "issue" }, 200);
  }
  const off = disabled(
    deps,
    c,
    log,
    "issue_comment",
    event.repository.full_name,
    event.issue.number,
  );
  if (off) return off;
  if (!deps.prCommands && !deps.converse) {
    log.debug("webhook.ignored", { event_type: "issue_comment", reason: "not_configured" });
    return c.json({ ok: true, ignored: "not_configured" }, 200);
  }

  // Both, and each ignores what is not its shape. A comment is a command or a
  // question and never both — the two syntaxes were chosen to be unmistakable
  // for each other — so dispatching to both costs one parse and keeps the
  // question of which one it was where it belongs, in the service that owns
  // the syntax.
  const comment = {
    repo: event.repository.full_name,
    prNumber: event.issue.number,
    commentId: event.comment.id,
    actor: event.comment.user?.login ?? "",
    actorIsBot: event.comment.user?.type === "Bot",
    body: event.comment.body,
    log,
  };
  // `handle` is built never to throw — every outcome speaks on the pull
  // request — but the delivery is already answered by the time it runs, so an
  // unhandled rejection here would be a person waiting on a reply that never
  // comes, with nothing in the log to say why.
  void deps.prCommands?.handle(comment).catch((error: unknown) => {
    log.error("comment.command.failed", {
      repo: comment.repo,
      pr_number: comment.prNumber,
      error_kind: error instanceof Error ? error.name : "unknown",
    });
  });
  void deps.converse?.handle({ ...comment, surface: { kind: "issue" } }).catch((error: unknown) => {
    log.error("converse.failed", {
      repo: comment.repo,
      pr_number: comment.prNumber,
      error_kind: error instanceof Error ? error.name : "unknown",
    });
  });
  return c.json({ ok: true, accepted: "comment" }, 200);
}

/**
 * A reply inside a review thread — the comments hanging off one line of the
 * diff, where Cujo's own inline findings are.
 *
 * A separate GitHub event from `issue_comment`, and the one flow C actually
 * needs: "prove it" is asked under the finding it doubts, not at the bottom of
 * the page. Only conversation is dispatched here. A privileged `/cujo` verb
 * stays on the pull request's own thread, where it is about the run rather than
 * about one line, and narrowing the surface that can decide a review is free.
 */
function handleReviewComment(
  deps: WebhookDeps,
  c: Context<RequestEnv>,
  body: string,
  log: Logger,
): Response {
  const event = parseReviewComment(body);
  if (!event) {
    log.debug("webhook.ignored", {
      event_type: "pull_request_review_comment",
      reason: "malformed",
    });
    return c.json({ ok: true, ignored: "malformed" }, 200);
  }
  if (event.action !== "created") {
    log.debug("webhook.ignored", {
      event_type: "pull_request_review_comment",
      action: event.action,
      reason: "action",
    });
    return c.json({ ok: true, ignored: "action" }, 200);
  }
  const off = disabled(
    deps,
    c,
    log,
    "pull_request_review_comment",
    event.repository.full_name,
    event.pull_request.number,
  );
  if (off) return off;
  if (!deps.converse) {
    log.debug("webhook.ignored", {
      event_type: "pull_request_review_comment",
      reason: "not_configured",
    });
    return c.json({ ok: true, ignored: "not_configured" }, 200);
  }
  void deps.converse
    .handle({
      repo: event.repository.full_name,
      prNumber: event.pull_request.number,
      commentId: event.comment.id,
      actor: event.comment.user?.login ?? "",
      body: event.comment.body,
      surface: { kind: "review_thread", commentId: event.comment.id },
      log,
    })
    .catch((error: unknown) => {
      log.error("converse.failed", {
        repo: event.repository.full_name,
        pr_number: event.pull_request.number,
        error_kind: error instanceof Error ? error.name : "unknown",
      });
    });
  return c.json({ ok: true, accepted: "review_comment" }, 200);
}

interface ReviewCommentEvent {
  action: string;
  repository: { full_name: string };
  pull_request: { number: number };
  comment: { id: number; body: string; user: { login: string } | null };
}

/** The same boundary check `parseIssueComment` makes, for the other shape. */
function parseReviewComment(body: string): ReviewCommentEvent | null {
  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch {
    return null;
  }
  if (!isRecord(raw)) return null;
  const { action, repository, pull_request: pull, comment } = raw;
  if (typeof action !== "string") return null;
  if (!isRecord(repository) || typeof repository.full_name !== "string") return null;
  if (!isRecord(pull) || typeof pull.number !== "number") return null;
  if (!isRecord(comment) || typeof comment.id !== "number" || typeof comment.body !== "string") {
    return null;
  }
  const user = comment.user;
  if (user !== null && user !== undefined && !(isRecord(user) && typeof user.login === "string")) {
    return null;
  }
  return {
    action,
    repository: { full_name: repository.full_name },
    pull_request: { number: pull.number },
    comment: {
      id: comment.id,
      body: comment.body,
      user: isRecord(user) && typeof user.login === "string" ? { login: user.login } : null,
    },
  };
}

interface RepositoryEvent {
  action: string;
  repository: { full_name: string };
}

/**
 * A repo changed visibility (decision 34). This is the fast path: the public
 * board drops a repo within seconds of it going private, where the periodic
 * sweep in `review/visibility.service.ts` would take up to its interval.
 *
 * Both actions matter. `privatized` is the one that protects something;
 * `publicized` is what lets a repo appear without waiting for the sweep.
 */
function handleRepository(
  deps: WebhookDeps,
  c: Context<RequestEnv>,
  body: string,
  // Passed in rather than read from the context: the delivery-scoped child is
  // built in the route, and reaching for `c.get("log")` here would silently
  // drop `delivery_id` and `cf_ray` from every repository event.
  log: Logger,
): Response {
  const event = JSON.parse(body) as RepositoryEvent;
  if (event.action !== "privatized" && event.action !== "publicized") {
    log.debug("webhook.ignored", {
      event_type: "repository",
      action: event.action,
      reason: "action",
    });
    return c.json({ ok: true, ignored: "action" }, 200);
  }
  const isPublic = event.action === "publicized";
  const changed = deps.store.setRepoVisibility(event.repository.full_name, isPublic);
  log.info("repo.visibility.changed", {
    repo: event.repository.full_name,
    is_public: isPublic,
    runs_restamped: changed,
  });
  return c.json({ ok: true, repo: event.repository.full_name, is_public: isPublic, changed }, 200);
}

interface InstallationEvent {
  action: string;
  installation: { id: number };
  /** Present on `created`, `deleted`, `suspend` and `unsuspend`; absent on the rest. */
  repositories: { full_name: string; private: boolean }[];
}

/** One repository entry as both installation events carry it, or null. */
function parseRepoEntry(value: unknown): { full_name: string; private: boolean } | null {
  if (!isRecord(value) || typeof value.full_name !== "string") return null;
  return { full_name: value.full_name, private: value.private === true };
}

function parseRepoEntries(value: unknown): { full_name: string; private: boolean }[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return null;
  const out: { full_name: string; private: boolean }[] = [];
  for (const item of value) {
    const entry = parseRepoEntry(item);
    if (!entry) return null;
    out.push(entry);
  }
  return out;
}

/** The same boundary check the comment handlers make, for the App's own events. */
function parseInstallation(body: string): InstallationEvent | null {
  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch {
    return null;
  }
  if (!isRecord(raw)) return null;
  const { action, installation, repositories } = raw;
  if (typeof action !== "string") return null;
  if (!isRecord(installation) || typeof installation.id !== "number") return null;
  const entries = parseRepoEntries(repositories);
  if (!entries) return null;
  return { action, installation: { id: installation.id }, repositories: entries };
}

interface InstallationRepositoriesEvent {
  action: string;
  installation: { id: number };
  repositories_added: { full_name: string; private: boolean }[];
  repositories_removed: { full_name: string; private: boolean }[];
}

function parseInstallationRepositories(body: string): InstallationRepositoriesEvent | null {
  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch {
    return null;
  }
  if (!isRecord(raw)) return null;
  const { action, installation } = raw;
  if (typeof action !== "string") return null;
  if (!isRecord(installation) || typeof installation.id !== "number") return null;
  const added = parseRepoEntries(raw.repositories_added);
  const removed = parseRepoEntries(raw.repositories_removed);
  if (!added || !removed) return null;
  return {
    action,
    installation: { id: installation.id },
    repositories_added: added,
    repositories_removed: removed,
  };
}

function installed(
  deps: WebhookDeps,
  log: Logger,
  installationId: number,
  entries: { full_name: string; private: boolean }[],
  at: string,
): void {
  // Logged only for what a store took: without a registry composed the
  // delivery is acknowledged and the audit trail names nothing.
  if (!deps.repositories) return;
  deps.repositories.upsertInstalled(
    entries.map((e) => ({ repo: e.full_name, installationId, isPrivate: e.private })),
    at,
  );
  for (const entry of entries) {
    log.info("registry.installed", { repo: entry.full_name, installation_id: installationId });
  }
}

/**
 * The App gained or lost an installation (decision 151). `created` and
 * `unsuspend` list the repositories the installation covers and they are
 * upserted; `deleted` and `suspend` remove every row under the installation,
 * since GitHub delivers nothing for a suspended one either. The permissions
 * action and anything else are acknowledged and not acted on.
 */
function handleInstallation(
  deps: WebhookDeps,
  c: Context<RequestEnv>,
  body: string,
  log: Logger,
): Response {
  const event = parseInstallation(body);
  if (!event) {
    log.debug("webhook.ignored", { event_type: "installation", reason: "malformed" });
    return c.json({ ok: true, ignored: "malformed" }, 200);
  }
  const at = new Date().toISOString();
  const id = event.installation.id;
  if (event.action === "created" || event.action === "unsuspend") {
    installed(deps, log, id, event.repositories, at);
    return c.json({ ok: true, installation_id: id, installed: event.repositories.length }, 200);
  }
  if (event.action === "deleted" || event.action === "suspend") {
    const removed = deps.repositories?.markInstallationRemoved(id, at) ?? 0;
    log.info("registry.removed", { installation_id: id, count: removed, reason: event.action });
    return c.json({ ok: true, installation_id: id, removed }, 200);
  }
  log.debug("webhook.ignored", {
    event_type: "installation",
    action: event.action,
    reason: "action",
  });
  return c.json({ ok: true, ignored: "action" }, 200);
}

/** Repositories added to or removed from an installation (decision 151). */
function handleInstallationRepositories(
  deps: WebhookDeps,
  c: Context<RequestEnv>,
  body: string,
  log: Logger,
): Response {
  const event = parseInstallationRepositories(body);
  if (!event) {
    log.debug("webhook.ignored", { event_type: "installation_repositories", reason: "malformed" });
    return c.json({ ok: true, ignored: "malformed" }, 200);
  }
  const at = new Date().toISOString();
  const id = event.installation.id;
  if (event.action === "added") {
    installed(deps, log, id, event.repositories_added, at);
    return c.json(
      { ok: true, installation_id: id, installed: event.repositories_added.length },
      200,
    );
  }
  if (event.action === "removed") {
    const names = event.repositories_removed.map((e) => e.full_name);
    // Logged for what the store flagged, not for what the delivery named: a
    // repository the table never held is not a removal.
    const removed = deps.repositories?.markRemoved(names, at) ?? [];
    for (const repo of removed) {
      log.info("registry.removed", { repo, installation_id: id, reason: "removed" });
    }
    return c.json({ ok: true, installation_id: id, removed: removed.length }, 200);
  }
  log.debug("webhook.ignored", {
    event_type: "installation_repositories",
    action: event.action,
    reason: "action",
  });
  return c.json({ ok: true, ignored: "action" }, 200);
}

/**
 * Contract 1. Answers 202 as soon as the run is claimed; the GitHub reads,
 * the turn start, and the fold all happen after the response.
 */
export function webhookRoutes(deps: WebhookDeps): Hono<RequestEnv> {
  const app = new Hono<RequestEnv>();
  app.post("/webhook", async (c) => {
    const body = await c.req.text();
    // Read before the signature check, because the 401 line has nothing else
    // to identify itself by. That makes it attacker-controlled on that one
    // path, so it is capped and scrubbed like any free text by the logger,
    // and it is never used as a store key or interpolated into a path. On a
    // rejected delivery it is a hint; on an accepted one it is a fact.
    const deliveryId = c.req.header("x-github-delivery") ?? null;
    // The delivery id wins over the edge ray on this plane: it is the value
    // you paste into GitHub's delivery log and redeliver from. The edge id is
    // kept beside it rather than overwritten — they identify different things,
    // and this is the only route where both exist.
    const log = deliveryId
      ? c.get("log").child({ ray: deliveryId, cf_ray: c.get("ray"), delivery_id: deliveryId })
      : c.get("log");

    // The signature is checked before the event type, and for every event: it
    // is the only gate this route has, and it is what makes a `repository`
    // delivery as trustworthy as a `pull_request` one.
    if (!verifySignature(deps.secret, body, c.req.header("x-hub-signature-256"))) {
      // Nothing is parsed yet, so this line carries no repo and no PR. That
      // absence is the point: an unsigned body is not evidence of anything.
      log.warn("webhook.rejected", { reason: "bad_signature" });
      return c.json({ ok: false, error: "bad signature" }, 401);
    }
    const eventType = c.req.header("x-github-event");
    if (eventType === "repository") return handleRepository(deps, c, body, log);
    if (eventType === "installation") return handleInstallation(deps, c, body, log);
    if (eventType === "installation_repositories") {
      return handleInstallationRepositories(deps, c, body, log);
    }
    if (eventType === "issue_comment") return handleIssueComment(deps, c, body, log);
    if (eventType === "pull_request_review_comment") {
      return handleReviewComment(deps, c, body, log);
    }
    if (eventType !== "pull_request") {
      // `debug`, because the App is subscribed to events it does not act on
      // and this is the branch that would otherwise dominate the log.
      log.debug("webhook.ignored", { event_type: eventType ?? "", reason: "event" });
      return c.json({ ok: true, ignored: "event" }, 200);
    }
    const event = JSON.parse(body) as PullRequestEvent;
    const repo = event.repository.full_name;
    const prNumber = event.number;
    const headSha = event.pull_request.head.sha;
    if ((event.action === "closed" || event.action === "reopened") && deps.pullRequests) {
      return handlePullRequestState(deps, c, event, log);
    }
    if (
      event.action !== "opened" &&
      event.action !== "synchronize" &&
      event.action !== "ready_for_review"
    ) {
      log.debug("webhook.ignored", {
        event_type: "pull_request",
        action: event.action,
        reason: "action",
        repo,
        pr_number: prNumber,
      });
      return c.json({ ok: true, ignored: "action" }, 200);
    }
    if (event.pull_request.draft === true) {
      // `info`, not `debug`: an explicit human choice (decision 79) that
      // answers "why was this PR never reviewed?" in the audit trail.
      log.info("webhook.ignored", {
        event_type: "pull_request",
        action: event.action,
        reason: "draft",
        repo,
        pr_number: prNumber,
      });
      return c.json({ ok: true, ignored: "draft" }, 200);
    }
    if (event.pull_request.labels?.some((l) => l.name === SKIP_LABEL)) {
      // Same reasoning as `draft` above: rare, deliberate, audit-worthy.
      log.info("webhook.ignored", {
        event_type: "pull_request",
        action: event.action,
        reason: "label",
        label: SKIP_LABEL,
        repo,
        pr_number: prNumber,
      });
      return c.json({ ok: true, ignored: "label" }, 200);
    }
    const off = disabled(deps, c, log, "pull_request", repo, prNumber);
    if (off) return off;
    if (deps.isReady && !deps.isReady()) {
      // GitHub does not retry on its own, but a 503 shows in the delivery
      // log and the head is claimed by nothing, so a redelivery works.
      // `warn`, not `debug`: this is a review that did not happen.
      log.warn("webhook.deferred", {
        repo,
        pr_number: prNumber,
        head_sha: headSha,
        reason: "harness_not_ready",
      });
      return c.json({ ok: false, error: "harness not ready" }, 503);
    }
    if (deps.configured && !deps.configured()) {
      // 200: a redelivery would find the same instance. The check on the
      // commit is what the author sees; this line is what the owner does.
      log.warn("webhook.ignored", {
        event_type: "pull_request",
        action: event.action,
        reason: "not_configured",
        repo,
        pr_number: prNumber,
        head_sha: headSha,
      });
      deps.notConfigured?.(repo, headSha);
      return c.json({ ok: true, ignored: "not configured" }, 200);
    }

    // Find or create the session first, so the run row can be claimed before
    // any slow GitHub call: two concurrent deliveries then agree on one
    // session and exactly one of them owns the run.
    let sessionId = deps.store.getSession(repo, prNumber);
    const sessionCreated = !sessionId;
    if (!sessionId) {
      // Guarded because this is the one call here that reaches another
      // service. Unguarded it escaped the handler, and the only record was a
      // stack trace on stderr carrying the whole harness response body:
      // unstructured, unqueryable, and the one thing the standard says never
      // to put in a message. A 502 also tells the truth a 500 did not — the
      // failure is upstream, and a redelivery is worth trying.
      let created: string;
      try {
        created = await deps.createSession(repo, prNumber);
      } catch (error) {
        log.error("webhook.failed", {
          repo,
          pr_number: prNumber,
          head_sha: headSha,
          reason: "session_create_failed",
          ...errorFields(error),
        });
        return c.json({ ok: false, error: "could not start a session" }, 502);
      }
      sessionId = deps.store.putSession(repo, prNumber, created);
    }
    const { run, created } = deps.store.createRun({
      repo,
      prNumber,
      headSha,
      sessionId,
      isPublic: event.repository.private === false,
      deliveryId,
      model: deps.provenance?.model ?? null,
      rubricSha256: deps.provenance?.rubricSha256 ?? null,
    });
    if (!created) {
      log.info("webhook.ignored", {
        event_type: "pull_request",
        action: event.action,
        reason: "duplicate_delivery",
        repo,
        pr_number: prNumber,
        head_sha: headSha,
        run_id: run.id,
      });
      return c.json({ ok: true, ignored: "duplicate delivery", run_id: run.id }, 200);
    }
    // The head of the audit trail: the one line that joins a delivery id to a
    // run id, and the reason a query can start from either.
    log.info("webhook.accepted", {
      repo,
      pr_number: prNumber,
      head_sha: headSha,
      run_id: run.id,
      session_id: sessionId,
      session_created: sessionCreated,
      is_public: event.repository.private === false,
    });
    // Fire and forget, with a terminal catch: `startRun` handles its own
    // failures and marks the run, but its own failure path can throw too --
    // the first gated review on the pi harness did, from inside the fold --
    // and an unhandled rejection here takes the process down rather than the
    // run, along with every other run it was following.
    const fire = () =>
      void startRun(deps, run).catch((error) =>
        log.error("run.prepare.failed", { run_id: run.id, ...errorFields(error) }),
      );
    // A push waits out the window so a burst starts one run, on its last
    // head; an opened or readied pull request has nothing to wait for. The
    // row above is claimed either way, so a redelivery is still a no-op and
    // the run the window drops is superseded by the one that starts.
    if (event.action === "synchronize" && deps.debounce?.schedule(`${repo}#${prNumber}`, fire)) {
      log.info("webhook.debounced", {
        repo,
        pr_number: prNumber,
        head_sha: headSha,
        run_id: run.id,
      });
    } else if (event.action !== "synchronize" || !deps.debounce) {
      fire();
    }
    return c.json({ ok: true, run_id: run.id }, 202);
  });
  return app;
}

/**
 * A pull request closed, merged or reopened (decision 179). Recorded whatever
 * the owner's switch says, because it is a fact about the pull request and
 * not a review. A close also ends what is still going on it: a start held by
 * the push window is dropped, and every unfinished run is superseded, so a
 * merged pull request does not keep a sandbox and a turn busy. A reopen
 * starts nothing; `/cujo review` is how to ask for one.
 */
async function handlePullRequestState(
  deps: WebhookDeps,
  c: Context<RequestEnv>,
  event: PullRequestEvent,
  log: Logger,
): Promise<Response> {
  const repo = event.repository.full_name;
  const prNumber = event.number;
  const state =
    event.action === "reopened" ? "open" : event.pull_request.merged === true ? "merged" : "closed";
  deps.pullRequests?.set(
    { repo, prNumber },
    state,
    state === "open" ? null : (event.pull_request.closed_at ?? null),
    new Date(),
  );
  let cancelled = 0;
  if (state !== "open") {
    deps.debounce?.cancel(`${repo}#${prNumber}`);
    for (const run of deps.store.listUnfinishedRuns({ repo, prNumber })) {
      if (await deps.runner.supersede(run.id, "pr_closed")) cancelled += 1;
    }
  }
  log.info("webhook.pr_state.recorded", {
    action: event.action,
    status: state,
    repo,
    pr_number: prNumber,
    count: cancelled,
  });
  return c.json({ ok: true, recorded: state }, 200);
}
