# W-02 offline relationship contract candidate

Version: W02-P103-relationship-v2 (round 3; additive at the fixture-data level: the
first 16 cases, `/base`, 16 rules and 170 clauses are preserved and RC017..020 are
added. **Not schema-backward-compatible**: the bundle `schema_version` const is v2 and
`cases` is exactly 20 (min = max = 20), so a v1 bundle (16 cases) is rejected by the v2
validator and vice versa; see "Round 3 additive revision (v2)". The linked source file
remains schema 0.4.0-candidate; the parent has not accepted v2). Baseline:
baremetal-mvp-spec v0.2.0-draft.
Status: **proposed / changes_required**. Addresses a bounded part of W02-F102;
does not close that finding or grant M0 sign-off. W02-P103 covers the new fixture
envelope, execution/generation/state-context/binding projections, evidence
linkage metadata and offline rule vocabulary. Q-05 change-governance and security
review are required; accountable owner and approver remain TBD. Q-02/03/09/11
also govern identity, scope, binding authority and evidence retention. Nothing
here changes an accepted decision, shared enum, gate or operation state.

## Scope and source audit

(Round-2 source audit, historic. The round-3 worker's initial job did not reread the
baseline; the R3-F01 repair did reread it — see "Round 3 additive revision (v2)" and
ROUND3-DELIVERY.md §4.)

Read the W-02 task and all nine mandatory baseline/task inputs, plus current
DATA-MODEL, PROPOSALS, IDEMPOTENCY-CONTRACT, fixtures/README, the complete
openapi.draft.yaml, linked-recovery.json and targeted records.json projections
(JobStep, DispatchIntent, FenceRelease, IdempotencyAdmission, HostBinding,
CollectorSession, Artifact, Node/NodeBinding). Also read fence-active.json,
approval-valid.json and job-submission-valid.json. Baseline specifications are
0.2.0-draft; task/decision-register documents are 0.1.0-draft; W-02 inputs are
0.4.0-candidate. Their statements are design requirements, not live-state facts.

The existing `fixtures/linked-recovery.json` needs no correction to its present
job/plan/approval relationships. At `/original` and `/recovery`, job plan IDs and
digests equal their designated plans. Both approvals match the corresponding
plan ID, digest, requester and scope; consumed execution IDs equal the designated
jobs. The recovery plan links to the original job, whose recovery list contains
the independent recovery job. Plans share node and single impact domain; their
operation IDs are `os_deploy` and `power_on`. Original state/result are
`failed` / `BOOT_FAILED_AFTER_WRITE` / `failed`; recovery state/outcome are
`succeeded` / `completed`. These values are synthetic expected snapshots.

The source state vector keeps provision `deploy failed`, power `on`, target
`active`, and maintenance true. This is a permitted failure divergence, not a
new operation state. `/state_vector/job_state/{raw,normalized}` are null and have
no selected-job reference. Neither Job nor Plan currently serializes generation
or system identity. Step/fence arrays are empty and the source has no intents,
release records or artifact linkage metadata. Consequently schema validity
alone cannot establish the missing joins or evidence provenance.

Only two new files are submitted: this document and
`fixtures/relationship-cases.json`. **linked-recovery.json remains byte-for-byte
unchanged.** The new bundle embeds the whole linked-recovery payload at
`/base/linked`, preserving all existing IDs, plan/approval fields and the entire
original job. Four explicitly declared copy enrichments are proposed:

| Source pointer in linked-recovery.json | Embedded value in relationship-cases.json, under /base/linked |
| --- | --- |
| /recovery/step_ids | One local recovery JobStep ID |
| /recovery/fence_ids | One local historical recovery ResourceFence ID |
| /state_vector/job_state/raw | succeeded |
| /state_vector/job_state/normalized | succeeded |

