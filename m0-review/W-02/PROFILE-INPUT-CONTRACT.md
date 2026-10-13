# W-02 profile / input / snapshot linkage contract candidate

Version: W02-P104-profile-input-v1 (round 4, bounded). Baseline: baremetal-mvp-spec v0.2.0-draft.
Status: **proposed / changes_required**. Fixture: `fixtures/profile-input-cases.json`. Schema single source:
`openapi.draft.yaml#/components/schemas/ProfileInputBundle` (nested `$defs`), with alias schemas
`ProfileInputBase` and `ProfileInputCase`; no schema copy is kept here.

This is a bounded, offline, fixture-only proposal. It does not accept any Q, does not change a shared
enum, gate, operation state or the core Plan/Job fields, is not an API payload, and does not grant M0
sign-off or any qualification. Freezing this task contract is **not** M0 sign-off. Actual Owners and
approvers for Q-02, Q-03, Q-05, Q-11, Q-14 and Q-15 remain TBD (M0-DECISION-REGISTER.md §3); nothing here
is a decision on their behalf.

## 1. Why this exists (gap it addresses, not closes)

Historical limits are kept as written, not re-labelled as closed:

- `fixtures/README.md` ("覆蓋的正確口徑"): of 219 ContractCase cases, 217 reference shared plan/fence
  examples; this is not same-execution evidence.
- `RELATIONSHIP-CONTRACT.md` ("Checks and remaining limits"): the round-2/3 graph states that original
  steps/fences/timers and "immutable profile/input ref joins are not expanded"; plan profile/input/snapshot
  refs there are "illustrative and outside this graph's evidence closure". R016 is partial.
- Verified by reading: both plans in `fixtures/linked-recovery.json` and the example plans in
  `openapi.draft.yaml` / `plan-frozen-native-erase.json` use the single placeholder `ref:synthetic-version`
  (version 1, digest `sha256-v1:aaaa…`) for input, snapshot and timeout refs, and
  `acceptance_profile_ref` is null in the linked-recovery plans. One placeholder key for every role cannot
  show which record a ref denotes, so those fixtures remain unclosed. They are **not** modified or
  re-labelled by this proposal.

W02-P104 adds one new standalone synthetic graph in which every referenced role has a distinct opaque ref
and a concrete core record. W02-F102 is therefore **limited partial progress, not full closure of all
fixtures**; it stays open.

## 2. Positive closure (W02-PC001) — exact extent

Core records used (all validated by the existing schemas, referenced not copied): `Plan` (operation
`os_deploy`, OP-08 in OPERATIONS-AND-STATES.md §3.2), `TimeoutProfile`, `AcceptanceProfile`,
`TemplateVersion` (kind `configdrive`; plus one newer draft decoy), `ImageVersion` (purpose `driver_ready`),
`InventorySnapshot`. `os_deploy` was chosen because it consumes an image, a ConfigDrive template and an
acceptance profile; the fixture evaluates **no** gate (`gates_passed` is `[]`, so nothing is claimed about
G-05/G-06/G-09).

Role selectors (plan pointer → expected registry index → expected descriptor), all relative to `/base`:

| Plan pointer | Registry idx | Expected kind / subkind | Concrete record pointer |
| --- | --- | --- | --- |
| /plan/timeout_profile_ref | 0 | timeout_profile / null | /records/timeout_profile |
| /plan/acceptance_profile_ref | 1 | acceptance_profile / null | /records/acceptance_profile |
| /plan/input_refs/0 | 2 | image_version / driver_ready | /records/image |
| /plan/input_refs/1 | 3 | template_version / configdrive | /records/template |
| /plan/snapshot_refs/0 | 4 | inventory_snapshot / null | /records/snapshot |
| (none — decoy) | 5 | template_version / configdrive | /records/template_next |

Nonnull in the positive case (rule PR012): `timeout_profile_ref`, `acceptance_profile_ref`,
`input_refs/0`, `input_refs/1`, `snapshot_refs/0`. Core allows `acceptance_profile_ref` to be null
(Plan schema); the positive graph simply fills it. Replacing the acceptance-profile object with null is
schema-valid, but outside the chosen existing-scalar-leaf mutation scope (the original is an object). Core
does not forbid null. PR012 therefore has **no** dedicated negative case (acknowledged gap).

Decoy (registry idx 5 / `template_next`): same ref name `ref:pi-opaque-0004`, version 2, different digest,
`TemplateVersion.status=draft`. It exists so that "newest version" or "digest only" resolvers visibly
select the wrong record. No rule treats it as an input of the plan.

## 3. Core fields actually used, and what core does not define

