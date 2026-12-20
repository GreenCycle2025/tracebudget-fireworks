# TraceBudget

Find repeated read-only calls in agent traces, replay safe cache decisions and show how many input tokens a change could save without hiding stale results.

[Buildathon](https://ultra-fast-buildathon.fireworks.ai/) · [Submission guide](https://ultra-fast-buildathon.fireworks.ai/what-to-submit)

Design stage. Built against the registered Fireworks Nexus account's problem statement. No Nexus usage figures or performance results are claimed — nothing here has been run on Nexus, and the tool itself runs entirely offline.

## What it does

TraceBudget is a single offline web page plus a pure analysis engine. Give it an agent trace as JSONL and it will:

- show **observed** input tokens — measured facts from the trace (reads, writes, malformed lines);
- **estimate** avoidable input tokens — a counterfactual: how many read tokens a strict cache could have skipped, if and only if every safety rule passes;
- count **unsafe repeats** — same cache key but a changed result, which a cache must never hide;
- give a **plain-language explanation for every single call**, so no number is unexplained.

Observed data and counterfactual estimates are visually separated in the page, because they are different kinds of statement: one is measured, the other is modeled.

## Open it

No server, no build step, no network. Just open the file:

- double-click `index.html` (or drag it into a browser tab).

The page loads a bundled synthetic sample (the acceptance case below) on start. To analyze your own trace, use **Choose a JSONL trace…** or drag-and-drop a `.jsonl` file onto the drop zone. Files are read locally with `FileReader` and never leave your browser — there is no upload, no server, and no external dependency of any kind.

## Run the tests

```
node --test
```

(or `node --test tests/tracebudget.test.js` for the explicit form). Requires only Node itself — no dependencies, no install step. The suite checks every sample in `samples/` against `samples/expected.json`, the acceptance case, malformed-line handling, canonical argument keys, the never-suppress-writes rule, that the page makes no network requests, and that untrusted trace strings are rendered as text (a functional DOM test that fails if any HTML-string path is used).

## Event schema

One JSON object per line. Fields:

| Field | Applies to | Type | Notes |
|---|---|---|---|
| `kind` | all | `"read"` or `"write"` | required |
| `tenant` | all | non-empty string | required |
| `session` | all | non-empty string | required |
| `op` | all | non-empty string | required |
| `args` | all | JSON object | required; compared in canonical form (key order independent, recursively) |
| `success` | all | boolean | required |
| `inputTokens` | all | number ≥ 0 | required |
| `cacheable` | reads | boolean | required for reads; the read must be *explicitly* marked cacheable |
| `revision` | reads | non-empty string | the data revision the read saw; missing → fail closed |
| `digest` | reads | non-empty string | digest of the read's result; missing → fail closed |

Blank lines are ignored. Anything else — invalid JSON, wrong types, missing required fields — is a **malformed event**.

## Decision rules

The engine replays the trace line by line, as a very conservative cache would:

- **Only successful, explicitly cacheable reads count.** A failed or unmarked read never qualifies, in either direction: it can't be avoided, and it can't seed a cache entry.
- **The cache key is tenant + session + operation + canonical arguments + data revision.** Canonical arguments sort object keys recursively, so `{"id":"A","version":2}` and `{"version":2,"id":"A"}` are the same call.
- **A repeat is avoidable only if the earlier read has a result digest and the repeat's digest is identical.** Same key, different digest → an *unsafe repeat*: the data changed, and serving the earlier result would hide that. Unsafe repeats are counted and never counted as avoidable.
- **Any write — successful or failed — clears that tenant's cache.** Later reads for that tenant must fetch fresh data.
- **Fail closed everywhere.** Missing metadata, errors, changed results, or malformed events never support a cache decision. A malformed line discards all cache state, because an unknown event could be a write for any tenant, and its tokens are excluded from observed totals.
- **Never suppress writes.** Writes are reported as "kept", and every write explanation says so explicitly.

## Acceptance case

Read A at revision 1 for 120 tokens, repeat for 90, write A, then read A for 80. Only the second read qualifies. Expected avoidable input is 90 of 290 read tokens. Changing the second tenant, digest or revision must reduce this to zero. Include automated tests and a visible explanation for every decision.

This is the bundled sample, and it is verified by the test suite along with every other sample in `samples/` (`samples/expected.json` maps each sample name to its expected avoidable input tokens; the `changed-*` samples each break exactly one rule and must all yield zero).

## Limits and honest caveats

- **The avoidable-token number is a counterfactual estimate, not a measurement.** The calls in the trace really happened and really spent their tokens; the estimate only says what a cache *could* have skipped under the rules above.
- **No latency claims.** Fewer tokens do not imply proportionally lower latency, and TraceBudget makes no latency claim of any kind. The page states this where the estimate is shown.
- **No Nexus usage or performance results.** Nothing here has been measured on Nexus.
- **Trust is bounded by the trace's metadata.** The engine trusts the recorded `revision` and `digest` fields. If the trace's revision tracking is wrong (a write happened without bumping the revision, or a digest was computed over different data), the estimate will be wrong in the optimistic direction. It cannot detect changes the trace did not record.
- **Cache-key granularity is an assumption.** Treating session + operation + arguments + revision as the identity of a read is the stated rule, not a proof; two calls with the same key but genuinely different semantics would be conflated.
- **Malformed lines are dropped, not repaired.** Their tokens are excluded from observed totals, so the observed figures are a lower bound when a trace contains malformed lines.
- **Token counts are as recorded.** The engine sums the `inputTokens` fields the trace reports; it does not count tokens itself.

## Evidence

Retain the actual build session and two redacted Nexus screenshots (Usage and Savings). Record a human narration showing the problem, architecture, live replay, model choice and a favorite Nexus feature with a concrete example. Check public repository contents before publication.