`/base/state_context/job_id` selects the recovery job for that job-state
dimension. The original failed job remains separately visible and immutable.
Power recovery retains the original deployment generation: it creates no new OS
write. The proposed binding is a synthetic frozen projection, not an actual
NodeBinding attestation or proof of authorized scope. No secret/credential or
ConfigDrive content is present. Plan profile/input/snapshot refs inherited from
the source are illustrative and outside this graph's evidence closure; they are
not promoted into evidence of this execution.

## Standalone bundle and rule meaning

The JSON contains one self-contained positive graph, 16 rules (170 clauses) and
20 cases: one pass (RC001) and 19 isolated, one-field replacement rejects
(RC002..RC020; RC017..020 are the round-3 R016 additions). Each case includes an
exact source filename/root pointer, all operand source pointers for its named
rules, the exact mutation pointer/from/value, expected schema validity,
expected pass/reject and exact expected violation IDs. Pointers in rules and
mutations are relative to `/base`; `source_refs` are absolute JSON pointers in
the named file. RFC 6901 escaping applies. There are no external evidence
record refs or generic `facts` used as assertions of success.

All cases have `expected_schema_valid=true`: every mutation is structurally
permitted by the relevant existing/proposed schema, while it contradicts a
cross-record relationship. `expected_*` values are test oracles, never inputs
to the predicate being evaluated. `execution_status=not_executed` describes
runtime execution even when an offline relationship evaluator is run.

The machine-readable normative operands are `/rules` in the bundle. A rule is
the conjunction of its clauses; any false clause yields its single violation
ID. Missing operands fail closed. The rule IDs and violation IDs are local
W-02 identifiers, **not new shared reason codes**. All rules run on every case;
`relationship_rule_ids` highlights the intended fault and is not a filter.

| Rule / violation | Relationship | Negative case and exact replaced pointer relative to /base |
| --- | --- | --- |
| W02-R001 / W02-V001 | Job/execution ↔ immutable plan ID and digest | W02-RC002: /linked/recovery/plan_id |
| W02-R002 / W02-V002 | Approval ↔ plan ID, digest, requester | W02-RC003: /linked/recovery_approval/plan_digest |
| W02-R003 / W02-V003 | Represented record scopes ↔ binding scope | W02-RC004: /linked/recovery_approval/scope |
| W02-R004 / W02-V004 | Plans/execution/deployment/state/evidence/fence node ↔ binding | W02-RC005: /linked/recovery_plan/node_id |
| W02-R005 / W02-V005 | Execution and evidence system URI ↔ binding | W02-RC006: /execution/system_uri |
| W02-R006 / W02-V006 | Single impact domain ↔ binding/execution/fence/evidence | W02-RC007: /linked/recovery_plan/impact_domain_ids/0 |
| W02-R007 / W02-V007 | Recovery/state/evidence generation ↔ original deployment generation | W02-RC008: /execution/deployment_generation |
| W02-R008 / W02-V008 | Intent/step job and intent digest ↔ recovery execution | W02-RC009: /intent/job_id |
| W02-R009 / W02-V009 | Intent ↔ step IDs, backreference and logical operation | W02-RC010: /intent/step_id |
| W02-R010 / W02-V010 | Fence holder, job fence ref and epoch ↔ recovery | W02-RC011: /fence/holder_job_id |
| W02-R011 / W02-V011 | Release evidence job ↔ recovery execution | W02-RC012: /evidence/4/job_id |
| W02-R012 / W02-V012 | Release and its evidence ↔ current fence ID | W02-RC013: /evidence/4/fence_id |
| W02-R013 / W02-V013 | Approval consumption/admission/step ↔ designated execution | W02-RC014: /linked/recovery_approval/consumed_execution_id |
| W02-R014 / W02-V014 | Selected job-state, provision and power ↔ separate source records | W02-RC015: /state_context/job_id |
| W02-R015 / W02-V015 | Original failure preservation, reciprocal recovery link, independent IDs/key/digest | W02-RC016: /linked/original/state |
| W02-R016 / W02-V016 | Artifact refs/digests/criteria/intent refs resolve locally | W02-RC017: /fence/release_record/release_evidence/0/digest; W02-RC018: /fence/release_record/release_evidence/0/artifact_ref; W02-RC019: /evidence/4/intent_id; W02-RC020: /evidence/5/artifact_ref |

