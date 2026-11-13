# W-09 Single-node demo UI (synthetic-only worker package)

## Current follow-up UI batch, 2026-10-19

Parent coordinates all real integration, stored hardware data, BMC research and
tests. No worker may access server/private/state/dist or real records/settings.
Use SYN-NODE-A/B and reserved example addresses in any new examples. Snapshot
is only these pure presentation contracts/UI and frontend config, as before.
Do not use shell, network, real APIs, credentials or redelegation.

Disjoint edit ownership for this follow-up (overrides older ownership below):

- APP: ONLY `node-demo/ui/App.vue`. Make selected asset drive the top preview
  (all identity/spec/IP/state fields), badges, source details and KVM URL. The
  API's `state.machine` remains the backend operational target; do not silently
  submit another target when a different asset is selected. Disable operations
  for a non-operational selected asset with one neutral reason, not repeated
  banners. No server/contract edits. Use machine.raidSummary if provided.
  Remove the standalone flow-page OS picker. Clicking deployment opens the
  same confirmation modal with an OS selector inside; explicit image choice,
  then prepare a frozen plan in that modal, then the existing typed confirmation,
  maintenance window and destructive consent. Never auto-select/execute. Changes
  to image selection invalidate the prepared plan. Retain single submit,
  idempotency, frozen target/image and unknown quarantine. Bind displayed/confirmed
  target consistently. No broad removal of critical execution gates.
  Remove the fixed-target tag and per-asset informational/warning banners.
  User-facing wording should be clean, no demo/mock/fake labels. The child KVM
  contract stays `{bmcUrl,busy,active}`. Import AssetPanel unchanged props.
- ASSET: ONLY `node-demo/ui/components/AssetPanel.vue`. Improve concrete specs
  rendering, handle numeric/null fields and full disk WWNs/model/capacity/roles,
  show machine.raidSummary if available. Do not repeat source/verification
  warnings inline. Specifically remove inline machine.record.source text; retain
  provenance only in the existing collapsed source details. Keep metadata form
  behavior and child `readOnly` gate (no hardware authority). No API calls.
- KVM: ONLY `node-demo/ui/components/KvmPanel.vue`. Improve failed embedding
  experience while preserving auto-load on activation and no iframe recreation
  on ordinary tab switching. Add prominent independent-window and new-tab
  options, manual retry and minimal meaningful help. A popup must originate from
  a user gesture, not automatic window spam; blocked popups have actionable
  fallback. Never claim connected based on iframe load, never strip security
  headers or proxy credentials, never invent a fake video. No endpoint guesses.
  Do not change `{bmcUrl,busy,active}` props or require parent changes.
- UI review: READ ONLY. Assess frozen target vs selected preview, OS modal state
  transitions, stale request races and KVM fallback constraints. Synthetic-only
  recommendations, no actual backend or BMC access. No file changes.

Stable existing testids remain unless obsolete flow-page picker/load button;
keep `os-image-select` inside the modal, `confirm-dialog`, `confirm-text`,
`confirm-window`, `confirm-overwrite`, `confirm-submit`, `asset-save`,
`kvm-open`, `kvm-reload`, `asset-pick-<name>` and three tab testids. Add
`prepare-deployment` for the modal's prepare-plan button. Parent owns tests.

Build one polished Traditional Chinese Vue/TypeScript/Element Plus screen with
exactly three main tabs: lifecycle flow, KVM, and asset enrollment/details.
The real machine data and execution adapter are integrated locally by the parent.
This package contains no real hardware records, addresses, credentials, reports,
SSH configuration, adapters or hardware-operation authority.

## Inputs / boundaries

- Read `node-demo/contracts/demo-api.ts`, `node-demo/ui/client.ts` and the small
  frontend/package scaffolding. Only synthetic fixture data is permitted.
- Edit ONLY `node-demo/ui/App.vue` and `node-demo/ui/styles.css` (additional
  presentational Vue components under `node-demo/ui/components/` are allowed).
- Do not modify API contract/client, package versions, backend, private data,
  existing m1-app, coordinator, or AGENTS. No shell, no network/API calls, no
  redelegation. Do not assume a worker exit means parent acceptance.

## Experience

- Executive-friendly, professional light navy/teal interface, generous spacing,
  clear typography, compact machine header and live/historical/read-only badges.
- Flow tab: ordered lifecycle cards, active job progress/logs, evidence timeline;
  big clear next action. Show pending/blocked/failed/unknown honestly. RAID is a
  future branch, not a selectable fake success. Do not add large app navigation.
- Mutating flow buttons call prepare, then show a dialog with affected disks,
  effects, exact typed confirmation, exclusive-window checkbox and (if destructive)
  overwrite checkbox before execute. No auto submit/retry. Disable while pending.
- Boot acceptance is a clearly labeled HUMAN attestation with five explicit
  checks (boot/network/root disk/GPU/excluded disk) and notes, not automated proof.
- Asset tab: CPU/memory/GPU/NIC/disks, node identifiers, recorded evidence dates,
  editable customer/site/rack/owner/notes ONLY (not credentials or BMC settings).
- KVM: lazy-load real URL from API only when user clicks. Always offer separate
  tab with noopener/noreferrer for BMC iframe restrictions. Do not claim iframe
  load implies login/connection success. No password form or proxy/bypass.
- Poll state while a job is running, never replay actions on refresh/reopen.
  API failure is visible; no fallback fake completion.
- Responsive at 1280px and usable at 390px. All displayed content is escaped;
  never use v-html for logs or notes.

Acceptance: parent runs typecheck/build and synthetic browser flows. Worker may
not connect to real nodes or declare hardware/general/production qualification.

## Two disjoint UI slices

- UBI-A: App.vue, styles.css and optional components/FlowPanel.vue or KvmPanel.vue.
  App owns API bootstrap/poll/refresh/plans/dialog/acceptance/save behavior. Import
  `AssetPanel` from `./components/AssetPanel.vue`, pass `machine=state.machine`
  and `busy` boolean, handle its `save` event with `demoApi.saveAsset(metadata)`.
  Do NOT create or edit AssetPanel; another worker owns that file.
- CLAUDE-B: only components/AssetPanel.vue. Props `{machine: DemoState['machine'];
  busy?: boolean}`; emit `save` with AssetMetadata. Show system/read-only identity,
  CPU/memory/GPU/NIC/disks and form for five editable metadata fields. No API
  calls in this component. Own scoped CSS only; do not edit App/shared styles.
- Stable UI testids: `demo-tabs`, `tab-flow`, `tab-kvm`, `tab-asset`, `refresh`,
  `phase-<action id>`, `confirm-dialog`, `confirm-text`, `confirm-window`,
  `confirm-overwrite`, `confirm-submit`, `asset-save`, `kvm-load`, `kvm-open`.