| Core schema | Fields compared | Notes |
| --- | --- | --- |
| Plan | scope, node_id, operation_id, status, input_refs, snapshot_refs, timeout_profile_ref, acceptance_profile_ref | `status` enum draft/frozen/expired/superseded; frozen is checked (PR009) |
| TemplateVersion | template_id, scope, kind, content_digest, version, status | `status` draft/published/retired; published is checked (PR009) |
| TimeoutProfile | profile_id, scope, version, content_digest, applicable_operation, runtime_ref | **no status field in core**; "published" is not asserted |
| AcceptanceProfile | profile_id, scope, version, content_digest | **no status field in core**; "published" is not asserted |
| ImageVersion | image_id, scope, version, content_hash, purpose | no status field; no publication claim |
| InventorySnapshot | snapshot_id, scope, node_id, digest, job_id, run_id, runtime_ref | **no version field in core**: registry `record_version` is null for it and the ref version is compared to the registry key only |

Consequently the fixture does not claim that any profile is "published" or "accepted". MVP-SPEC.md §7
(TimeoutProfile / AcceptanceProfile row) and RUNTIME-CONTRACTS.md §2.3/§3.1 speak of published profile
versions, but the core schema cannot express it; that is an unresolved schema gap (candidate for a future
proposal, not invented here). `expected_*` strings are never inputs to a rule.

## 4. Registry projection and its trust level

`/base/registry` is a **proposal test projection**: six entries, each `{key: ImmutableRef, kind, subkind,
scope, record_pointer, record_id, record_version, record_content_digest}`. The existing `ImmutableRef`
(`{ref, version, digest}`) does **not** encode kind, UUID or scope; the `ref` string is opaque and a
validator must never infer kind from its spelling. The registry is not an authoritative catalog, not a
service, not an app API and not evidence that a record is current, stored durably, or authorized for the
caller. It is only a bounded table that lets an offline checker confirm that the fixture's own records are
consistent. "Opacity" is enforced by a kind **validator** over this fixture, not by any application API.