Round-3 R016 cases (all `expected_violation_ids` exactly `["W02-V016"]`, schema-valid, one scalar replace on the pristine `/base`):

| Case | Replaced pointer (relative to /base) | from → value | Why only R016 rejects |
| --- | --- | --- | --- |
| W02-RC017 | /fence/release_record/release_evidence/0/digest | `sha256-v1:c…c` → `sha256-v1:d…d` (valid shape) | release digest no longer equals `/evidence/4/digest`; no other rule reads digests |
| W02-RC018 | /fence/release_record/release_evidence/0/artifact_ref | `artifact:synthetic-release-1` → `artifact:synthetic-release-absent` | well-shaped locator absent from local `/evidence`; an unresolved artifact locator, not a missing JSON pointer; no other rule reads it |
| W02-RC019 | /evidence/4/intent_id | `…0002` → `51000000-0000-4000-8000-000000000099` (valid UUID) | evidence no longer links to `/intent/intent_id`; R011/R012 do not read intent_id |
| W02-RC020 | /evidence/5/artifact_ref | `artifact:synthetic-release-2` → `artifact:synthetic-release-1` | release_evidence/1 `artifact_ref` no longer equals the evidence/5 ref (rejection basis); the resulting duplicate of `/evidence/4/artifact_ref` alone is not claimed globally invalid |

RC020 is a data fault: parser and schema accept the mutated graph, so it must not be
classified as success. The step-4 unique-artifact local topology check (a bounded test
topology, not a baseline or W02-P006 rule) applies to the
**pristine base only**; mutated graphs are never topology-checked, only schema-checked
and rule-evaluated, so R016 (not invalid_fixture) rejects RC020.

W02-RC001 is the positive expected pass over all rules. No other positive case
is implied. The released fence is a historical synthetic snapshot: equality
checks validate which fence/job/intent its four criterion records describe.
They **cannot authorize a release** or establish that any criterion is true.
Artifact digest strings are placeholders with valid shape, not recomputed
content hashes. The `acknowledged` intent retains its legal phase; the separate
power evidence snapshot is the asserted completion observation. An ACK alone
is never interpreted as operation completion.

Traceability is limited to D-01/02/05/06/07/09, OP-08/11/15, G-01/02/03/05/11,
AC-08/09/12/15/19/21, T-10/27/29/30/34/41 and AL-10. These are design coverage
links, not reports that those runtime tests passed. Generic `record_refs` in
other ContractCase fixtures remain illustrative schema examples and are
explicitly **not evidence of the same execution**.

## 候選 schema 的單一來源（主 agent 整合後）

主 agent 已將 worker 的新 envelope／sidecar schema 整理至 `openapi.draft.yaml#/components/schemas/RelationshipBundle`，另有 `RelationshipBase`、`RelationshipCase` 兩個alias。此處不維護重複schema副本；只供合成fixture，非新增API入口或已接受業務實體。Schema與Proposal均維持W02-P103/proposed。

離線validator只註冊本地YAML為 `urn:aidc:openapi`，拒絕其他URI／網路retrieve，以該根文件解析本地$ref；逐schema metaschema後驗bundle與每個重建graph。Base/Case的定義見RelationshipBundle內的$defs。

`Operand.value`, mutation `from` and mutation `value` intentionally allow any
JSON value: they are constants/test input, not executable code. Actual input
types and legality are checked by Base/OAS schemas after replacement. No JSON
Schema keyword here purports to perform cross-record comparisons.

## Precise offline validation algorithm

