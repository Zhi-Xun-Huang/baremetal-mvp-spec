# W-02 round 4 delivery — bounded profile/input/snapshot linkage (W02-P104)

Author: Claude (delegated worker, edit mode). Baseline: baremetal-mvp-spec v0.2.0-draft. Proposal W02-P104 is
**proposed**; W-02 stays **changes_required**. This record is not acceptance, M0 sign-off or qualification.
Task contract freeze is not M0 sign-off.

## 1. Inputs actually read

Full reads: `work-packages/W-02-CONTRACT-TASK.md` (§1–10); `MVP-SPEC.md` (§1–10, esp. §3 FR-04/05/06,
§5.2, §6.4, §7, §8); `OPERATIONS-AND-STATES.md` (§1–8, esp. §3.1 G-01..G-11, §3.2 OP-01..19, §4);
`RUNTIME-CONTRACTS.md` (§1–5, esp. §2.3 AX-01..12, §3.1, §3.4); `ARCHITECTURE.md` (§1–5);
`GLOSSARY.md`; `TRACEABILITY.md` (§1–4); `COWORK-HANDOFF.md` (D-01..12, T-01..44, Q-01..15);
`M0-DECISION-REGISTER.md` (§1–6, Q-01..15 rows); `work-packages/W-01-REVIEW-TASK.md`;
W-02 working files `DATA-MODEL.md`, `PROPOSALS.md`, `RELATIONSHIP-CONTRACT.md`, `fixtures/README.md`,
`openapi.draft.yaml` (all 138 lines incl. every component schema), `fixtures/records.json`.

Partial reads (stated honestly): `fixtures/relationship-cases.json` — lines 1–30, 485–545, 769–790, 980–1010
(rule/case format only, not the whole file); `fixtures/linked-recovery.json` and
`fixtures/plan-frozen-native-erase.json` — grep for `ref:` / `timeout_profile_ref` / `acceptance_profile_ref`
only. Not read this round: W-01 outputs, `IDEMPOTENCY-CONTRACT.md`, `API-CONTRACT.md`, `ERROR-CONTRACT.md`,
`manifest.json`, `VALIDATION-REPORT.md`, `ROUND3-*`. No traceability was inherited without checking the
cited file/section; cited IDs are in PROFILE-INPUT-CONTRACT.md §9.

## 2. Edits (7 files; maximum 7)

| File | Action |
| --- | --- |
| `PROFILE-INPUT-CONTRACT.md` | ADDED: extent of closure, nonnull fields, core mapping, registry trust, 13 rules, 12 cases, offline procedure, non-claims |
| `ROUND4-DELIVERY.md` | ADDED: this record |
| `fixtures/profile-input-cases.json` | ADDED: synthetic graph (plan, 6 records, snapshot context, 6-entry registry), 13 rules (105 clauses), 12 cases |
| `openapi.draft.yaml` | MODIFIED by appending three schemas after the last schema: `ProfileInputBundle` (nested `$defs`), `ProfileInputBase`, `ProfileInputCase`. The existing 88 schemas (by line count, lines 50–137) and all paths/responses are unchanged; expected total 91 |
| `DATA-MODEL.md` | MODIFIED: appended §6 only |
| `PROPOSALS.md` | MODIFIED: added W02-P104 row and a W02-F102 round-4 bullet |
| `fixtures/README.md` | MODIFIED: added one dataset row |

Not touched: every existing JSON fixture, `manifest.json`, W-01, shared baseline, formal Job/Plan fields.
The new fixture is **not** in `manifest.json`; the parent indexes and hashes it. Every `additionalProperties`
in the new schemas is false (sidecars/metadata included); `evaluation` and `closure.outside_closure` are
`const`.

## 3. Declared counts

Cases: 12 (W02-PC001 positive + PC002..PC012 negative, each a single scalar replace, all
`expected_schema_valid=true`, `execution_status=not_executed`). Rules: 13 (W02-PR001..013 ↔ W02-PV001..013),
105 clauses (PR001 5, PR002 5, PR003 10, PR004 14, PR005 13, PR006 2, PR007 6, PR008 3, PR009 2, PR010 1,
PR011 24, PR012 5, PR013 15). Operators: `equal`, `not_equal` only; **no lookup operator** was needed
(fixed-target equality). PR012 and PR013 have no dedicated negative within the 12-case cap.
Expected violation per negative is exactly one: PC002→PV002, PC003→PV003, PC004→PV001, PC005→PV004,
PC006→PV005, PC007→PV006, PC008→PV007, PC009→PV008, PC010→PV009, PC011→PV010, PC012→PV011 (table in
PROFILE-INPUT-CONTRACT.md §6). PV012 and PV013 are never expected.