Resolution algorithm: **no lookup is performed when evaluating cases.** Each plan ref is compared to the
registry entry at a fixed index (table in §2) on `ref`, `version` and `digest` separately, and the entry is
compared to the record at its fixed pointer. Nothing resolves by digest alone or by newest version. Rule
PR013 consists of 14 fixed ref-name inequalities plus the version inequality for entries 3/5 (the decoy
shares entry 3's ref name). These are sufficient to show distinct keys for this bounded six-entry graph
only; they are **not** a general `(ref, version)` uniqueness algorithm and may reject otherwise valid
graphs in which distinct versions share a ref name at other positions. No general missing/duplicate
resolution guarantee is made; resolution is fixed-target, with no lookup. There is no `eval`, URL follow, file include or traversal beyond the single
in-memory document; pointers are RFC 6901 over `/base`.

## 5. Rules (13; 105 clauses)

A rule is the conjunction of its clauses; any false clause yields the rule's single violation ID. All
rules run on every case; a missing/unresolvable operand fails its rule. Operators are only `equal` and
`not_equal` (recursive JSON structural equality / its negation; no coercion). IDs are local W-02
identifiers (`W02-PR`/`W02-PV`), **not shared reason codes**.

| Rule / violation | Clauses | Meaning |
| --- | --- | --- |
| PR001 / PV001 | 5 | plan ref **name** equals fixed registry key ref |
| PR002 / PV002 | 5 | plan ref **version** equals registry key version (exact) |
| PR003 / PV003 | 10 | plan ref digest equals registry key digest and the concrete record content digest |
| PR004 / PV004 | 14 | descriptor kind/subkind equal expected role and the record's kind/purpose |
| PR005 / PV005 | 13 | plan, six records, six registry entries, snapshot context share one scope |
| PR006 / PV006 | 2 | snapshot node and context node equal plan node |
| PR007 / PV007 | 6 | snapshot and TimeoutProfile runtime ref (ref, version, digest) equal context runtime ref |
| PR008 / PV008 | 3 | snapshot run, job and digest equal context run, job and digest |
| PR009 / PV009 | 2 | plan status frozen; template status published |
| PR010 / PV010 | 1 | TimeoutProfile applicable_operation equals plan operation_id |
| PR011 / PV011 | 24 | each registry entry maps to its fixed pointer, record id, version, content digest |
| PR012 / PV012 | 5 | the five plan refs are nonnull |
| PR013 / PV013 | 15 | 14 fixed ref-name inequalities + version inequality for entries 3/5; bounded-graph distinct keys, not a general (ref, version) uniqueness check |

Snapshot binding uses the local `/base/snapshot_context` projection (node, job, run, runtime, digest). It
does not use `collected_at`, `received_at` or `expires_at`; those are present only for schema shape.
Source clock time freshness remains **unverified** and no rule evaluates it.

## 6. Cases (exactly 12: 1 positive, 11 negative)

Every negative is one scalar `replace` on `/base` (pointer relative to `/base`; `target_locator` gives the
absolute pointer in `profile-input-cases.json`), schema-valid, `execution_status=not_executed`. Expected
violation sets are those produced by evaluating **all** 13 rules, not by a fact flag.

| Case | Mutation (pointer: from → value) | Rule highlighted | Expected |
| --- | --- | --- | --- |
| W02-PC001 | none | all | pass, [] |
| W02-PC002 | /plan/input_refs/1/version: 1 → 2 | PR002 | reject, [PV002] |
| W02-PC003 | /plan/input_refs/0/digest: 3…3 → e…e | PR003 | reject, [PV003] |
| W02-PC004 | /plan/acceptance_profile_ref/ref: ref:pi-opaque-0002 → ref:pi-opaque-0902 | PR001 | reject, [PV001] |
| W02-PC005 | /registry/3/kind: template_version → image_version | PR004 | reject, [PV004] |
| W02-PC006 | /records/template/scope: asset:syn-pi-asset → project:syn-pi-other | PR005 | reject, [PV005] |
| W02-PC007 | /records/snapshot/node_id: …0001 → …0099 | PR006 | reject, [PV006] |
| W02-PC008 | /records/snapshot/runtime_ref/ref: ref:pi-opaque-0101 → ref:pi-opaque-0199 | PR007 | reject, [PV007] |
| W02-PC009 | /records/snapshot/run_id: …0042 → …0098 | PR008 | reject, [PV008] |
| W02-PC010 | /records/template/status: published → draft | PR009 | reject, [PV009] |
| W02-PC011 | /records/timeout_profile/applicable_operation: os_deploy → power_on | PR010 | reject, [PV010] |
| W02-PC012 | /registry/3/record_id: …0024 → …0097 | PR011 | reject, [PV011] |

PR012 and PR013 are satisfied by every case and have **no dedicated negative** inside the 12-case cap;
that is a declared coverage gap. PC002 targets the decoy version on purpose; under the fixed-target oracle
it still yields PV002 only (a lookup-by-newest-version resolver would silently land on registry idx 5).
Each mutation was checked by reading to touch operands of exactly one rule; the parent's read-only
verifier is expected to confirm this mechanically.

## 7. Offline verification procedure (for the parent; not executed by the author)

1. Strict JSON parse (reject duplicate keys, non-finite numbers); read only the bundle and local YAML.
2. Validate `ProfileInputBundle` against the local OpenAPI components (Draft 2020-12 + formats, local
   resolution only, no network); 13 rules / 12 cases / unique IDs.
3. Pristine-base topology: exactly the six `/records` keys and six registry entries; `input_refs` length 2,
   `snapshot_refs` length 1; evaluate all rules on `/base` and require zero violations. Topology applies to
   the pristine base only; a topology error is `invalid_fixture`, not a violation.
4. Per negative: deep copy `/base`; require a nonempty pointer to an existing scalar leaf, old value equal
   to `from`, `value != from`; replace; diff shows exactly one changed path; validate the mutated graph
   against `ProfileInputBase` (must be valid); evaluate all rules; compare the violation set and the
   derived `pass`/`reject` to the case.
5. Report per-case schema result, computed IDs, match. Never mutate sources; never execute strings.

## 8. Explicit non-claims

- Not **all** refs are closed. Outside the closure (opaque, no record or registry entry behind them): the
  17 pointers in `/closure/outside_closure` — notably TimeoutProfile `hardware_ref`/`runtime_ref`,
  AcceptanceProfile `layout_ref` and the twelve AX `expected_ref`, ImageVersion `boot_capability_ref`/
  `qualification_refs`, template `input_refs`/`secret_refs`, snapshot `nic_refs`/`gpu_refs`/`runtime_ref`,
  plan `node_id`/`impact_domain_ids`, and the context `job_id`/`run_id` (no Job record). The runtime ref is
  only compared by equality between records. No claim of "all refs fully closed" is made.
- Digest placeholders (`sha256-v1:` plus a repeated character) match by shape and string equality only.
  Equality is not the actual content bytes hash, not JCS, not artifact authenticity, not durability, not a
  runtime or hardware qualification.
- Matching `scope` strings does not prove authorization or a re-authorized lookup; matching profile ids is
  not an approved or qualified profile (no Q-14 values are set; the single timeout policy is a labelled
  synthetic seed).
- No global artifact-uniqueness rule is introduced (the earlier R016 topology issue is not repeated), and
  nothing here asserts that no deployed consumer depends on these shapes.
- Job states, ordered-clean approval scope (RUNTIME-CONTRACTS.md §3.4), "sending ⇒ no retry" and fence
  release criteria are untouched and not broadened. No Q is accepted or redefined.
- No runtime, DB uniqueness/foreign-key/CAS, simulator, upstream or hardware behaviour is tested;
  T-04/T-14/T-37/T-41 are related design links only, not passed tests.

## 9. Traceability (design links, not test results)

D-05; MVP-SPEC §5.2 item 5, §6.4, §7; OPERATIONS-AND-STATES §3.1 G-05/G-06/G-09, §3.2 OP-08, §4 (Plan
draft/frozen/expired/superseded); RUNTIME-CONTRACTS §2.3, §3.1; TRACEABILITY §1 G-05/G-06/G-09 rows, AC-03/
06/18/20; COWORK-HANDOFF T-04, T-14, T-37, T-41; Q-02/03/05/11/14/15 (Owner TBD, status open).
