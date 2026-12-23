/**
 * The Discord payloads Cujo posts for a run (spec Contract 7). Pure: no I/O,
 * no clock, no store, so every rule below is testable on its own.
 *
 * Every string that reaches a payload is attacker-controlled (decision 26).
 * The PR title comes from GitHub, and finding titles, evidence, the summary
 * and the error were written by a model that had just read the code in a
 * stranger's pull request. So each one is stripped of invisible characters,
 * markdown-escaped, truncated, and finally clamped against Discord's total
 * embed budget — and no derived string is ever written into a URL field.
 */

import type { DiscordEmbed, DiscordEmbedField, DiscordMessagePayload } from "../clients/discord";
import { checkMs } from "../review/digest";
import { type UiLinks, pullRequestUrl, runUrl } from "../review/links";
import { CHECK_NAMES } from "../review/types";
import type { Finding, Projection, RunRecord, RunStatus } from "../review/types";

/** Discord's documented maxima (docs.discord.com, read 2026-08-27). */
export const LIMITS = {
  content: 2000,
  title: 256,
  description: 4096,
  fieldName: 256,
  fieldValue: 1024,
  footer: 2048,
  author: 256,
  fields: 25,
  /** Across title, description, field names and values, footer, and author. */
  total: 6000,
} as const;

/**
 * Who a card names, and where (decision 100, reversing 86's allocation).
 *
 * Cujo takes the author line at the top of the embed, as in 55: a fixed name
 * and its own mark, the first thing a channel reads on every card. The person
 * who opened the pull request takes the footer, the embed's last line, where
 * an icon renders to the left of the text — their avatar, then their name,
 * then the run's own handles. 86 put the opener at the top on the argument
 * that the variable party needs the icon-in-front-of-text affordance; in a
 * channel the card proved the opposite reading, where the first line named a
 * stranger and the product's own name had scrolled into the small print. The
 * fixed party leads; the variable one closes.
 *
 * The mark is served from the repository over `raw.githubusercontent.com`
 * rather than from `apps/web`: Discord's media proxy has to fetch it
 * anonymously, and the operator hostname is gated while the public one is
 * configuration this process cannot depend on. `avatar-64.png` is committed
 * for exactly this (see `brand/tools/render.mjs`).
 */
const CUJO_NAME = "Cujo";
const CUJO_ICON_URL =
  "https://raw.githubusercontent.com/spencerjireh/cujo/main/brand/logo/avatar-64.png";

/**
 * Built from the numeric account id, never from the login: an avatar is a URL
 * and a login is a string somebody else chose. `s=64` because the footer icon
 * renders around 20px and the extra pixels cost nothing. Since decision 100 it
 * is also the only URL a card builds out of the opener — the login-based
 * profile link retired with the footer placement, because footer text renders
 * no markdown and a link there would show as literal syntax.
 */
function avatarUrl(authorId: number | null): string | undefined {
  return authorId === null ? undefined : `https://avatars.githubusercontent.com/u/${authorId}?s=64`;
}

/**
 * Controls, and the zero-width and bidi ranges. Escaping does not defuse a
 * bidi override — it can still render "not critical" as "critical", or hide
 * text entirely — so these are removed rather than escaped. Tab, newline and
 * carriage return are deliberately kept. Written as a constructed pattern so
 * no control character appears in this source file.
 */
const STRIP = new RegExp(
  "[\\u0000-\\u0008\\u000B\\u000C\\u000E-\\u001F\\u007F-\\u009F" +
    "\\u200B-\\u200F\\u202A-\\u202E\\u2066-\\u2069]",
  "g",
);

