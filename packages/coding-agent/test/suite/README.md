# Coding agent suite tests

Use `test/suite/` for the new harness-based test suite around `AgentSession` and `AgentSessionRuntime`.

Rules:
- Use `test/suite/harness.ts`
- Use the faux provider from `packages/providers/src/providers/faux.ts`
- Do not use real provider APIs, real API keys, network calls, or paid tokens
- Keep these tests CI-safe and deterministic
- Do not use or extend the legacy `test/test-harness.ts` path unless a missing capability forces it

## Request-fact invariants

`test/suite/invariants.ts` holds the checks for facts that reach the provider.
Use them instead of hand-written comparisons.

- `expectRequestContinues(previous, next, { ignore })` — the provider caches the
  prefix of each request, so every later request must extend the one before it.
  Pass the `messages` each provider call received, in order. Use `ignore` for
  request-scoped messages that intentionally move between turns, such as a task
  snapshot.
- `expectCustomMessagesMatchTranscript(harness)` — a custom message is one fact:
  the message the session holds must equal the message its transcript entry
  projects, field for field including `timestamp` and the `entryId` that names
  the entry it was written as. Call it once the session is
  idle; mid-run state can legitimately lead the transcript.

A new feature that adds a durable request fact — a mode, an approval, a decision
— needs a replay regression: reopen the same session file in a second harness and
assert that its first request continues the first runtime's last request. Do not
assert a memory-held position instead; a resumed runtime has no memory.