> 歷史段落（§4–§5、§7）如實保留「作者於dispatch時」的狀態；現行證據見 §8 修復紀錄與 ROUND4-*.json。

## 4. Checks actually performed (author at dispatch: no shell; no validator ran by the author)

- Reading-based review of schemas vs fixture shapes (required fields, enums, patterns, Plan `asset_register`
  if/else, AcceptanceProfile 12-check `contains` rules, CheckPolicy mandatory-required rules).
- Ripgrep-based text checks of the new JSON: all 44 `sha256-v1:` values are exactly 64 hex characters (44/44,
  no shorter/longer); 105 `equal`/`not_equal` clause lines, matching the declared count.
- Manual per-case isolation analysis: each mutated pointer is read by operands of exactly one rule.

## 5. Not executed / limitations (author-at-dispatch history; superseded for tooling by §8)

At dispatch the author had no shell, so the following were not executed by the author (later executed by the
primary agent, see §8): JSON parse, YAML parse, JSON-Schema/metaschema
validation of the new schemas or fixture, graph reconstruction, rule evaluation, one-path diff, the 12
expectations, the manifest/hash update, OpenAPI tooling, full JCS. At dispatch, OpenAPI and full-JCS
tools were not available to the author and installation had not been authorized. (Historical only: the user
authorized isolated tool install and WSL venv support after dispatch; the primary agent installed and ran
them, §8. This worker installed nothing.) File SHA-256 is
the parent's to compute. The author's own isolation analysis is not a substitute for the parent's read-only
Python verification, which may find errors (typos, YAML flow-syntax slips in the long appended lines);
precise repairs are expected to be reissued if so.

Substantive limits: registry is a test projection, not authority; digests are shape-valid placeholders;
equality ≠ durability, authenticity, authorization or runtime/hardware qualification; source-clock freshness
is unverified; opaque subrefs (17 pointers in `/closure/outside_closure`) are outside the closure, so no
"all refs closed" claim is made; Timeout/AcceptanceProfile/ImageVersion have no core status so no publication
is asserted; InventorySnapshot has no version field; historical Round 2/3 limitations (shared
`ref:synthetic-version` placeholders, 217/219 shared-example ContractCases, R016 partial) are left as
recorded, not closed. W02-F102: limited partial progress, still open. Q-02/03/05/11/14/15 remain open with
Owner TBD. No new global artifact-uniqueness rule; no claim about absence of deployed consumers; job states,
ordered-clean approval, sending-no-retry and fence-release semantics unchanged.

## 6. Version proposal and compatibility impact

New bundle version `W02-P104-profile-input-v1` (proposal id W02-P104, state proposed). Purely additive: new
schemas, one new fixture file, appended doc sections. RelationshipBundle (`W02-P103-relationship-v2`, 20 cases,
16 rules/170 clauses) and every earlier fixture, schema line, route and example are byte-unchanged by this
edit (parent to confirm by hash). No change to formal Plan/Job fields, shared enums, gates, reason codes or
the manifest; no runtime or public-API compatibility claim. If the parent rejects W02-P104, removing the
three appended schema lines, the new files and the appended doc text reverts it.

## 7. Summary

Done (author at dispatch): bounded standalone synthetic graph with registry projection, role selectors, 13
rules, 12 cases, contract and delivery docs, three fixture-only schemas. Not done by the author: execution
(later done by primary, §8), broader fixture closure, opaque subref closure, Owner decisions. External
mutation: none (no network, services, hardware, credentials or shell used by the author).

## 8. Round 4 author repair action log (findings status: addressed candidate, pending primary verification)

This repair worker used file read/edit tools only: no shell, delegation, install, network, infrastructure or
credentials; nothing was executed.

