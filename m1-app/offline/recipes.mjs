// Recipe centre service: operator drafts → approver publishes immutable versions → work orders pin one version.
// Local simulator records only (recipe_draft / recipe_version / recipe_admission); never a real image/template
// registry, hardware recipe, deployment trigger or publishing API. Reuses the existing Engine records/tx/audit.
import { randomUUID } from 'node:crypto'
import { digest } from './engine.mjs'
import { requireRole, shape, DomainError } from './policy.mjs'

// Only sim-* string IDs (alphanumeric + hyphen, <= 120) are accepted anywhere in a recipe.
const simId = value => typeof value === 'string' && /^sim-[a-zA-Z0-9-]+$/.test(value) && value.length <= 120
const positiveInteger = value => Number.isSafeInteger(value) && value >= 1
// Plain text only: no <> and no control characters; description may contain LF. No URL/command/secret fields exist.
function validateTexts(input) {
  if (typeof input.name !== 'string' || !input.name.trim() || input.name.length > 80 || /[<>\x00-\x1f]/.test(input.name)) throw new DomainError('SCHEMA_INVALID')
  if (typeof input.description !== 'string' || input.description.length > 500 || /[<>\x00-\x09\x0b-\x1f]/.test(input.description)) throw new DomainError('SCHEMA_INVALID')
}
// All five slots required (image + four templates + both built-in immutable profiles); no custom low standards.
function validateChoice(choice) {
  shape(choice, ['image_id', 'template_ids', 'timeout_profile_id', 'acceptance_profile_id'], ['image_id', 'template_ids', 'timeout_profile_id', 'acceptance_profile_id'])
  if (!simId(choice.image_id) || !simId(choice.timeout_profile_id) || !simId(choice.acceptance_profile_id)) throw new DomainError('SCHEMA_INVALID')
  if (!['sim-timeout-default-v1', 'sim-timeout-short-v1'].includes(choice.timeout_profile_id) || choice.acceptance_profile_id !== 'sim-acceptance-basic-v1') throw new DomainError('SCHEMA_INVALID')
  if (!Array.isArray(choice.template_ids) || choice.template_ids.length !== 4 || new Set(choice.template_ids).size !== 4 || choice.template_ids.some(id => !simId(id))) throw new DomainError('SCHEMA_INVALID')
  return choice
}
const draftKeys = ['id', 'family_id', 'name', 'description', 'choice', 'refs', 'state', 'revision', 'digest', 'base_id', 'created_by', 'created_at']
const versionKeys = ['id', 'family_id', 'name', 'description', 'choice', 'refs', 'state', 'version', 'digest', 'created_by', 'published_by', 'published_at']
// Semantic = exactly the digest input. Draft and version digests intentionally differ: the version digest adds
// the family version number, so a published version can never be confused with its source draft.
const draftSemantic = record => ({ family_id: record.family_id, name: record.name, description: record.description, choice: record.choice, refs: record.refs })
const versionSemantic = record => ({ ...draftSemantic(record), version: record.version })
const changed = () => new DomainError('RECIPE_CHANGED', 409)

