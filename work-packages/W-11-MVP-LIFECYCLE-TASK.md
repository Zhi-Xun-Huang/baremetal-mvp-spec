# W-11 — MVP guided lifecycle

User authorized this batch's synthetic MVP code, contracts and tests for Claude and UbiLink review on 2026-10-22. No Demo source, real host data, logs, credentials, hardware adapters or service operations are included.

## Deliverable

Add a lifecycle entry in the existing MVP. Eight readable groups: enrollment, prepare manageable, inventory, erase/OS storage preparation, network, OS deployment, acceptance, recycle. Preserve the legacy deployment center, batches, recipes, audit, independent approvals and engine fences. Recycle returns to a clean manageable pool, without inventing a RAID required by provide. A new cycle archives previous jobs and requires fresh progress.

## Scope and checks

- Local simulator only; no import of the Demo's real control bridge, state or credentials.
- Reuse approved recipe versions, image/template/profile refs and existing Engine operations. No new physical disk support or arbitrary ConfigDrive is implied by this UI migration.
- GET, reload, selection, login and cycle creation never execute jobs. Explicit prepare, approver approval, operator execution; no automatic next-operation dispatch or unknown-result retry.
- New cycles retain prior records; expected-cycle check rejects duplicate reset.
- Synthetic backend, HTTP and browser tests cover full lifecycle, second cycle, roles, cross-entry isolation, unknown outcomes and read-only reload.
- Primary agent integrates and runs validators. External review has no write permission and may not delegate.

## Work allocation

- Backend worker: isolated lifecycle service and synthetic unit tests.
- UI worker: isolated LifecycleCenter Vue page.
- claude-ubi: readonly review of the already allowlisted synthetic Engine/recipe/deployment contracts. No allowlist expansion was necessary for that review; new lifecycle files remain local this batch.
- Primary: routes/navigation, legacy-entry isolation, integration tests and review.
