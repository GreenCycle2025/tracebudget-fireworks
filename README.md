# TraceBudget

Find repeated read-only calls in agent traces, replay safe cache decisions and show how many tokens a change could save without hiding stale results.

[Buildathon](https://ultra-fast-buildathon.fireworks.ai/) · [Submission guide](https://ultra-fast-buildathon.fireworks.ai/what-to-submit)

Design stage. Build the working application using the registered Fireworks Nexus account. No Nexus usage or performance result is claimed yet.

## First build brief for Nexus

Build an offline browser tool with no server and no external dependencies. Open a synthetic JSONL sample or drop a local trace. Never upload traces. Show observed input tokens, estimated avoidable input tokens, unsafe repeats and a per-call explanation. Separate observed data from counterfactual estimates. Do not promise lower latency from token counts.

Use only successful, explicitly cacheable reads within the same tenant, session, operation, canonical arguments and data revision. Require a result digest and matching digest for retrospective comparisons. A write clears that tenant's cache. Fail closed on missing metadata, errors, changed results or malformed events. Never suggest suppressing writes. Render untrusted strings as text.

## Acceptance case

Read A at revision 1 for 120 tokens, repeat for 90, write A, then read A for 80. Only the second read qualifies. Expected avoidable input is 90 of 290 read tokens. Changing the second tenant, digest or revision must reduce this to zero. Include automated tests and a visible explanation for every decision.

## Evidence

Retain the actual build session and two redacted Nexus screenshots (Usage and Savings). Record a human narration showing the problem, architecture, live replay, model choice and a favorite Nexus feature with a concrete example. Check public repository contents before publication.