1. Read only these two fixture files and the local YAML/OpenAPI component schema. Reject
   duplicate JSON keys and nonfinite numbers. Do not execute project scripts,
   fixture strings, infrastructure tools or URI contents. Record input bytes
   SHA-256 and validator/version separately from relationship results.
2. Validate the proposed OpenAPI component schema and envelope with Draft 2020-12 and
   formats, registering the local OAS document as above. Require unique case,
   rule and violation IDs, exactly W02-RC001..020 and W02-R001..016, with matching
   W02-V001..016. Reject missing, duplicate or unrecognized IDs/metadata.
3. Verify `source_copy.sha256` against the unchanged linked-recovery file.
   Deep-copy `/base/linked`; restore just the four declared enrichment pointers
   from the source and require structural equality with the source payload.
   Also require the embedded original job equal the source original job before
   any case mutation. A hash/projection mismatch is **source_drift**, not a
   passing relational case; halt and ask the parent to rebase the proposal.
   No JCS/digest recomputation is implied by this byte-hash check.
4. Check this bounded topology before running cases: both plan impact lists
   have exactly one item; original evidence list has two and recovery has one;
   recovery step/fence lists each have one; intent resource_keys has two; step
   evidence_refs has one; fence release_evidence has four, one per existing
   criterion enum, in the fixed order shown in `/base/evidence/4..7`. Require
   distinct evidence artifact_refs, distinct original/recovery job IDs, and
   nonnull release_record. This topology check runs once on the pristine `/base`
   before any mutation and never on a mutated copy. IDs are unique within each entity type; equal IDs
   across different entity types are not automatically a violation. This graph
   models one historical node fence, not the complete domain-acquisition set.
   A topology/envelope error is **invalid_fixture**, not an expected W02-Vxxx.
5. For each case, verify `source` equals
   `relationship-cases.json#/base`. From its named rule IDs, collect every
   pointer operand, prefix with `/base`, pair with the exact source filename,
   deduplicate and require set equality with `source_refs`. Require every
   locator resolves; prohibit traversal, unknown files and unresolved pointers.
   For rejects require the mutation pointer is among those operand pointers.
6. Deep-copy the same pristine base anew for each case. RC001 must have no
   mutation. Every other case must have exactly one replace, a nonempty pointer
   to an existing **scalar leaf**, exact structural equality of old value and
   `from`, and `value != from`. Replace only that leaf; recursively diff the
   before/after graphs and require exactly that one path changed. Never mutate
   the source, other cases, rules, expected values or shared baseline.
7. Validate the reconstructed base against `RelationshipBase`, including all
   referenced OAS entity schemas, and compare that result to
   `expected_schema_valid`. All 20 must be schema-valid. Do not validate only
   the envelope and then count its payloads as covered. Keep schema diagnostics
   separate from relational diagnostics; abort malformed inputs rather than
   translating schema failures into a desired relationship rejection.
8. Evaluate **all** rules in numeric ID order against the reconstructed base.
   Resolve each pointer with RFC 6901 (`~1` = `/`, `~0` = `~`), checking every
   object member and nonnegative array index exists. Never use permissive
   `.get()` defaults, normalize strings, coerce UUIDs, cast booleans to integers,
   omit nulls, or treat missing as null. `equal` means recursive JSON structural
   equality (object key order irrelevant, array order significant, primitive
   types preserved); `not_equal` is its negation. Compare literal `value`
   operands as data. A missing/unresolvable operand causes its rule to fail;
   collect every failing rule's violation once, even if several clauses fail.
9. Compare the exact set of computed violation IDs to
   `expected_violation_ids`; derive `pass` only from an empty computed set,
   otherwise `reject`, and compare to `expected_result`. The positive expects
   no violations; each of the 19 negatives expects exactly one. A mismatch is a
   failed offline test, not evidence that the graph is safe. Report per-case
   schema result, computed IDs and expectation match. Leave runtime execution
   status as not_executed. Retain immutable input and expected records.