Current evidence (primary agent, from reports read): ROUND4-TOOLS-VALIDATION.json — OAS 3.1 validator, 91
schemas, 0 errors; rfc8785 real library: 24 RFC 8785 B numeric vectors, 4 ASCII-subset digests, 3 semantic
probes, 6 invalid-input rejections; venv: openapi-spec-validator 0.9.0, rfc8785 0.1.4, jsonschema 4.26.0,
PyYAML 6.0.3; WSL support packages (3 apt: python3.14-venv, pip/setuptools wheels) added, 0 upgrades, 0
removals, global Python jsonschema 4.19 untouched. ROUND4-REGRESSION.json — 680 manifest entries (657
valid/23 invalid), hash/schema mismatches 0, 32 relationship + profile-input cases all match, source hashes
recorded there. Codex independently reran the 12 cases, OAS and 680 hashes but **not** the JCS vectors.
Library tests are not application digest/authz/runtime/DB/certification evidence. Library rejection of
Python-unsafe ints vs RFC float bounds must not become an accepted input policy (P008/Q-14 open).

Files read: ROUND4-PEER-REVIEW.md, ROUND4-TOOLS-VALIDATION.json, ROUND4-REGRESSION.json, PROFILE-INPUT-CONTRACT.md,
PROPOSALS.md, DATA-MODEL.md (from line 70), fixtures/README.md, ROUND4-DELIVERY.md, profile-input-cases.json
(lines 390–420), W-01 OWNER-DECISION-PACKET.md (grep only). ROUND4-PROFILE-VALIDATION.json was not opened.

Edits (7 files incl. new): PROPOSALS.md (F101 reworded, F102 round-4 bullet), ROUND4-DELIVERY.md (this),
DATA-MODEL.md §6 tail, fixtures/README.md (toolchain sentence), PROFILE-INPUT-CONTRACT.md (§2 R4-F003, §4 and
§5 R4-F002), fixtures/profile-input-cases.json (PR013 `description` string only; no clause/case/rule change),
CONTRACT-CLOSEOUT.md (new).

Findings: R4-F001 addressed candidate; R4-F002 addressed candidate; R4-F003 addressed candidate — all
pending primary verification. The 680-entry manifest/hash was valid before the PR013 description edit; the
JSON edit changes that file's sha256, so the parent must mechanically refresh the 14 new file indexes/hashes
and rerun; any hash recorded in ROUND4-*.json for profile-input-cases.json is the pre-edit value. W-02 stays
changes_required.

## 9. Closeout correction action log (R4-C001/C002/C003; bounded clarification, no new fixtures/rules/fields)

Edited only `CONTRACT-CLOSEOUT.md` (§3, §4) and appended this section. Read-only tools only (Read/Grep/Glob/Edit):
no shell, delegation, install, network, infrastructure or credentials; nothing was executed and no validator,
hash or test was run. Metrics and timing in earlier sections remain historical parent-report values, unchanged.

Files read: CONTRACT-CLOSEOUT.md, ROUND4-DELIVERY.md, PROPOSALS.md (rows P001/P005/P101/P102, grep), W-01
FINDINGS.md (F005/F006/F007/F008/F010 index rows lines 17–22 and section headings, grep only; bodies not read),
W-01 OWNER-DECISION-PACKET.md (Q05/Q04 rows and sections, grep with context), MVP-SPEC.md (M1 row, line 258, grep).

Changes:
- R4-C001: §4 now cites FINDINGS.md for the full F005/006/007/008/010 list; the Owner packet is cited only for
  F005/F006/F007 (Q05-CX, Q05-PW, Q04-ENUM). F008 traceability and F010 logical-submission claim are stated as
  not covered by the packet; both remain open.
- R4-C002: §4 split: only W02-P001 is a reason-code registry proposal; P005 (admission/step model), P101
  (asset target) and P102 (workflow-state API/model) are separate non-reason-code proposals. All need Owner review
  or capability disable; no accepted common-registry change.
- R4-C003: §3 states M1 has no mutable job execution, dispatcher or native erase; Q-05 "parent disabled /
  cancel undefined" is not sufficient to enable mutable jobs; Q-05 operation/job semantics moved to M2/M3 gates
  and actual human approval; M1 mock proposal needs human stack/scope decision, no framework chosen, no jobs
  mutation until M2 tests/authorizations.

Preserved: all Q open, actual Owners TBD, W-02 changes_required, no M0 acceptance claimed. Not verified: the
FINDINGS.md section bodies and the full Owner packet were not read beyond grep context; line references for
FINDINGS.md index (17–22) come from that grep and are unconfirmed against later edits. Remaining gates: parent
audit/adoption/hash/report, Owner decisions, primary verification of R4-F001..F003.
