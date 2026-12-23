# Cujo

Cujo reviews a pull request by reading it and, when reading is not enough,
running it where it can do no harm. This is the language its docs, code and
reviews use for that; one word per idea.

## Language

### The pull request

**Head**:
The commit a pull request proposes. Every **Run**, **Review** and **Block** belongs to exactly one head.
_Avoid_: tip, PR branch, latest commit

**Base**:
The commit the pull request would merge into. It is what **Head** is compared against, and the only place Cujo reads a repository's configuration from.
_Avoid_: main, target, parent

**Standards files**:
The documents in which a repository states its own conventions. A **Diff review** holds a change to them.
_Avoid_: guidelines, best practices, rules

### Runs

**Run**:
One attempt to review one **Head**. A new commit gets a new run; nothing is carried over from the last one.
_Avoid_: job, scan, build, pipeline

**Diff review**:
A **Run** that reads the change and the **Standards files** and executes nothing. Its **Findings** are never above `warn` and its **Review** is always advisory.
_Avoid_: static review, lint pass, light review

**Sandbox review**:
A **Run** that executes the pull request's code in a **Sandbox** and reviews what it did.
_Avoid_: full review, dynamic review, deep review

**Mode**:
Which of the two a repository gets, **Diff review** or **Sandbox review**. Some changes get a **Sandbox review** whatever the mode says.
_Avoid_: level, tier, profile

**Judge run**:
A **Sandbox review** of a repository that declared its commands. Cujo runs them with no model, and the agent only judges the result.
_Avoid_: declared run, fast path

**Gather run**:
A **Sandbox review** of a repository that declared nothing, where the agent works out what to run and runs it.
_Avoid_: legacy path, inferred run

**Clean**:
The outcome of a **Run** that produced evidence and found nothing `critical`.
_Avoid_: passed, approved, green

**Unproven**:
The outcome of a **Run** that posted a **Review** but ran no **Check** to the end. It shows nothing, so it does not pass.
_Avoid_: clean, inconclusive, skipped

**Superseded**:
The outcome of a **Run** that a newer **Head**, a re-review or a closed pull request made irrelevant.
_Avoid_: cancelled, stale, replaced

### Evidence

**Check**:
One kind of execution inside a **Sandbox review**: **Tests**, **Probes**, **Smoke** or **Detonation**. No check sees another's **Report**.
_Avoid_: step, stage, plugin

**Tests**:
The **Check** that runs the repository's own suite on **Base** and **Head** and names what passed on one and fails on the other.
_Avoid_: CI, unit tests

**Probes**:
The **Check** that calls the changed code with inputs chosen for this change, each with an expectation stated before it runs.
_Avoid_: experiments, fuzzing, ad hoc tests

**Smoke**:
The **Check** that boots the application, calls it, and stops it.
_Avoid_: health check, integration test

**Detonation**:
The **Check** that installs each dependency a pull request adds or changes while **Sensors** watch what the install does.
_Avoid_: dependency scan, audit, install check

**Report**:
The structured account a **Check** returns of what it ran and what happened. Reports are the only thing that leaves the **Sandbox**.
_Avoid_: result, output, log

**Sensor**:
An instrument that records what a command did while it ran: what it wrote, where it connected, what it read. A **Report** says which sensors were watching.
_Avoid_: monitor, hook, tracer

**Sensed command**:
A command run with the **Sensors** armed. Only one runs at a time, so what was observed belongs to that command.
_Avoid_: traced command, monitored run

**Decoy**:
A fake credential left in the **Sandbox** for code to find. Nothing has a reason to read it, so a read is evidence of malice.
_Avoid_: test secret, honeypot, fake token

**Egress**:
An attempt by code in the **Sandbox** to reach the network. Every attempt is recorded; only hosts the repository allowed get through.
_Avoid_: outbound call, network access, phone home

**Unknown host**:
An **Egress** destination that is neither a known package source nor one the repository allowed.
_Avoid_: suspicious host, bad host

**Coverage gap**:
Something a **Run** was meant to observe and could not, such as a command that timed out. It is reported, not counted as a failure.
_Avoid_: flake, error, miss