String equality of resource keys to the exact synthetic node/domain literals
in R004/R006 is a bounded fixture check. General production validators should
derive those keys from a reviewed authoritative binding rather than generalize
these literal identifiers. These rules deliberately test local immutable
references, not a claim that changing all records consistently is trustworthy.

## Checks and remaining limits

Completed in the round-2 worker (historic, not the round-3 repair): read-only document/source inspection; SHA-256 input
inventory; apply_patch edits restricted to the two new W-02 files; transient
in-memory JavaScript evaluation followed by an independent read-only inline
Python evaluator against the saved files. No persistent validator code or
installed tool is part of the proposal. The parent integrates manifest entries and output hashes;
this standalone proposed envelope is not yet in the immutable existing manifest.

Full OpenAPI and full JCS tool checks: **not_executed / unavailable**. Runtime,
simulator, DB uniqueness/foreign-key/CAS/transaction isolation, concurrency,
authorization/re-authorization, actual approval consumption timing, expiry,
revocation, unknown/crash/restore histories, sender proven extinction and
external/background completion: **not_executed**. Fixture equality cannot
establish any of them, artifact authenticity/bytes/durability, trusted physical
identity, freshness, qualification, absence of conflicting work, upstream
exactly-once, or permission to release a fence. Matching `sender_cannot_send`
criterion refs is not evidence that a sender cannot send.

The fixture has no AX acceptance run, erase/use/release-generation proof,
workload drain proof, OS-image-content verification or readiness derivation.
Provision `deploy failed` and maintenance true preclude workload_ready here;
the original prose error is not used as a predicate. Other state dimensions
remain unknown/null. No positive production/lab qualification is implied.
Original deployment steps/fences/timers and immutable profile/input ref joins
are not expanded. R016 now has four isolated negatives (RC017..020, round 3) but
still no profile/input-ref join; broader artifact and
profile coverage, all other fixtures and any adversarial consistent rewrite
remain W02-F102 gaps. W-01/W-02 remain changes_required until reviewed evidence
satisfies acceptance items. External/hardware actions: **none**.

Actual offline results (2026-10-12) — **historic round-2 record for the 16-case v1
bundle; not re-executed for v2 / RC017..020 by the round-3 worker (no shell):**

- Strict on-disk JSON parsing (duplicate-key and nonfinite-number refusal),
  source hash/copy projection, topology, rule/case ID inventories, all 16 exact
  operand source inventories and 15 isolated scalar replacements: passed.
- All-rule relationship evaluation: 16/16 expectation matches; one positive
  pass, 15 rejects each with exactly the named violation ID. This is fixture
  relationship validation, not execution of T-10 or any runtime test.
- Proposed schema metaschema, whole envelope and each of 16 reconstructed
  Base graphs against the OpenAPI component schema and locally registered existing
  OAS component schemas, with FormatChecker: passed. No remote refs fetched.
- Toolchain actually used: Python 3.14.4 (`python3 -B`), jsonschema 4.19.2,
  PyYAML 6.0.3, referencing 0.36.2. Initial `python` invocation was unavailable
  and ran no validation; verification was rerun successfully with `python3`.
- All 20 input digests below still match current bytes. Before/after hashes of
  `m0-review` and `work-packages` showed zero changed/deleted existing files and
  exactly these two additions. Both additions had no trailing whitespace.
  Git diff/status was unavailable because this copied snapshot has no Git
  repository metadata; file-hash comparison supplied the scope check.

No result above accepts W02-P103 or closes W02-F102. Parent review, manifest
integration/hashing, Q-05/security approval and broader coverage remain open.

## Read-input digests (SHA-256 bytes, before edits) — HISTORICAL round-2 table

This table was inherited unchanged from the round-2 job. It was **not calculated or
re-verified by the round-3 / R3-F01 repair worker**, and several listed files
(for example openapi.draft.yaml, fixtures/README.md, DATA-MODEL.md, PROPOSALS.md) have
changed since. Treat it as a historical record, not a current digest list.