/** Formatting and the `[label](url)` syntax. */
const ESCAPE = /([\\`*_~|[\]()])/g;

/**
 * Escaping the link syntax is not enough. Discord also linkifies a bare web
 * address and an `<https://…>` autolink, and a backslash does not stop either.
 * So the scheme and the bare `www.` form are defanged the way a malware report
 * defangs them: the address stays readable as evidence and cannot be clicked.
 * Defanged before the escape pass, so the brackets it inserts are escaped too
 * and cannot themselves start a link.
 */
const DEFANG_SCHEME = /([A-Za-z][A-Za-z0-9+.-]*):\/\//g;
const DEFANG_HOST = /\bwww\./gi;

export function escapeMarkdown(input: string): string {
  return (
    input
      .replace(STRIP, "")
      .replace(/\r\n?/g, "\n")
      // A model-authored evidence blob must not make one card forty lines tall.
      .replace(/\n{3,}/g, "\n\n")
      .replace(DEFANG_SCHEME, "$1[:]//")
      .replace(DEFANG_HOST, "www[.]")
      .replace(ESCAPE, "\\$1")
  );
}

/**
 * Truncate by code point, not UTF-16 unit: slicing a 4-byte emoji in half
 * leaves a lone surrogate that Discord may reject.
 */
export function truncate(input: string, max: number): string {
  const chars = [...input];
  if (chars.length <= max) return input;
  if (max <= 1) return max <= 0 ? "" : "…";
  return `${chars.slice(0, max - 1).join("")}…`;
}

/** The one way untrusted text enters a payload. */
function clean(input: string, max: number): string {
  return truncate(escapeMarkdown(input), max);
}

/**
 * The replace chain behind every payload string: invisible characters
 * removed, addresses defanged, whitespace folded. No escaping — the callers
 * that render markdown add it, and the ones that cannot must not.
 */
function stripOnly(input: string): string {
  return input
    .replace(STRIP, "")
    .replace(/\r\n?|\n|\t/g, " ")
    .replace(DEFANG_SCHEME, "$1[:]//")
    .replace(DEFANG_HOST, "www[.]");
}

/**
 * `escapeMarkdown` without the escape pass, for the slots that render no
 * markdown at all: `footer.text`, like `author.name`, draws a backslash
 * rather than defusing one, so `some_login` must not be escaped there.
 */
function plainText(input: string, max: number): string {
  return truncate(stripOnly(input), max);
}

/**
 * Exactly `n` code points, after stripping: a run handle is a fixed-width
 * fragment and must not pay `truncate`'s ellipsis the way a sentence does —
 * `plainText(id, 8)` would render seven characters and a dot.
 */
function handle(input: string, n: number): string {
  return [...stripOnly(input)].slice(0, n).join("");
}

/**
 * The brand severity ramp, dark values, from `brand/tokens.css` (decision 36).
 * A Discord embed carries one colour and is read on a dark client, so the dark
 * column is the only one that applies.
 *
 * One rule holds this map together, and it is worth keeping when a status is
 * added. Red means the pull request is dangerous and never that Cujo fell
 * over, which is why `error` is `--sev-info` blue: an infrastructure failure
 * is a status, not a verdict on someone's code. No status is amber since the
 * gate went (decision 138): the brand spends amber on the thing a person must
 * act on, and a block asks nobody to — a person may lift it, and the ping
 * says so, but the merge is held either way.
 *
 * The three states nobody can act on form a deliberate ramp of decreasing
 * lightness: clean, then dismissed, then superseded.
 */
const COLOR: Record<RunStatus, number> = {
  running: 0xe6cf4a, // --sev-medium
  clean: 0xa39b90, // --fg-muted
  blocked: 0xff5c45, // --sev-critical
  dismissed: 0x958d82, // --sev-low
  // Both say Cujo reached no verdict rather than anything about the pull
  // request, which is what --sev-info is for. The words tell them apart.
  error: 0x66b0f0, // --sev-info
  unproven: 0x66b0f0, // --sev-info
  superseded: 0x2c2924, // --line
};

const DESCRIPTION: Record<RunStatus, string> = {
  running: "Review running: tests, probes, a smoke boot, and dependency detonation.",
  clean: "No critical finding. The advisory review posted.",
  blocked:
    "Blocking review posted as REQUEST_CHANGES; the cujo/guard check fails. A maintainer lifts it with /cujo dismiss.",
  dismissed: "The block was lifted. The observation stands.",
  error:
    "The run ended in error; the cujo/guard check fails. A maintainer lifts it with /cujo dismiss.",
  unproven:
    "The review posted with no evidence: not one check returned a report. The cujo/guard check fails.",
  superseded: "Replaced by a newer commit on this PR.",
};

/**
 * `DESCRIPTION`, read through the run's mode. Only `running` differs: the
 * sandbox sentence lists four checks a diff run never starts, and a card that
 * said so for the whole run would describe a run that does not exist. A
 * finished diff run's sentences are the sandbox's own, since what they say —
 * a review posted, an error — is true of both.
 *
 * Exported for the check run (decision 138), which titles itself with the
 * same sentence so the pull request's checks tab and the Discord card never
 * describe one status two ways.
 */
export function describe(run: Pick<RunRecord, "status" | "mode">): string {
  if (run.status === "running" && run.mode === "diff") {
    return "Diff review running: reading the diff against the repository's standards.";
  }
  return DESCRIPTION[run.status];
}

/**
 * A duration the digest also computes, in the few characters a field row has.
 * The words are deliberately plain — `41s`, `1.2s`, `2m03s` — because a
 * compact notation is a second vocabulary to learn and this field already has
 * one (the status words).
 */
function formatMs(ms: number | null): string {
  if (ms === null) return "—";
  if (ms < 1000) return `${ms}ms`;
  const seconds = ms / 1000;
  if (seconds < 10) return `${seconds.toFixed(1).replace(/\.0$/, "")}s`;
  // Rounded once, as a whole, and only then split: flooring the minutes and
  // rounding the remainder independently renders 119.6s as `1m60s`, a
  // duration nobody ran for.
  const whole = Math.round(seconds);
  if (whole < 60) return `${whole}s`;
  return `${Math.floor(whole / 60)}m${String(whole % 60).padStart(2, "0")}s`;
}

/**
 * What each check measured, not a verdict. A tick here always meant "the
 * thread finished", and under a `Critical (3)` heading everybody read it as
 * "passed" — the last surface still showing a bare glyph (decision 86, on
 * decision 65's precedent for the list row). So each check carries its
 * terminal state in words, the criticals attributed to it through
 * `Finding.check`, and how long it watched. `0 critical` rather than nothing:
 * an absent count next to a `done` would read as a pass again, which is the
 * reading this exists to prevent.
 *
 * Only threads the folder matched to a check name are rendered, so the names
 * come from the fixed CHECK_NAMES allowlist rather than a model-chosen thread
 * title. The text is escaped anyway, because the finding attribution is not
 * from that allowlist.
 */
function checksField(projection: Projection): DiscordEmbedField | null {
  const checks = projection.checks.filter((c) => c.isCheck);
  if (checks.length === 0) return null;
  const parts = CHECK_NAMES.map((name) => {
    const check = checks.find((c) => c.title === name);
    if (!check) return `${name} —`;
    const critical = projection.findings.filter(
      (f) => f.check === name && f.severity === "critical",
    ).length;
    return [`${name} ${check.status}`, `${critical} critical`, formatMs(checkMs(check))].join(", ");
  });
  return { name: "Checks", value: clean(parts.join(" · "), LIMITS.fieldValue) };
}

/**
 * Counts by severity. Inline, so it completes the identity row beside `Head`
 * and `Pull request` rather than standing alone further down: with `Opened by`
 * gone (decision 86), this is what keeps that row from holding one orphaned
 * field.
 */
function countsField(findings: Finding[]): DiscordEmbedField | null {
  const parts: string[] = [];
  for (const severity of ["critical", "warn", "info"] as const) {
    const n = findings.filter((f) => f.severity === severity).length;
    if (n > 0) parts.push(`${n} ${severity}`);
  }
  if (parts.length === 0) return null;
  return { name: "Findings", value: parts.join(" · "), inline: true };
}

const MAX_CRITICAL_SHOWN = 3;
const MAX_EVIDENCE = 160;

/**
 * Critical findings grouped for display, so one fact reported by three checks
 * costs one line rather than three. A group is the finding's whole displayed
 * identity — title, anchor, evidence, after cleaning — because findings that
 * differ in any of those are different facts however similar. The check names
 * that produced a group are the checks that saw it.
 *
 * Display-level only (decision 86): the fold still records one finding per
 * check, because what the review *recorded* is the evidence trail and what the
 * card *shows* is a summary of it. The heading keeps the raw count, so three
 * lines are still three findings and a reader can see the repetition for the
 * noise it is.
 */
function criticalField(findings: Finding[]): DiscordEmbedField | null {
  const critical = findings.filter((f) => f.severity === "critical");
  if (critical.length === 0) return null;

  const groups = new Map<
    string,
    { title: string; where: string; evidence: string; checks: string[]; count: number }
  >();
  for (const f of critical) {
    const title = clean(f.title, 180);
    const path = f.path ? clean(f.path, 120) : "";
    const where = path ? ` \`${path}${f.line ? `:${f.line}` : ""}\`` : "";
    const evidence = f.evidence ? clean(f.evidence, MAX_EVIDENCE) : "";
    const key = `${title}\u0000${where}\u0000${evidence}`;
    const check = clean(f.check, 60);
    const group = groups.get(key);
    if (group) {
      group.count += 1;
      if (!group.checks.includes(check)) group.checks.push(check);
    } else {
      groups.set(key, { title, where, evidence, checks: [check], count: 1 });
    }
  }

  const shown = [...groups.values()].slice(0, MAX_CRITICAL_SHOWN);
  const lines = shown.map((g) => {
    const who = g.checks.length > 1 ? ` — ${g.checks.join(", ")}` : "";
    return `• ${g.title}${g.where}${who}${g.evidence ? `\n  ${g.evidence}` : ""}`;
  });
  const findingsShown = shown.reduce((n, g) => n + g.count, 0);
  if (critical.length > findingsShown) {
    lines.push(`+${critical.length - findingsShown} more in Cujo`);
  }
  return {
    name: `Critical (${critical.length})`,
    value: truncate(lines.join("\n"), LIMITS.fieldValue),
  };
}

function textField(name: string, text: string | null): DiscordEmbedField | null {
  if (!text?.trim()) return null;
  return { name, value: clean(text, LIMITS.fieldValue) };
}

/**
 * The author line, back to the fixed party (decision 100): Cujo's name and its
 * mark, the first line of every card. Deliberately unlinked — the title right
 * beneath it already points at the run, and a second link to the same place is
 * noise.
 */
const AUTHOR: DiscordEmbed["author"] = {
  name: truncate(CUJO_NAME, LIMITS.author),
  icon_url: CUJO_ICON_URL,
};

/**
 * The footer, bottom-left: the pull request's opener when the run records one,
 * then the run's own handles — `@login · run <id> · <sha>`, with the opener's
 * avatar to the left of it all. Null login for a run recorded before the
 * author was stored, or one whose PR read never completed, leaves the handles
 * alone and no icon, exactly the footer that existed before the opener moved
 * in.
 *
 * Footer text renders no markdown at all — not a link, not even emphasis — so
 * the profile link 55's field carried cannot live here and is dropped rather
 * than shown as literal `[@login](url)` syntax, and the login is cleaned with
 * `plainText` rather than escaped, because a backslash would draw. The
 * handles are sanitized too: id and SHA are strings the store handed over,
 * and a bidi override reorders plain text as happily as markdown. The avatar
 * is built from the numeric account id, never the login, so a bot opener
 * (`dependabot[bot]`) is named with brackets drawn and shown with its icon
 * like anybody else.
 */
function openerFooter(
  login: string | null,
  authorId: number | null,
  run: RunRecord,
): { text: string; icon_url?: string } {
  const tail = `run ${handle(run.id, 8)} · ${handle(run.headSha, 7)}`;
  if (!login) return { text: truncate(tail, LIMITS.footer) };
  const icon = avatarUrl(authorId);
  return {
    text: truncate(`@${plainText(login, 120)} · ${tail}`, LIMITS.footer),
    ...(icon ? { icon_url: icon } : {}),
  };
}

/** Everything Discord counts against the 6000-character embed budget. */
export function embedLength(embed: DiscordEmbed): number {
  let total = (embed.title?.length ?? 0) + (embed.description?.length ?? 0);
  total += embed.footer?.text.length ?? 0;
  // Counted by Discord like any other text. Neither icon URL is.
  total += embed.author?.name.length ?? 0;
  for (const field of embed.fields ?? []) total += field.name.length + field.value.length;
  return total;
}

/**
 * A blank row, so the card's sections can breathe (decision 100). A field whose
 * name and value are a single zero-width space renders as nothing but the row
 * it occupies. This is our own literal and not a derived string, so rule 4's
 * "zero-width characters are removed" — a rule about untrusted text — is not
 * reached by it. Written as escapes so no invisible character appears in this
 * source file.
 */
const SPACER: DiscordEmbedField = { name: "\u200b", value: "\u200b" };
/** What one spacer costs of the character budget: its name and its value. */
const SPACER_CHARS = SPACER.name.length + SPACER.value.length;

/**
 * The 6000 total is a cliff, not a soft limit: exceed it and Discord answers
 * 400, the card is lost for the whole run, and every later edit fails too
 * because there is no message id to edit. Fields are appended in priority
 * order, so dropping from the end drops the least important first.
 *
 * `reserveFields` and `reserveChars` hold back budget for the structural
 * spacer rows, which are inserted after the clamp: reserving up front is what
 * makes an insert-after-clamp safe, because whatever the clamp leaves always
 * has room for the spacers that follow it.
 */
function clamp(embed: DiscordEmbed, reserveFields = 0, reserveChars = 0): DiscordEmbed {
  const fields = (embed.fields ?? []).slice(0, LIMITS.fields - reserveFields);
  const clamped: DiscordEmbed = { ...embed, fields };
  const total = LIMITS.total - reserveChars;
  while (fields.length > 0 && embedLength(clamped) > total) fields.pop();
  if (embedLength(clamped) > total) {
    const over = embedLength(clamped) - total;
    const kept = Math.max(0, (clamped.description?.length ?? 0) - over);
    clamped.description = truncate(clamped.description ?? "", kept);
  }
  return fields.length === 0 ? { ...clamped, fields: undefined } : clamped;
}

/**
 * The surviving fields, one blank row between groups. Inserted after the
 * clamp, not before it: a spacer placed ahead of the clamp could be all the
 * clamp leaves of a dropped section — a dangling blank row under a card that
 * lost the section it was spacing.
 *
 * Group membership is by identity. The clamp pops and slices, it never copies
 * a field, so the objects the groups were built from are the objects that
 * survive it, and a group whose every field was dropped is skipped whole,
 * taking its spacers with it.
 */
function withSpacers(
  fields: DiscordEmbedField[],
  groups: DiscordEmbedField[][],
): DiscordEmbedField[] {
  const present = new Set(fields);
  const spaced: DiscordEmbedField[] = [];
  for (const group of groups) {
    const alive = group.filter((field) => present.has(field));
    if (alive.length === 0) continue;
    if (spaced.length > 0) spaced.push(SPACER);
    spaced.push(...alive);
  }
  return spaced;
}

/**
 * Clamp, then lay the spacers between whatever survived — at the loosest
 * reserve the payload can actually carry.
 *
 * The reservation has to be known before the clamp runs, so a first draft
 * reserved for every group there was and kept that reserve: near the limit,
 * that over-reserves, popping a real field for blank-row budget a dropped
 * section left unused. But correcting the reserve *downward* after the fact
 * is not sound either — a looser clamp keeps more groups alive, which needs
 * more spacers, which is the budget the correction just gave away; the two
 * quantities chase each other. The sound order is the other one: try the
 * reserves from loose to tight and take the first layout that is valid,
 * where valid means the surviving content plus the blank rows those very
 * survivors need fits the 6000 total. A layout at reserve r always fits
 * (content ≤ 6000−2r, blank rows ≤ 2r), so the search terminates; and the
 * first valid r keeps at least as much content as any single fixed reserve
 * would have, because the fixed one is simply the last r the search tries.
 *
 * Exported because the property is the point, not the pixels: a test packs
 * synthetic groups to the exact character where a fixed reserve loses a
 * field this search keeps.
 */
export function layoutSections(embed: DiscordEmbed, groups: DiscordEmbedField[][]): DiscordEmbed {
  const maxReserve = Math.max(0, groups.length - 1);
  for (let reserve = 0; ; reserve += 1) {
    const clamped = clamp(embed, reserve, reserve * SPACER_CHARS);
    const present = new Set(clamped.fields ?? []);
    const survivors = groups.filter((group) => group.some((field) => present.has(field))).length;
    const blankRows = Math.max(0, survivors - 1);
    const valid = embedLength(clamped) + blankRows * SPACER_CHARS <= LIMITS.total;
    if (valid || reserve >= maxReserve) {
      const spaced = withSpacers(clamped.fields ?? [], groups);
      return spaced.length > 0 ? { ...clamped, fields: spaced } : clamped;
    }
  }
}

export interface CardInput {
  run: RunRecord;
  projection: Projection;
  links: UiLinks;
}

/**
 * `repo #n — <pr title>`, or `repo #n` when the run never recorded one. The
 * one shape both a card and a ping title take: the ping sits directly under
 * the card in the channel, and two spellings of the same run would read as
 * two runs.
 */
function runTitle(run: RunRecord): string {
  const heading = escapeMarkdown(`${run.repo} #${run.prNumber}`);
  return run.prTitle
    ? truncate(`${heading} — ${escapeMarkdown(run.prTitle)}`, LIMITS.title)
    : truncate(heading, LIMITS.title);
}

/**
 * One embed per run, edited in place as the run's status moves. The `running`
 * card carries only immutable facts, because the card is rewritten on a status
 * change and any progress count would freeze and then lie.
 *
 * The title and the author come off the run, which joins them from the store,
 * so this stays pure and every status renders from one read.
 */
export function buildRunCard(input: CardInput): DiscordMessagePayload {
  const { run, projection, links } = input;
  const status = run.status;
  const title = runTitle(run);

  let description = describe(run);
  if (status === "dismissed" && run.approver) {
    description += ` Dismissed by ${clean(run.approver.replace(/^github:/, "@"), 120)}.`;
  }

  const prUrl = pullRequestUrl(run);
  const identity: DiscordEmbedField[] = [
    { name: "Head", value: `\`${run.headSha.slice(0, 7)}\``, inline: true },
    // Structural, not derived: the repo was validated when the channel was
    // bound and shape-checked in `pullRequestUrl`, so the field is omitted
    // rather than risked when the stored repo is not `owner/name`. On a
    // private run, whose title points nowhere (decision 57), this is the
    // card's only live link.
    ...(prUrl ? [{ name: "Pull request", value: prUrl, inline: true }] : []),
  ];
  // Sections, each a group the clamp can drop whole and the spacers go
  // between. The identity row is first, so it survives the clamp longest.
  const groups: DiscordEmbedField[][] = [identity];
  // A superseded run describes a commit nobody is looking at any more, so it
  // shows no findings: acting on them would mean acting on a stale review.
  if (status !== "running" && status !== "superseded") {
    // Inline and adjacent to Head and Pull request, because Discord only
    // shares a row between neighbouring inline fields: the identity row is
    // what every status must keep.
    const counts = countsField(projection.findings);
    if (counts) identity.push(counts);
    const critical = criticalField(projection.findings);
    if (critical) groups.push([critical]);
    const checks = checksField(projection);
    if (checks) groups.push([checks]);
    const closing = [
      textField("Error", projection.error),
      status === "clean" ? textField("Summary", projection.summary) : null,
    ].filter((field): field is DiscordEmbedField => field !== null);
    if (closing.length > 0) groups.push(closing);
  }

  const url = runUrl(links, run);
  // Spacers are reserved before the clamp, inserted after it, and the reserve
  // is then corrected to what actually survived (see `layoutSections`).
  const embed = layoutSections(
    {
      title,
      // Ours, never derived. No projection string may reach a URL field, or a
      // hostile PR chooses where the card's title points. The key is omitted
      // rather than set to null when there is no page — a private run has none
      // (decision 57), and Discord refuses a null `url`. The title still
      // renders, just not as a hyperlink.
      ...(url ? { url } : {}),
      description: truncate(description, LIMITS.description),
      color: COLOR[status],
      author: AUTHOR,
      fields: groups.flat(),
      footer: openerFooter(run.prAuthorLogin, run.prAuthorId, run),
      timestamp: run.updatedAt,
    },
    groups,
  );

  return { embeds: [embed], allowed_mentions: { parse: [] } };
}

export interface PingInput {
  run: RunRecord;
  /** The ping's description counts criticals, so it reads the same fold. */
  projection: Projection;
  links: UiLinks;
  /** Null pings the channel without mentioning anyone. */
  roleId: string | null;
}

/**
 * A Discord edit notifies nobody, so the one outcome a maintainer must look
 * at — a block — gets its own message, and its own card (decision 86): a slim
 * embed in the run's colour, sitting directly under the run card in the
 * channel and carrying only the pull request, the critical count and the fact
 * that the merge is held. Anything it repeated from the card above it would
 * be noise.
 *
 * `content` stays structural (rule 8): the repo was validated when the channel
 * was bound, the number is a number, and the link is ours — wrapped in angle
 * brackets so Discord does not unfurl it beside the embed Cujo just built. The
 * embed is not structural: its title carries the pull request's title, which
 * is stranger-authored text on a payload for the first time, so it goes
 * through the same escaping, truncation and clamping as the run card's.
 *
 * A private run has no page (decision 57), so its ping renders with the title
 * unlinked — the same rule the card applies. That is where the answer is
 * anyway: the dismissal is `/cujo dismiss` on the pull request, not a button on
 * a board.
 *
 * Once the run leaves `blocked` — dismissed, or superseded by a newer commit
 * — this same message is edited in place: the embed is recoloured to the
 * outcome and the content says resolved, so nobody chases a link to a block
 * that is no longer there.
 */
export function buildPing(input: PingInput): DiscordMessagePayload {
  const { run, projection, links, roleId } = input;
  const blocked = run.status === "blocked";
  // Escaped the same way the embed heading is: a repo name may hold `_`, which
  // Discord reads as emphasis. Not `clean`, and not applied to the whole
  // string, because `escapeMarkdown` also defangs URLs — running it over the
  // finished content would break Cujo's own link.
  const where = escapeMarkdown(`${run.repo} #${run.prNumber}`);
  const link = runUrl(links, run);
  // Angle brackets rather than a bare URL: the brackets keep the link
  // clickable and stop Discord previewing the site beneath the embed, which
  // was a grey box saying nothing for every run that has ever been posted.
  // The suffix is built rather than interpolated so no trailing space is
  // left when there is no link.
  const suffix = link ? ` <${link}>` : "";
  const mention = blocked && roleId ? `<@&${roleId}> ` : "";
  const content = truncate(
    blocked
      ? `${mention}Cujo blocked ${where}. A maintainer can lift it with /cujo dismiss.${suffix}`
      : `Resolved (${run.status}) — ${where}.${suffix}`,
    LIMITS.content,
  );

  const critical = projection.findings.filter((f) => f.severity === "critical").length;
  const counted =
    critical === 0
      ? "No critical finding recorded."
      : critical === 1
        ? "1 critical finding."
        : `${critical} critical findings.`;
  const description = blocked ? `**Blocked.** ${counted}` : `Resolved — ${describe(run)}`;

  const embed = clamp({
    title: runTitle(run),
    ...(link ? { url: link } : {}),
    description: truncate(description, LIMITS.description),
    color: COLOR[run.status],
  });

  return {
    content,
    embeds: [embed],
    allowed_mentions: blocked && roleId ? { parse: [], roles: [roleId] } : { parse: [] },
  };
}
