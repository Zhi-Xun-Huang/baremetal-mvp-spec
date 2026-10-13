# W-02 Round 3 delivery (bounded R016 regression extension) — with R3-F01/F02/F03 repair

Status: **proposed / changes_required**. W02-P103 remains proposed; owner/approver TBD
(Q-05 change governance + security review still open). Not M0 sign-off, not production
qualification; W02-F102 stays open. The parent has not accepted v2 or any Q.

## 0. Provenance of this file (transparent history)

- Initial round-3 job (cededfb7a527): produced the 5-file extension below **without
  rereading the baseline** and inherited IDs from RELATIONSHIP-CONTRACT.md without
  section references. That miss was a requirement violation and is retained here on purpose.
- This repair (R3-F01/F02/F03, assigned by the parent; the worker owns the repair):
  rewrote this file and edited RELATIONSHIP-CONTRACT.md, PROPOSALS.md, DATA-MODEL.md,
  fixtures/README.md. No JSON, YAML, manifest, baseline or W-01 file was edited and no
  case was regenerated.

## 1. Exact changes of the original round-3 extension (unchanged facts)

| File | Change (as delivered by cededfb7a527; not re-executed by this repair) |
| --- | --- |
| openapi.draft.yaml | In `RelationshipBundle` only: `schema_version` const `…-v1` → `…-v2`; `cases` min/maxItems 16 → 20; Case `id` pattern RC001..016 → RC001..020. Rule/Violation ID patterns, `rules` (16), other schemas, public API untouched. |
| fixtures/relationship-cases.json | `schema_version` → `W02-P103-relationship-v2`; appended RC017..RC020. `/base`, `source_copy`, 16 rules / 170 clauses, RC001..016 otherwise unchanged. |
| (other three Markdown files) | Edited by the original job; this repair has since revised them (see §6). |

This repair did not re-diff those two machine files; the statements above are the
original job's claims plus the parent-reported checks in §5.

## 2. Compatibility statement (R3-F03)

- **Data level (additive):** the 16 original cases' graph data, `/base`, the 16 rules and
  170 clauses were preserved; RC017..RC020 were appended (parent-reported
  check: base/rules/old 16 cases preserved).
- **Schema level (NOT backward compatible):** the envelope const `schema_version`
  changed v1 → v2 and `cases` is now exactly 20 (min = max = 20). Therefore a **v1 bundle
  (v1 const, 16 cases) is rejected by the v2 schema/validator**, and a v2 bundle is
  rejected by a v1 schema. Do not read "additive" as a silent backward-compatible schema.
- Scope of the break: this is a draft W-02 offline fixture envelope only (RelationshipBundle).
  This repair makes **no claim** about the runtime, the public API or any deployed
  consumer. Only draft offline fixture version compatibility was analyzed; deployed
  consumers were not inventoried and no environment was queried, so whether any
  consumer is affected is unknown. The other OpenAPI schemas were not changed
  (parent-reported: only 4 permitted RelationshipBundle schema fields changed).
- Versions: relationship bundle `W02-P103-relationship-v2`; linked source file
  `linked-recovery.json` stays 0.4.0-candidate; baseline v0.2.0-draft. The parent has
  **not accepted v2** (nor any Q).
- Manifest: **HISTORICAL pre-refresh status** (earlier parent report): 662 entries, 18 old
  relationship-file hashes differing pending refresh. **Current state** per
  [ROUND3-VALIDATION.json](ROUND3-VALIDATION.json) (`manifest_entries` 666,
  `manifest_schema_matches` 666, `manifest_hash_mismatches` `[]`, i.e. zero mismatches;
  4 entries added by the parent for RC017..020). The manifest is not edited by this worker
  and I did not run the validator; the JSON was produced by the primary/parent
  (executed_by: primary, not worker). I read the JSON only; I did not recompute hashes.

## 3. New cases (mutation: replace, pointer relative to /base, pristine base each time)