| Input relative to project root | Digest |
| --- | --- |
| MVP-SPEC.md | 87470c15707b5c45a488050e6bb5f7c9882ea9587a388297d531015e7c4f242c |
| OPERATIONS-AND-STATES.md | a39d64308069393ddfc1892df15078b64930e24a6f36d5383e24824114b57df0 |
| RUNTIME-CONTRACTS.md | 6b02a060f55d555edb26c6194570b99d88386e704a6aa9513cae9383cfce0cfa |
| ARCHITECTURE.md | 4c95901414a3f316d479bc104e4f74de4ea81db3fe114d07e55d4b90776bbec4 |
| GLOSSARY.md | e3700a17e5efc2691854d8f989d7f1bace420af2787c956afab9ed1de43db217 |
| TRACEABILITY.md | e8cae8768e08a2eee24b9065606bda60c4c1398e03f55df183b3ae3deb2d9671 |
| COWORK-HANDOFF.md | ca6cabf1ec0be83c04ee8c3ffb51e517270ba2c26dea3cd50e26f53a1494824f |
| M0-DECISION-REGISTER.md | 82989aeaf67381e2675a1b550fbd9f01107d8abc6ecc551af4c9213e3ea81389 |
| work-packages/W-01-REVIEW-TASK.md | 850a21a96510cc1ae59597e11395431bb3f214806617f0e82d975ddd0f53cdbf |
| work-packages/W-02-CONTRACT-TASK.md | 7c323361947863b741ba20049cd7d0dab6b3f2891e02562729582b6eae6e2498 |
| m0-review/W-02/DATA-MODEL.md | 9bd3714ab3be5160367171b2cde75933290dd7b7e27339163b34b6721d2dcfbb |
| m0-review/W-02/PROPOSALS.md | 852e41c6bb6c7ff33caad2d045bab5229f851e29c267a1347f4b6cc946cb7087 |
| m0-review/W-02/IDEMPOTENCY-CONTRACT.md | b6776e8447c90a281eb0cf79b63272578ea7e4c6924e04484635b60db7ead4e8 |
| m0-review/W-02/fixtures/README.md | 2736f048a38ef85bf42af1c30d1dd24f37a7105a9c85cf6f210320858c607a9c |
| m0-review/W-02/openapi.draft.yaml | f1c5726e204fdac3c3973236470787a00ff3717e86936a65684f6ec36b40290a |
| m0-review/W-02/fixtures/linked-recovery.json | 965f67fad84c182d2951a55600f8c399bf1b727e6924812c95ba1db37df9f92c |
| m0-review/W-02/fixtures/records.json | e3282ded3608fc354b156a446a70050f4ff03b44c2612c1dfc9a1a7585d74b04 |
| m0-review/W-02/fixtures/fence-active.json | 0f2e1fe88dbe900bb8d91a3eea1ef7c117f5a1c3b602b4f2152ef76fc9ee23b1 |
| m0-review/W-02/fixtures/approval-valid.json | a472b899ef1f7d8bee6a6fd4be4d40b6953850401c8d9d18e4d868dd7012cc42 |
| m0-review/W-02/fixtures/job-submission-valid.json | 51f97843c2535cdc276a2965819ebc48ebbcbac8e2ab208d5823fdec061760ce |


## Round 3 additive revision (v2)

- Cardinality: `cases` exactly 20 (RC001..020); rules stay exactly 16 / 170 clauses;
  Rule/Violation IDs stay 001..016. Schema single source: `RelationshipBundle` in
  `openapi.draft.yaml` (const schema_version `W02-P103-relationship-v2`, Case ID
  regex RC001..020); no schema copy is kept here. Old linked source stays
  0.4.0-candidate.
