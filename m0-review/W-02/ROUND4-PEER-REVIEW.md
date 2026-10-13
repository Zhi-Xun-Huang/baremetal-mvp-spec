# Round4 independent Codex review — 原始快照回傳

Job `de1cd515c32c`，review模式，改檔0。以下保留原始結論，後續作者修正由主agent另核對；不冒稱peer重審新版、Q接受或M0 sign-off。

I’ll review the W-02 contract, fixtures, and actual validation reports, then assess the bounded P104 closeout and separate it from the requirements for later backend work. I’ll make no file changes.


The reports show all 12 bounded cases matching their expected violations, plus successful OpenAPI and JCS library checks. I found two wording issues to verify: several documents still describe validation as unexecuted, and PR013 may overstate its fixed pair comparisons as general tuple uniqueness.


**Bounded W02-P104 conclusion: changes_required for documentation corrections.** The 12-case technical extension is adequate for the next design stage; no further fixture growth is necessary before Q Owner decisions. W-02 overall remains **changes_required**, with no M0 sign-off or Owner acceptance.

| Finding | Severity / exact location | Required worker correction, within `m0-review/W-02/` |
|---|---|---|
| **R4-F001** | **medium** — `PROPOSALS.md:32–34`, “未關閉事項” (W02-F101/F102); `ROUND4-DELIVERY.md:37`, §5 lines 63–68, §7 lines 92–93; `DATA-MODEL.md:85`, §6; `fixtures/README.md:11`, manifest/toolchain description | Preserve author-at-dispatch history, but add current parent evidence from both ROUND4 reports. OpenAPI validation and RFC8785 library checks have executed; the manifest now contains **680 entries**, including **14 new P104 entries**, with computed hashes. Replace current “tools not installed/install unauthorized/no validator executed” implications. Keep application digest, auth, DB, runtime and qualification validation explicitly unexecuted. W02-F101’s tool-execution gap is addressed; this does not close application acceptance or F102. |
| **R4-F002** | **medium** — `fixtures/profile-input-cases.json:401`, PR013 description; `PROFILE-INPUT-CONTRACT.md:92–94`, §4, and line 118, §5 (W02-PR013/PV013) | Describe **14 fixed ref-name inequalities plus the version inequality for entries 3/5**. These establish distinct keys for this bounded graph but are not a general tuple-uniqueness algorithm: distinct versions sharing a ref at other positions can be rejected. Remove general missing/duplicate resolution implications. Preserve IDs, clauses, 12-case cap and no-lookup scope. |
| **R4-F003** | **low** — `PROFILE-INPUT-CONTRACT.md:56–57`, §2 (W02-PR012/PV012) | State: “Replacing the acceptance-profile object with null is schema-valid, but outside the chosen existing-scalar-leaf mutation scope.” Core does not forbid null. Keep the acknowledged absence of a dedicated PR012 negative. |

The stale delivery statements are historical dispatch statements, not evidence of unauthorized installation by this worker. The required update belongs in the worker documentation.

Completed review and actual checks:

- Read the assigned task, relevant baseline identity/input/frozen-plan/approval/fence clauses, current contract/model/proposal/delivery documents, new YAML schemas, complete P104 fixture and both primary reports.
- Independently parsed YAML/JSON and validated the bundle and all reconstructed cases using the supplied isolated environment.
- Evaluated **all 13 rules / 105 clauses on every case**: PC001 passes; PC002–012 each produces exactly its declared single violation. All 12 reconstructed graphs are schema-valid.
- Checked source/target pointers, existing scalar leaves, old/replacement values and direct operand targeting. PR012 also reads enclosing ref objects; those remain nonnull, so outcome isolation holds. A preliminary broader ancestor-overlap assertion failed because of those PR012 reads; the corrected direct-target check passed.
- Independently reran OpenAPI 3.1 validation: **0 errors, 91 schemas**. Confirmed the current OpenAPI hash matches the tools report.
- Verified **all 680 manifest entry hashes**, with zero mismatches; confirmed 14 P104 entries.
- Independently confirmed acceptance-profile object→null produces zero schema errors.

The primary tools report additionally records 24 numeric vectors, four subset digest matches, three semantic probes and six rejected invalid inputs. I reviewed those results; I did not rerun the JCS vectors. They demonstrate tool/library execution, not application digest or trust-chain implementation.

The primary profile report records preservation of 25 old JSON payload files and additive-only schemas. Without a separate pre-round snapshot here, I cannot independently prove historical byte preservation of the old 88 schemas/routes/payloads.

PC004 represents an absent registry **record reference name**, while its JSON pointer exists. Missing JSON-pointer operands are a separate evaluator failure condition, without a dedicated case here. PR012/PR013 lack dedicated negatives; PC010 covers unpublished template status, while frozen-plan status lacks its own negative. These are bounded coverage limits, not reasons to expand beyond 12 cases.

| Finite closeout stage | Addressed / required / disabled |
|---|---|
| **This round — P104** | Distinct role refs; fixed registry-to-record mapping; version/digest/kind/scope/node/job/run/runtime consistency; frozen Plan and published Template checks; 12 exact outcomes; OAS/library evidence and manifest hashes. Correct the three findings, then stop fixture growth. |
| **Before M1 real read-only backend/DB** | Owner-reviewed **Q-01** stack/DB/deployment decision before implementation/migration; **Q-02** identity/scope before real data; **Q-03** asset authority/binding; **Q-11** basic retention/access policy before real artifacts; **Q-12** relevant management flows/boundaries. Obtain actual responsible Owners and review acceptance for the enabled scope. Do not invent a stack or mark Qs accepted. |
| **M1 mock/UI** | Explicitly disable parent workflow, native erase, generic remote execution and real collector execution. Use synthetic data and labelled mock outcomes. All 15 Q decisions need not precede UI design. |
| **M2/M3** | Resolve applicable mutation/approval/fence, lab policy, agent/host trust, BMC capability, workload drain, durable evidence, alerting, qualified timer/profile and adapter/runtime requirements; run implementation fault/integration tests and separately authorized lab qualification. |
| **M4 / production** | Separate shared-domain/GB300, scale/network capacity, batch/NetBox/diagnostic and production qualification evidence. Finite fixture consistency proves neither readiness nor qualification. |

Core publication status, InventorySnapshot version, formal generation/system metadata, authoritative registry readers and trusted content resolution remain design gaps/proposals. W02-F102 stays partial and open; all Qs remain open.

**Changed files: none.** No installations, persistent code, delegation, network access, infrastructure commands or hardware actions. Reissue only the precise documentation corrections above; additional fixtures should follow concrete Owner decisions or implementation behavior, avoiding another open-ended testing round.