| Case | Pointer | from | value |
| --- | --- | --- | --- |
| W02-RC017 | /fence/release_record/release_evidence/0/digest | sha256-v1:(64×c) | sha256-v1:(64×d) |
| W02-RC018 | /fence/release_record/release_evidence/0/artifact_ref | artifact:synthetic-release-1 | artifact:synthetic-release-absent |
| W02-RC019 | /evidence/4/intent_id | 51000000-0000-4000-8000-000000000002 | 51000000-0000-4000-8000-000000000099 |
| W02-RC020 | /evidence/5/artifact_ref | artifact:synthetic-release-2 | artifact:synthetic-release-1 |

Isolation reasoning is the original job's manual reading of the rule text (not re-verified
by this repair, which did not reopen relationship-cases.json): the mutated pointers appear
as operands only in R016 clauses. RC018 is a well-shaped but unresolved local artifact
locator. RC020 is schema- and parser-valid, so it is a data fault rejected by R016.
Placeholder digests are not real content hashes.

## 4. Baseline traceability — reread this repair (R3-F01)

Action log of this repair: I read in full, with the Read tool, work-packages/W-02-CONTRACT-TASK.md and its
mandatory inputs MVP-SPEC.md, OPERATIONS-AND-STATES.md, RUNTIME-CONTRACTS.md,
ARCHITECTURE.md, GLOSSARY.md, TRACEABILITY.md, COWORK-HANDOFF.md,
M0-DECISION-REGISTER.md, work-packages/W-01-REVIEW-TASK.md, plus the current W-02
PROPOSALS.md, DATA-MODEL.md, RELATIONSHIP-CONTRACT.md, fixtures/README.md and the previous
ROUND3-DELIVERY.md. I also ran one Grep on openapi.draft.yaml (the one long
`RelationshipBundle` line was omitted from display, so I did not read it) and on
VALIDATION-REPORT.md. I did not reread relationship-cases.json, the other W-02 contract
files, or the other fixtures this repair. Shell: none.

Mapping of the four R016 negatives to baseline text (existing IDs; sections are of the
named file). These are **design links, not passed tests**:

| Case | What the mutation breaks | Baseline anchors (file § / ID) |
| --- | --- | --- |
| RC017 digest differs between release_evidence/0 and evidence/4 | evidence digest equality between two local records | ARCHITECTURE.md §3.1 (FenceRelease row; closing paragraph "durable artifact reference＋digest" before success/release); RUNTIME-CONTRACTS.md §1.1 (COMPLETED string alone is not evidence); OPERATIONS-AND-STATES.md §3.1 G-08, G-11; TRACEABILITY.md §1 rows G-08, G-11; AC-04, AC-19, AC-21 (MVP-SPEC.md §10.2) |
| RC018 release artifact_ref unresolved locally | artifact reference does not resolve | ARCHITECTURE.md §3.1 (same paragraph); RUNTIME-CONTRACTS.md §1.2 (`artifact_ref` field), §1.1; MVP-SPEC.md §7 "AuditEvent / Artifact" row; AC-21; G-08 |
| RC019 evidence intent_id ≠ intent | evidence not linked to its dispatch intent | ARCHITECTURE.md §3.1 (DispatchIntent row: intent_id, job/step); RUNTIME-CONTRACTS.md §1.2 (job_id/step_id/correlation_id fields); G-03, G-11; T-34 (HANDOFF §4: "erase report wrong job/run"), T-29/T-30 |
| RC020 evidence/5 reuses evidence/4 artifact_ref | release_evidence/1 `artifact_ref` no longer equals its evidence/5 `artifact_ref` (evidence/5 now duplicates evidence/4's locator) | ARCHITECTURE.md §3.1 (FenceRelease needs evidence of each condition); PROPOSALS.md W02-P006 requires only a per-criterion artifact/digest/actor, **not distinct artifact IDs**. The pristine `/base/evidence` unique-`artifact_ref` property is a **bounded local test topology** declared in the W02-P103 relationship contract (algorithm step 4); it is neither a global baseline rule nor a W02-P006 requirement. RC020 is rejected because the release_evidence/1 ref no longer equals the evidence/5 ref; uniqueness alone does not establish global invalidity. A real durable artifact may address multiple criteria; the baseline does not rule that out, and no new policy is accepted here. |

Existing IDs carried and their accurate meaning (checked against the files above):
OP-08 `os_deploy`, OP-11 `power_on`, OP-15 `failure_reconcile`
(OPERATIONS §3.2); G-01/02/03/05/11 (OPERATIONS §3.1); AC-08/09/12/15/19/21
(MVP-SPEC §10.2); AL-10 BootFailedAfterWrite (RUNTIME §1.4); T-10/29/30 (HANDOFF §4).

Correction of the earlier wording "T-27/34/41 are the evidence/release-related anchors":
- **T-34** (HANDOFF §4; also TRACEABILITY G-08/G-10 rows): old-generation/check JSON replay,
  wrong nonce, OS-self-reported image hash, erase report with wrong job/run → rejected.
  Closest to RC017/RC019 (evidence correlation) but only analogous: the fixtures check string
  equality inside one synthetic graph, not replay, nonce, generation or trusted write
  evidence.
- **T-27** (HANDOFF §4; TRACEABILITY §2 structured events): fixed event schema, event_seq,
  job/step/plan/domain/correlation consistency, secret masking. Related to RC019 only
  by the shared "correlation consistency" idea; no event record is evaluated.
- **T-41** (HANDOFF §4): approval expiry/replay/cross-scope, ordered clean across expiry,
  collector/artifact over-permission. **Not exercised by R016 negatives**: no approval
  timing, scope or authorization is evaluated. Treat T-41 as a weak/contextual link,
  not as R016 coverage.

**Coverage verdict: partial.** The four cases add offline relationship-data checks only.
No storage-failure, permission/authorization, artifact-authenticity/durability, replay,
crash or other behavior test is claimed passed on the strength of matching references.

## 5. Checks

Parent-reported (NOT independently executed by this worker; reported by the parent in the repair
task): Python 3.14 / PyYAML 6.0.3 / jsonschema 4.19.2 checked all 20 graphs schema-valid
and the relationship expectations match (1 positive + 19 negatives, each of RC017..RC020 hits
W02-V016); base/rules/old 16 cases preserved, total 16 rules / 170 clauses, only 4
permitted RelationshipBundle schema fields changed; existing 662 manifest shapes still valid
(**HISTORICAL** pre-refresh figure; current manifest count is 666, see §2 and §8).

Source hashes: **not calculated by me.** The hash table in RELATIONSHIP-CONTRACT.md
("Read-input digests") is the inherited round-2 table and is **HISTORICAL**; this repair did
not recompute or verify it, and files such as openapi.draft.yaml and fixtures/README.md
have changed since.

Done by me this repair (file tools only, no shell, no validator): reading listed in §4;
consistency review of the five edited Markdown files against the facts above. No JSON/YAML
parse, schema/metaschema validation, rule evaluation, hashing or diff was run by me.

## 5a. Action log — second targeted Markdown repair (R3-F04/F05/F06)

Explicit main-agent findings, not an automatic retry. Read with file tools: ROUND3-DELIVERY.md
§2/§4, RELATIONSHIP-CONTRACT.md Round-3 sections (lines ~110–135, ~325–350), DATA-MODEL.md §5
(lines 70–75); located W02-P006 references via Grep only (PROPOSALS.md text not reread
in full this pass; its content is taken from the findings and the earlier §4 reading).
Not re-read this pass: ARCH §3.1 / OPERATIONS-AND-STATES / source files, JSON/YAML.
- R3-F04: §4 RC020 row and the contract's RC020 rows/anchor bullet no longer attribute
  distinctness to W02-P006; the unique-artifact property is described as the bounded local
  test topology of W02-P103 (step 4), rejection basis is release_evidence/1 ≠ evidence/5.
  Cases unchanged.
- R3-F05: §2 "none exists to break" removed; states only offline fixture compatibility was
  analyzed and deployed consumers were not inventoried/queried.
- R3-F06: DATA-MODEL.md §5 now says Job/Plan schemas exist in current YAML; the proposed
  generation/system serialization extension is not added or Owner-accepted.
Not executed: shell, parse, schema validation, hashing, diff. Counts unchanged (20 cases / 16 rules /
170 clauses). Parent-reported (not mine): offline hash/666 counts. No Q accepted; no M0
sign-off or qualification; first-failure history above remains.

## 6. Other-file updates in this repair

- PROPOSALS.md: W02-F102 text corrected (R016 now has RC017..020).
- DATA-MODEL.md §5: round-2 16-case facts kept as historical; current 20-case v2 bound
  added; still no formal Job/Plan schema or generation fields accepted.
- fixtures/README.md: R016 wording separates reference missing/duplicate checks from genuine
  authenticity/durability; no ambiguous "sender released" phrasing.
- RELATIONSHIP-CONTRACT.md: compatibility wording (§2 above), baseline anchors, historical hash
  label.

## 7. Residual non-coverage / open gates

- Profile / input-ref / snapshot-ref join: not covered (no profile closure invented).
- Single-field consistent-rewrite attacks, other fixtures, runtime/DB/sender/hardware
  behavior: not covered.
- VALIDATION-REPORT.md is round-2 history until the parent appends a new batch record; it
  is not a current-state statement. manifest.json is not called stale here: current
  figures are in ROUND3-VALIDATION.json (666 entries, zero hash mismatches). No further
  refresh is requested by this worker.
- W02-P103 open; Q-05 and security review open; no Q accepted; W02-F102 open;
  W-01/W-02 remain changes_required. UI/digest evidence ≠ artifact authenticity; native
  erase ≠ purge certificate; matching strings establish nothing about any sender.
- No M0 sign-off, no production qualification, no Owner decision; external mutation: none.

## 8. Peer-finding disposition (closeout)

Snapshot distinction: independent Codex peer job `505afaf52f34` reviewed the **PREVIOUS**
snapshot; its `source_changed` flag marks the three documents later changed by the parallel
repair `3df3d13835e7`. The peer did **not** review the repaired current text and its
conclusions are not claimed for it. Peer-reported scope (previous snapshot): 20 graphs
schema-valid; 16 rules / 170 clauses = 3400 evaluations, all 20 matching, RC17..20 only
W02-V016; 666 manifest expectations/hashes matching (643 valid / 23 invalid; mappings
19/44/12/10); source-hash/restore original-failure pass. Verdict was changes_required.

| Finding | Evidence | Author | Status |
| --- | --- | --- | --- |
| peer:R3-F001 unsupported "none deployed consumer" claim (Delivery §2) | §2 now says only offline fixture compatibility was analyzed; deployed consumers not inventoried (parent:R3-F05; repair `3df3d13835e7`) | Claude worker | addressed_in_candidate_pending_primary_verification |
| peer:R3-F002 W02-P006 uniqueness claim (Delivery §4, Contract Round 3) | §4 RC020 row and contract bullet: uniqueness is a bounded local topology of W02-P103 step 4, not W02-P006 (parent:R3-F04; repair `3df3d13835e7`) | Claude worker | addressed_in_candidate_pending_primary_verification |
| peer:R3-F003 (advisory) manifest "pending"/662/18-mismatch wording | §2, §5, §7 and contract bullet relabelled HISTORICAL; current figures cite ROUND3-VALIDATION.json | Claude worker (this closeout) | addressed_in_candidate_pending_primary_verification |

None is self-accepted; no M0 or Q acceptance is implied. The primary will check the exact
diff and predicate closure.

Preservation limitation (retained): the parent holds the first-job baseline used to confirm
that the original 16-case content was preserved. The peer's copied snapshot could not find
the v1 file, so historical preservation is **parent-reported, not peer-verified**.

Reference figures (parent/primary-reported; not run by me): 20 graphs, 666 manifest entries,
1 positive + 19 negatives. Coverage of the R016 negatives is partial and not runtime.
Candidate W02-P103 stays open; W02-F102 stays open.

## 9. Closeout file record

- Files actually read this closeout: ROUND3-DELIVERY.md, RELATIONSHIP-CONTRACT.md
  (grep plus lines 305–358), ROUND3-VALIDATION.json (lines 1–80 and a count only).
- Files changed: ROUND3-DELIVERY.md, RELATIONSHIP-CONTRACT.md (Markdown only).
- NOT EXECUTED: shell, validator, parse, schema validation, hashing, diff. Hashes
  calculated: none.
