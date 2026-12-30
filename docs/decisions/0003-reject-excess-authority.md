# ADR 0003: Reject `source_authority` above `REX_MAX_AUTHORITY`
Status: accepted (task 1.12, Phase 1C PR B). Decided by the User.
## Context
`source_authority` is a claim the client puts in the `memory_store` payload. Rex cannot verify it.
Task 1.11 adds `REX_MAX_AUTHORITY`, an operator setting that caps the highest authority a payload
may carry. Two behaviors are possible when a payload goes over the cap: lower the value to the cap,
or reject the call.
## Decision
- Reject. If any entry in a `memory_store` batch has a `source_authority` above `REX_MAX_AUTHORITY`,
  the whole call fails before anything is written. `memory_store` is atomic, so one offending entry
  rejects the batch.
- The error code is `AUTHORITY_EXCEEDS_LIMIT`. The message names the field (`entries[i].source_authority`),
  the value sent, the limit, and two ways out: send a lower authority, or have the operator change
  `REX_MAX_AUTHORITY`.
- An unset `REX_MAX_AUTHORITY` means no cap, which is the 0.1.x behavior. An invalid value stops
  the server at start with a message that lists the valid values.
## Why not lower silently
A lowered value hides the conflict from the agent. The agent believes it stored a `user_explicit`
fact and plans on that basis, while Rex holds an `agent_inferred` one that a later entry can
supersede. A rejection tells the agent at once that its claim was refused and gives it the value it
may use.
## Consequences
- A client that sends high authority today gets an error after the operator enables the option.
  The option is off by default, so nothing changes for anyone who does not set it.
- One entry over the limit blocks the other entries of its batch. The agent resends the batch with
  a lower value.
- The cap limits the highest rank a client can claim. It does not make the claim true. A client can
  still send the cap value on every entry, so Rex stays unsafe for mutually untrusted clients.
- The supersede hierarchy in `stage3-conflict.ts` is not changed by this decision.
## Amendment (task 1.14)
`memory_resolve_conflict` with `resolution: "merge"` creates an entry that Rex itself marks
`user_explicit`. Without a cap, a client could use it to create an active `user_explicit` entry even
when `REX_MAX_AUTHORITY=agent_inferred`. The merge entry now has authority
`min(user_explicit, REX_MAX_AUTHORITY)`. Nothing is rejected here, because the client sent no
authority. With the option unset the merge entry stays `user_explicit`.
## Amendment (task 1.15)
Capping the merge entry (task 1.14) is not enough when the sources already have a higher authority:
if `REX_MAX_AUTHORITY` is set after memories were stored with `verified_code`, a merge would
supersede them and leave an active entry with a lower authority, without any message. That is the
silent lowering this decision rejects. A merge now fails with `AUTHORITY_EXCEEDS_LIMIT` when any
source memory is above the limit, names the memory, and points to `keep_winner`, `invalidate_all`,
or a change of `REX_MAX_AUTHORITY`. Nothing is written. Merges of sources at or below the limit are
not affected. The check is on the sources, not on the merged content, so it also applies when the
merged text would only match an existing entry.