### Findings and the block

**Finding**:
One claim a **Review** makes about a change, with the evidence for it. Its severity is `info`, `warn` or `critical`.
_Avoid_: issue, comment, violation, alert

**Hard rule**:
A rule that forces a `critical` **Finding** when a **Report** carries positive evidence, and that the agent cannot overrule. Each one claims either broken correctness or malice.
_Avoid_: policy, guardrail, heuristic

**Build fact**:
A `warn` **Finding** derived from how the code is packaged, without running it.
_Avoid_: lint, static finding

**Rubric**:
The instructions the agent judges by once the **Hard rules** have had their say.
_Avoid_: prompt, system prompt, skill

**Review**:
The one thing Cujo posts on a pull request for a **Run**. It is advisory, or it is blocking; Cujo never approves.
_Avoid_: comment, approval, summary

**Block**:
A failed merge check on one **Head**, caused by a `critical` **Finding**. It ends only by a **Dismissal** or a new **Head**.
_Avoid_: hold, lock, gate, veto

**Dismissal**:
A person's decision to lift a **Block**, made on the pull request. Only someone with write access who is neither the author nor a bot can make it. The run record names that person its `approver`, a word kept from an earlier design; nothing is approved.
_Avoid_: unlock, approval, override, deny

**Conversation**:
An answer to a person who addressed Cujo on a pull request. It can explain a **Review**; it cannot post one or change a **Run**.
_Avoid_: chat, reply bot, follow-up review

### The trust boundary

**Trust boundary**:
The line between what holds secrets and what holds a stranger's code. Nothing secret is ever on the same side as the code.
_Avoid_: firewall, isolation, security layer

**Trusted side**:
Everything that holds a credential and decides. It never runs pull request code.
_Avoid_: server, backend, host

**Sandbox**:
The disposable place where pull request code runs, with no credential and no way back to the **Trusted side**. It is destroyed after the **Run**. "The box" is its accepted short form.
_Avoid_: container, VM, environment

**Crossing**:
One thing that passes over the **Trust boundary**, in either direction. Adding or widening one is a design change.
_Avoid_: integration, call, channel

**Harness**:
The runtime the agent lives in. It is on the **Trusted side** and answers only to Cujo.
_Avoid_: framework, agent server, runner

**Turn**:
One stretch of agent work inside the **Harness**, from a request to its end. A **Run** follows a turn.
_Avoid_: step, request, invocation

### People and surfaces

**Instance**:
One deployment of Cujo, with its own settings, models and history.
_Avoid_: server, tenant, environment

**Owner**:
A signed-in administrator of an installation, who can change an **Instance**'s settings and see its private **Runs**.
_Avoid_: admin, user, maintainer

**Operator**:
The person who deploys and runs an **Instance**: they set its environment and read its logs. An operator has no special access to the application itself; that is the **Owner**'s.
_Avoid_: admin, sysadmin, host, owner

**Registry**:
The repositories an **Instance** knows about, and whether each one is switched on.
_Avoid_: repo list, allowlist, config

**Board**:
The public, read-only view of **Runs** and their evidence. It shows nothing from a private repository and names no person.
_Avoid_: dashboard, galaxy, console, UI

### The gate (designed, not yet running)

**Plugin**:
A producer of evidence the gate runs against a pull request, each speaking the same contract. Plugins replace today's **Checks**.
_Avoid_: check, tool, extension

**Policy**:
The single rule that decides, from the evidence, whether a **Head** is blocked.
_Avoid_: hard rule, config, ruleset

**Verdict**:
The gate's one signed output for a **Head**: `pass`, `fail` or `indeterminate`, bound to exactly what it was computed from.
_Avoid_: status, result, score

**Executed evidence**:
Evidence that something ran and printed. Evidence a model or person only read is a **Reading**, and the **Policy** treats the two differently.
_Avoid_: proof, hard evidence

**Reading**:
Evidence that rests on someone, model or person, reading the code and giving a rationale.
_Avoid_: opinion, judgment, LLM finding