export class RecipeService {
  constructor(engine) { this.e = engine }
  // Resolve the choice against the current store via Engine.refs (kinds, uniqueness, published state, image
  // purpose, built-in profiles). Any resolution failure means a referenced input is not in a publishable state.
  resolveRefs(choice) {
    const refs = this.e.refs(choice) // Keep NOT_FOUND/profile/schema classifications; do not mask all failures.
    for (const ref of refs.templates) {
      const t = this.e.must('template', ref.id)
      if (digest(t.content) !== ref.digest) throw new DomainError('RECIPE_INPUT_CHANGED', 409)
    }
    return refs
  }
  // Re-resolve refs and verify they still match the pinned ones, that each template's digest field AND current
  // content hash match the pin, and that image/ipa/profile digests are unchanged. Engine.refs alone does not
  // compare template content against its digest field, so that check is explicit here.
  checkRefs(record) {
    let refs
    try { refs = this.e.refs(record.choice) }
    catch (error) { if (!(error instanceof DomainError)) throw error; throw new DomainError('RECIPE_INPUT_CHANGED', 409) }
    if (digest(refs) !== digest(record.refs)) throw new DomainError('RECIPE_INPUT_CHANGED', 409)
    for (const ref of refs.templates) {
      const template = this.e.must('template', ref.id)
      if (template.state !== 'published' || template.digest !== ref.digest || digest(template.content) !== ref.digest) throw new DomainError('RECIPE_INPUT_CHANGED', 409)
    }
    if (this.e.must('image', refs.image.id).digest !== refs.image.digest) throw new DomainError('RECIPE_INPUT_CHANGED', 409)
    for (const ref of refs.ipa) if (this.e.must('image', ref.id).digest !== ref.digest) throw new DomainError('RECIPE_INPUT_CHANGED', 409)
    this.e.profileContent(refs.profiles.timeout, 'timeout')
    this.e.profileContent(refs.profiles.acceptance, 'acceptance')
    return refs
  }
  // Stored-record integrity: exact key set, enum states, revision/version format, and semantic digest recompute.
  // Tampered or reshaped records surface as RECIPE_CHANGED instead of silently disappearing from views.
  validatedDraft(record) {
    const allowed = [...draftKeys, 'published_id']
    if (!record || typeof record !== 'object' || Array.isArray(record)) throw changed()
    const keys = Object.keys(record)
    if (keys.length > allowed.length || keys.some(key => !allowed.includes(key)) || draftKeys.some(key => !Object.hasOwn(record, key))) throw changed()
    if (!simId(record.id) || !simId(record.family_id)) throw changed()
    if (!['draft', 'published'].includes(record.state)) throw changed()
    if (record.state === 'published' ? !simId(record.published_id) : Object.hasOwn(record, 'published_id')) throw changed()
    if (!positiveInteger(record.revision) || typeof record.digest !== 'string' || !(record.base_id === null || simId(record.base_id))) throw changed()
    if (typeof record.created_by !== 'string' || typeof record.created_at !== 'string') throw changed()
    if (digest(draftSemantic(record)) !== record.digest) throw changed()
    return record
  }
  validatedVersion(record) {
    if (!record || typeof record !== 'object' || Array.isArray(record)) throw changed()
    const keys = Object.keys(record)
    if (keys.length !== versionKeys.length || keys.some(key => !versionKeys.includes(key))) throw changed()
    if (!simId(record.id) || !simId(record.family_id)) throw changed()
    if (!['published', 'retired'].includes(record.state)) throw changed()
    if (!positiveInteger(record.version) || typeof record.digest !== 'string') throw changed()
    if (typeof record.created_by !== 'string' || typeof record.published_by !== 'string' || typeof record.published_at !== 'string') throw changed()
    if (digest(versionSemantic(record)) !== record.digest) throw changed()
    return record
  }
  // Operator creates a draft. Idempotent per actor+key in the independent recipe_admission namespace: the same
  // key with the same payload returns the original draft view (even if since published); a different payload
  // conflicts. base_id may reference a retired version and continues its family; refs are fixed at create and
  // never auto-follow later publishes.
  draft(actorName, input, key) {
    const actor = requireRole(actorName, 'operator')
    shape(input, ['name', 'description', 'choice', 'base_id'], ['name', 'description', 'choice'])
    validateTexts(input)
    validateChoice(input.choice)
    if (Object.hasOwn(input, 'base_id') && !simId(input.base_id)) throw new DomainError('SCHEMA_INVALID')
    if (typeof key !== 'string' || !/^[a-zA-Z0-9-]{8,100}$/.test(key)) throw new DomainError('IDEMPOTENCY_KEY_REQUIRED')
    const hash = digest(input)
    return this.e.tx(() => {
      const admissionKey = actor.id + ':' + key
      const prior = this.e.get('recipe_admission', admissionKey)
      if (prior) {
        if (prior.hash !== hash) throw new DomainError('IDEMPOTENCY_CONFLICT', 409)
        return this.draftView(prior.draft_id)
      }
      const base = Object.hasOwn(input, 'base_id') ? this.version(input.base_id) : null
      const refs = this.resolveRefs(input.choice)
      const record = {
        id: 'sim-recipe-draft-' + randomUUID(),
        family_id: base ? base.family_id : 'sim-recipe-family-' + randomUUID(),
        name: input.name.trim(), description: input.description,
        choice: structuredClone(input.choice), refs: structuredClone(refs),
        state: 'draft', revision: 1, digest: '', base_id: base?.id ?? null,
        created_by: actor.id, created_at: this.e.time(),
      }
      record.digest = digest(draftSemantic(record))
      this.e.put('recipe_draft', record.id, record)
      this.e.put('recipe_admission', admissionKey, { hash, draft_id: record.id })
      this.e.audit(actor.id, 'recipe_draft', record.id)
      return this.draftView(record.id)
    })
  }
  // Creator-only, draft-state-only, revision-checked edit. Refs are re-fixed from the new choice; the published
  // version records are never editable through this path.
  edit(actorName, id, input) {
    const actor = requireRole(actorName, 'operator')
    if (!simId(id)) throw new DomainError('SCHEMA_INVALID')
    shape(input, ['name', 'description', 'choice', 'revision'], ['name', 'description', 'choice', 'revision'])
    validateTexts(input)
    validateChoice(input.choice)
    if (!positiveInteger(input.revision)) throw new DomainError('SCHEMA_INVALID')
    return this.e.tx(() => {
      const draft = this.validatedDraft(this.e.must('recipe_draft', id))
      if (draft.created_by !== actor.id) throw new DomainError('ACCESS_DENIED', 403)
      if (draft.state !== 'draft') throw new DomainError('RECIPE_DRAFT_CONFLICT', 409)
      if (draft.revision !== input.revision) throw new DomainError('RECIPE_DRAFT_CONFLICT', 409)
      const refs = this.resolveRefs(input.choice)
      draft.name = input.name.trim(); draft.description = input.description
      draft.choice = structuredClone(input.choice); draft.refs = structuredClone(refs)
      draft.revision++; draft.digest = digest(draftSemantic(draft))
      this.e.put('recipe_draft', draft.id, draft)
      this.e.audit(actor.id, 'recipe_edit', draft.id)
      return this.draftView(draft.id)
    })
  }
  // Read-only draft view with the semantic diff against its base version (or null when root).
  draftView(id) {
    if (!simId(id)) throw new DomainError('SCHEMA_INVALID')
    const draft = this.validatedDraft(this.e.must('recipe_draft', id))
    if (draft.id !== id) throw changed()
    const base = draft.base_id ? this.version(draft.base_id) : null
    if (base && base.family_id !== draft.family_id) throw changed()
    if (draft.state === 'published' && digest(draftSemantic(this.version(draft.published_id))) !== draft.digest) throw changed()
    return { ...draft, diff: { before: base ? draftSemantic(base) : null, after: draftSemantic(draft) } }
  }
  // Approver (different from the creator) publishes against the exact digest+revision they reviewed. Refs,
  // template content hashes and profiles are re-verified inside the same short transaction. The family's next
  // version is max+1 over existing versions; no job is created here. Exact replays return the original version
  // as-is (a retired version is never revived); any other digest/revision is rejected.
  publish(actorName, draftId, input) {
    const actor = requireRole(actorName, 'approver')
    if (!simId(draftId)) throw new DomainError('SCHEMA_INVALID')
    shape(input, ['digest', 'revision'], ['digest', 'revision'])
    if (typeof input.digest !== 'string' || !input.digest) throw new DomainError('SCHEMA_INVALID')
    if (!positiveInteger(input.revision)) throw new DomainError('SCHEMA_INVALID')
    return this.e.tx(() => {
      const draft = this.validatedDraft(this.e.must('recipe_draft', draftId))
      if (draft.digest !== input.digest) throw new DomainError('RECIPE_CHANGED', 409)
      if (draft.revision !== input.revision) throw new DomainError('RECIPE_DRAFT_CONFLICT', 409)
      if (draft.state === 'published') return this.version(draft.published_id)
      if (draft.created_by === actor.id) throw new DomainError('ACCESS_DENIED', 403)
      const refs = this.checkRefs(draft)
      // Fail closed: a tampered sibling in the same family aborts publish instead of colliding with its number.
      const highest = this.e.all('recipe_version')
        .filter(v => v.family_id === draft.family_id)
        .reduce((max, v) => Math.max(max, this.validatedVersion(v).version), 0)
      if (highest >= Number.MAX_SAFE_INTEGER) throw changed()
      const record = {
        id: 'sim-recipe-' + randomUUID(), family_id: draft.family_id,
        name: draft.name, description: draft.description,
        choice: structuredClone(draft.choice), refs: structuredClone(refs),
        state: 'published', version: highest + 1, digest: '',
        created_by: draft.created_by, published_by: actor.id, published_at: this.e.time(),
      }
      record.digest = digest(versionSemantic(record))
      this.e.put('recipe_version', record.id, record)
      draft.state = 'published'; draft.published_id = record.id
      this.e.put('recipe_draft', draft.id, draft)
      this.e.audit(actor.id, 'recipe_publish', record.id, record.digest)
      return record
    })
  }
  // Historical getter: works for retired versions and ignores current refs state; never re-pointed or rewritten
  // by later publishes or retirement. Validates the positive-integer version and the semantic digest.
  version(id) {
    if (!simId(id)) throw new DomainError('SCHEMA_INVALID')
    const v = this.validatedVersion(this.e.must('recipe_version', id))
    if (v.id !== id) throw changed()
    return v
  }
  // The only version form work orders may pin: published, not retired, runtime healthy, and the pinned refs
  // still match current Engine.refs with matching template content hashes and profile digests.
  usableVersion(id) {
    const version = this.version(id)
    if (version.state !== 'published') throw new DomainError('RECIPE_NOT_PUBLISHED', 409)
    const runtime = this.e.runtimeStatus()
    if (runtime.blocked) throw new DomainError(runtime.reason, 503)
    this.checkRefs(version)
    return version
  }
  // Approver retires a version: only the state changes, evidence and version content are kept. Replays are
  // no-ops that never re-publish.
  retire(actorName, id) {
    const actor = requireRole(actorName, 'approver')
    if (!simId(id)) throw new DomainError('SCHEMA_INVALID')
    return this.e.tx(() => {
      const version = this.version(id)
      if (version.state === 'retired') return version
      version.state = 'retired'
      this.e.put('recipe_version', version.id, version)
      this.e.audit(actor.id, 'recipe_retire', version.id)
      return version
    })
  }
  // Full listing. Classification failures (tampered records) surface as errors instead of an empty/false-success
  // page; per-version usability blocks are reported per record; a faulted runtime stays read-only.
  list() {
    const runtime = this.e.runtimeStatus()
    const drafts = this.e.all('recipe_draft').map(record => this.validatedDraft(record))
    const versions = this.e.all('recipe_version').map(record => {
      const version = this.validatedVersion(record)
      try {
        if (version.state !== 'published') throw new DomainError('RECIPE_NOT_PUBLISHED', 409)
        if (runtime.blocked) throw new DomainError(runtime.reason, 503)
        this.checkRefs(version)
        return { ...version, usable: true, blocked_reason: null }
      } catch (error) {
        if (!(error instanceof DomainError)) throw error
        return { ...version, usable: false, blocked_reason: error.code }
      }
    })
    return { drafts, versions, runtime }
  }
}