- `source_refs` of RC017..020 are derived exactly as in step 5: the deduplicated
  operand pointers of R016 (47 pointers), prefixed `/base`, evaluated with **all 16
  rules**; `relationship_rule_ids` = `["W02-R016"]` only highlights the fault.
- These are offline fixture assertions. No runtime, simulator, DB, sender, or
  hardware claim; `execution_status` stays `not_executed`. Matching digest/ref/
  intent strings does not prove artifact authenticity, bytes, or that any sender
  released; UI/digest evidence is not artifact authenticity.
- Compatibility (R3-F03): RC001..016 data, `/base`, rules and clauses are preserved
  (parent-reported), but the envelope const `schema_version` (v1 → v2) and
  `cases` min/maxItems (16 → 20, exactly 20) mean a **v1 bundle is NOT accepted by the
  v2 validator**. No silent backward-compatible schema is claimed. The break is limited to
  this draft offline fixture envelope; no runtime or public API break is claimed. Source
  file version stays 0.4.0-candidate; the parent has not accepted v2.
- R016 baseline anchors (R3-F01; reread this repair; design links, not passed tests):
  RC017 digest equality and RC018 unresolved artifact_ref → ARCHITECTURE.md §3.1
  (FenceRelease row and the paragraph requiring durable artifact reference + digest),
  RUNTIME-CONTRACTS.md §1.1/§1.2 (`artifact_ref`), OPERATIONS-AND-STATES.md §3.1 G-08/G-11,
  AC-21. RC019 intent link → ARCHITECTURE.md §3.1 DispatchIntent row, RUNTIME §1.2
  correlation fields, G-03/G-11, T-29/T-30. RC020 → rejected because
  release_evidence/1 `artifact_ref` no longer equals the evidence/5 ref. W02-P006
  requires only per-criterion artifact/digest/actor, not distinct artifact IDs; the
  pristine-base unique `artifact_ref` is a bounded local test topology (step 4 of this
  contract), not a global baseline rule. A real durable artifact may address multiple
  criteria; the baseline does not rule that out, and no new policy is accepted. T-34 (HANDOFF §4, wrong job/run erase report) is analogous to
  RC017/RC019 only; T-27 (event schema/correlation) is a loose analogy; T-41 (approval
  expiry/replay/scope, artifact over-permission) is **not exercised** by these
  negatives. Coverage of R016 is **partial**: no storage-failure, authorization,
  artifact-authenticity/durability or other behavior test is claimed passed.
- Round-3 checks: the worker did manual review only. Parent-reported (not independently
  executed by the worker): Python 3.14 / PyYAML 6.0.3 / jsonschema 4.19.2 found all 20
  graphs schema-valid and expectations matching (1 positive, 19 negatives; RC017..020
  each hit W02-V016), with base/rules/old 16 cases preserved, 16 rules / 170 clauses, and
  only 4 permitted RelationshipBundle schema fields changed. **HISTORICAL pre-refresh
  status:** an earlier parent report had 662 manifest entries with 18 old relationship-file
  hashes differing pending refresh. **Current:** [ROUND3-VALIDATION.json](ROUND3-VALIDATION.json)
  records 666 entries, 666 schema matches and zero hash mismatches (4 entries added by the
  parent); it was produced by the primary, not run by the worker. VALIDATION-REPORT.md is
  round-2 history until the parent appends a new batch record. See ROUND3-DELIVERY.md §2, §8.

## 主 agent 第二輪接收附記（2026-10-12）

cowork_result job `8856c8568416` 完成指定兩個新增檔；linked-recovery.json未修改。回報source drift為主agent同時整理的W-01三檔，無W-02重疊；主agent另外核對W-02輸入hash與兩包依賴後才纳入候選。新schema整理至YAML單一來源，新增manifest條目與實際hash由主agent計算；整合後的檢查結果見VALIDATION-REPORT.md。上方worker完成時的「尚未加入manifest」保留為當時紀錄，不描述整合後狀態。
