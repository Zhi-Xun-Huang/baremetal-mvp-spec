<script setup lang="ts">
import { ref, computed, reactive, onMounted } from 'vue'
import { offlineApi, offlineActor, OfflineApiError } from './client'
import { evidenceJson } from './presentation'
import type { OfflineDashboard, RecipeList, RecipeDraft, RecipeChoice, RecipeDraftInput, RecipeDraftEdit, RecipeVersionView } from './types'

const TEMPLATE_KINDS = ['raid', 'configdrive', 'erase', 'acceptance'] as const

function genKey(prefix: string): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto
  return prefix + '-' + (c?.randomUUID ? c.randomUUID() : Math.random().toString(36).slice(2) + Date.now().toString(36))
}

const dashboard = ref<OfflineDashboard | null>(null)
const recipeList = ref<RecipeList | null>(null)
const connected = ref(false)
const mutationFault = ref(false)
const error = ref('')

const busy = reactive({
  connect: false, dashboard: false, list: false, loadDraft: false,
  create: false, save: false, publish: false, retire: false,
})
const busyAny = computed(() => Object.values(busy).some(Boolean))

const runtimeBlocked = computed(() => !!(mutationFault.value || dashboard.value?.runtime?.blocked || recipeList.value?.runtime?.blocked))
const runtimeReason = computed(() => recipeList.value?.runtime?.reason ?? dashboard.value?.runtime?.reason ?? '服務')
const canOperate = computed(() => connected.value && !!recipeList.value && !runtimeBlocked.value && offlineActor.value === 'operator' && !busyAny.value)
const canApprove = computed(() => connected.value && !!recipeList.value && !runtimeBlocked.value && offlineActor.value === 'approver' && !busyAny.value)

// Display-only code text. Side effects (session/runtime locks) live in describeError only,
// so blocked_reason strings can be explained without mutating page state.
const ERROR_TEXT: Record<string, string> = {
  SESSION_REQUIRED: '連線已失效（伺服器可能已重啟）；請按「重新連線」，系統不會自動重送任何提交。',
  ACCESS_DENIED: '目前操作角色沒有權限執行此操作。',
  SCHEMA_INVALID: '輸入格式不符合伺服器 schema。',
  NOT_FOUND: '找不到對應的配方草稿或版本。',
  IDEMPOTENCY_CONFLICT: '相同 idempotency key 但內容不同；請勿變更 key，若要新建需重新產生金鑰。',
  IDEMPOTENCY_KEY_REQUIRED: 'Idempotency key 格式不正確。',
  SYNTHETIC_TARGET_ONLY: '名稱格式不正確；請使用 sim- 開頭的小寫英數字與連字號。',
  TEMPLATE_REFS_REQUIRED: '需選滿四種 kind（raid/configdrive/erase/acceptance）各一個模板。',
  UNPUBLISHED_INPUT: '所選範本需皆為已發布狀態。',
  WRONG_IMAGE_PURPOSE: '映像用途需為 os。',
  RECIPE_CHANGED: '配方內容與保存的版本不一致，已停止本次操作；請保留紀錄檢查。',
  RECIPE_NOT_PUBLISHED: '此配方版本尚未發布或已停用，不能用於建立新工作單。',
  RECIPE_INPUT_CHANGED: '配方參照的映像、範本或設定已變更；請重新選擇有效輸入並建立新版本。',
  RECIPE_DRAFT_CONFLICT: '配方草稿已被他人修改（revision 不符）；請重新載入最新內容後再編輯或發布。',
  DRAFT_CONFLICT: '草稿已被改變或非本角色建立，revision 不符。',
  STATE_NOT_ALLOWED: '目前狀態不能執行此操作。',
  CLOCK_UNCERTAIN: '時鐘回退或時間證據無效：停止所有寫入操作，保留資料供後續檢查。',
  STORAGE_UNAVAILABLE: '資料保存失敗：停止寫入操作，不自動重送；保留資料供後續檢查。',
  OFFLINE_API_ERROR: '服務回覆異常；請重新讀取狀態，不要重複提交。',
}
function explainCode(code: string): string {
  return ERROR_TEXT[code] ?? code
}

function describeError(e: unknown): string {
  const raw = e instanceof OfflineApiError ? e.message : (e instanceof Error ? e.message : String(e))
  if (raw === 'SESSION_REQUIRED' || raw.includes('未連線')) connected.value = false
  if (raw === 'CLOCK_UNCERTAIN' || raw === 'STORAGE_UNAVAILABLE') mutationFault.value = true
  return explainCode(raw)
}

async function connect() {
  busy.connect = true; error.value = ''
  try { await offlineApi.connect(); connected.value = true; await Promise.all([loadDashboard(), loadRecipes()]) }
  catch (e) { connected.value = false; error.value = describeError(e) }
  finally { busy.connect = false }
}
onMounted(connect)

async function loadDashboard() {
  busy.dashboard = true
  try {
    dashboard.value = await offlineApi.dashboard()
    mutationFault.value = dashboard.value.runtime.blocked
    // Prefill only while no draft is loaded, so reloading never clobbers an in-progress edit.
    if (!loadedDraft.value) {
      if (!imageId.value) imageId.value = dashboard.value.images.find(i => i.purpose === 'os')?.id ?? ''
      for (const kind of TEMPLATE_KINDS) {
        if (!templateIds[kind]) templateIds[kind] = dashboard.value.templates.find(t => t.kind === kind && t.state === 'published')?.id ?? ''
      }
      if (!timeoutProfileId.value) timeoutProfileId.value = dashboard.value.profiles.find(p => p.kind === 'timeout')?.id ?? ''
      if (!acceptanceProfileId.value) acceptanceProfileId.value = dashboard.value.profiles.find(p => p.kind === 'acceptance')?.id ?? ''
    }
  } catch (e) { error.value = describeError(e) }
  finally { busy.dashboard = false }
}

async function loadRecipes(clear = false) {
  busy.list = true
  if (clear) error.value = ''
  try {
    recipeList.value = await offlineApi.recipes()
  } catch (e) {
    error.value = e instanceof OfflineApiError && e.message === 'NOT_FOUND'
      ? '目前 API 尚未載入配方中心，請在原終端按 Ctrl+C，再重新執行 pnpm offline；既有資料會保留。'
      : describeError(e)
  }
  finally { busy.list = false }
}

// --- create / edit form (shared by create and revision-controlled edit) ---
const name = ref('')
const description = ref('')
const imageId = ref('')
const templateIds = reactive<Record<string, string>>({ raid: '', configdrive: '', erase: '', acceptance: '' })
const timeoutProfileId = ref('')
const acceptanceProfileId = ref('')
const baseId = ref('')
const createKey = ref(genKey('recipe-create'))

const loadedDraft = ref<RecipeDraft | null>(null)
const editorMode = ref<'create' | 'edit' | 'review'>('create')

function publishedTemplates(kind: string) { return dashboard.value?.templates.filter(t => t.kind === kind && t.state === 'published') ?? [] }
const osImages = computed(() => dashboard.value?.images.filter(i => i.purpose === 'os') ?? [])
const publishedVersions = computed(() => recipeList.value?.versions ?? [])

// Plain text only: no angle brackets, no control characters (description may contain LF).
function plainTextOk(raw: string, max: number): boolean {
  return raw.length <= max && !/[<>]/.test(raw) && !/[\u0000-\u0008\u000b-\u001f\u007f]/.test(raw)
}
const formOk = computed(() => {
  const n = name.value.trim()
  if (!n || n.length > 80 || !plainTextOk(n, 80)) return false
  if (!plainTextOk(description.value.trim(), 500)) return false
  if (!imageId.value) return false
  const tids = TEMPLATE_KINDS.map(k => templateIds[k])
  if (tids.some(t => !t) || new Set(tids).size !== 4) return false
  return !!timeoutProfileId.value && !!acceptanceProfileId.value
})

function currentChoice(): RecipeChoice {
  return {
    image_id: imageId.value,
    template_ids: TEMPLATE_KINDS.map(k => templateIds[k] ?? ''),
    timeout_profile_id: timeoutProfileId.value,
    acceptance_profile_id: acceptanceProfileId.value,
  }
}
const formDirty = computed(() => {
  const d = loadedDraft.value
  if (!d) return false
  const c = currentChoice()
  return name.value.trim() !== d.name || description.value.trim() !== d.description ||
    c.image_id !== d.choice.image_id || c.timeout_profile_id !== d.choice.timeout_profile_id || c.acceptance_profile_id !== d.choice.acceptance_profile_id ||
    JSON.stringify([...c.template_ids].sort()) !== JSON.stringify([...d.choice.template_ids].sort())
})
function applyBaseVersion() {
  const v = recipeList.value?.versions.find(r => r.id === baseId.value)
  if (!v) return
  name.value = v.name; description.value = v.description; imageId.value = v.choice.image_id
  for (const kind of TEMPLATE_KINDS) templateIds[kind] = v.refs.templates.find(t => t.kind === kind)?.id ?? ''
  timeoutProfileId.value = v.choice.timeout_profile_id; acceptanceProfileId.value = v.choice.acceptance_profile_id
}

function applyDraftToForm(d: RecipeDraft) {
  name.value = d.name
  description.value = d.description
  imageId.value = d.choice.image_id
  TEMPLATE_KINDS.forEach((kind, i) => {
    const id = d.choice.template_ids[i] ?? ''
    const kindMatch = d.choice.template_ids.find(tid => dashboard.value?.templates.some(t => t.id === tid && t.kind === kind))
    templateIds[kind] = kindMatch ?? id
  })
  timeoutProfileId.value = d.choice.timeout_profile_id
  acceptanceProfileId.value = d.choice.acceptance_profile_id
}

function backToCreate() {
  loadedDraft.value = null
  editorMode.value = 'create'
  name.value = ''; description.value = ''; baseId.value = ''
  imageId.value = dashboard.value?.images.find(i => i.purpose === 'os')?.id ?? ''
  for (const kind of TEMPLATE_KINDS) {
    templateIds[kind] = dashboard.value?.templates.find(t => t.kind === kind && t.state === 'published')?.id ?? ''
  }
  timeoutProfileId.value = dashboard.value?.profiles.find(p => p.kind === 'timeout')?.id ?? ''
  acceptanceProfileId.value = dashboard.value?.profiles.find(p => p.kind === 'acceptance')?.id ?? ''
}
function copyVersion(v: RecipeVersionView) {
  backToCreate(); baseId.value = v.id; applyBaseVersion()
}

async function openDraft(id: string) {
  busy.loadDraft = true; error.value = ''
  try {
    const d = await offlineApi.recipeDraft(id)
    loadedDraft.value = d
    applyDraftToForm(d)
    editorMode.value = d.state === 'draft' ? 'edit' : 'review'
  } catch (e) { error.value = describeError(e) }
  finally { busy.loadDraft = false }
}

async function createDraft() {
  if (!formOk.value) return
  busy.create = true; error.value = ''
  try {
    const input: RecipeDraftInput = {
      name: name.value.trim(), description: description.value.trim(), choice: currentChoice(),
      ...(baseId.value ? { base_id: baseId.value } : {}),
    }
    const created = await offlineApi.createRecipeDraft(input, createKey.value)
    createKey.value = genKey('recipe-create') // only rotated after success; a failed/unknown attempt keeps the same key
    baseId.value = ''
    await loadRecipes()
    await openDraft(created.id)
  } catch (e) { error.value = describeError(e) }
  finally { busy.create = false }
}

async function saveDraft() {
  const d = loadedDraft.value
  if (!d || d.state !== 'draft' || !formOk.value) return
  busy.save = true; error.value = ''
  try {
    const input: RecipeDraftEdit = { name: name.value.trim(), description: description.value.trim(), choice: currentChoice(), revision: d.revision }
    await offlineApi.editRecipeDraft(d.id, input)
    await openDraft(d.id) // re-GET: fresh revision/digest/diff, never a second mutation
    await loadRecipes()
  } catch (e) { error.value = describeError(e) }
  finally { busy.save = false }
}

async function publishDraft() {
  const d = loadedDraft.value
  if (!d || d.state !== 'draft' || !canApprove.value || formDirty.value) return
  busy.publish = true; error.value = ''
  try {
    await offlineApi.publishRecipeDraft(d.id, { digest: d.digest, revision: d.revision })
    await openDraft(d.id)
    await loadRecipes()
  } catch (e) { error.value = describeError(e) }
  finally { busy.publish = false }
}

async function retireVersion(v: RecipeVersionView) {
  if (v.state !== 'published') return
  busy.retire = true; error.value = ''
  try { await offlineApi.retireRecipe(v.id); await loadRecipes() }
  catch (e) { error.value = describeError(e) }
  finally { busy.retire = false }
}

// --- diff display: plain escaped text only, never v-html ---
const diffBeforeText = computed(() => {
  const d = loadedDraft.value
  if (!d) return ''
  if (!d.diff) return '（暫無比對資料）'
  return d.diff.before === null ? '（此配方系列的第一個內容）' : evidenceJson(d.diff.before)
})
const diffAfterText = computed(() => {
  const d = loadedDraft.value
  if (!d) return ''
  if (d.diff) return evidenceJson(d.diff.after)
  return evidenceJson({ name: d.name, description: d.description, choice: d.choice, refs: d.refs })
})

function stateLabel(state: string): string {
  const names: Record<string, string> = { draft: '草稿', published: '已發布', retired: '已停用' }
  return names[state] ?? state
}
const comparisonRows = computed(() => {
  const d = loadedDraft.value
  if (!d) return []
  const base = recipeList.value?.versions.find(v => v.id === d.base_id)
  const image = (id?: string) => dashboard.value?.images.find(i => i.id === id)?.name ?? id ?? '—'
  const template = (id?: string) => { const t = dashboard.value?.templates.find(t => t.id === id); return t ? 'v' + t.version : id ?? '—' }
  const rows = [
    { field: '名称', before: base?.name ?? '—', after: d.name },
    { field: '說明', before: base?.description || '—', after: d.description || '—' },
    { field: '作業系統映像', before: image(base?.choice.image_id), after: image(d.choice.image_id) },
    ...TEMPLATE_KINDS.map(kind => ({ field: { raid: 'RAID', configdrive: '主機／網路', erase: '擦除', acceptance: '驗收' }[kind] + '範本',
      before: template(base?.refs.templates.find(t => t.kind === kind)?.id), after: template(d.refs.templates.find(t => t.kind === kind)?.id) })),
    { field: '逾時設定', before: base?.choice.timeout_profile_id ?? '—', after: d.choice.timeout_profile_id },
    { field: '驗收設定', before: base?.choice.acceptance_profile_id ?? '—', after: d.choice.acceptance_profile_id },
  ]
  return rows.map(row => ({ ...row, changed: row.before !== row.after }))
})
</script>

<template>
  <div class="page recipe-center" data-testid="recipe-center">
    <div class="page-heading">
      <h1>部署配方中心</h1>
      <p>建立部署配方草稿、經審查發布固定版本，並以版本建立部署工作單。</p>
    </div>

    <div class="panel compact">
      <div class="row">
        <label>操作角色
          <select data-testid="recipe-role" v-model="offlineActor" :disabled="busyAny">
            <option value="viewer">viewer（唯讀）</option>
            <option value="operator">operator</option>
            <option value="approver">approver</option>
          </select>
        </label>
        <button type="button" @click="connect" :disabled="busyAny">{{ busy.connect ? '連線中…' : '重新連線' }}</button>
        <button type="button" @click="() => { loadDashboard(); loadRecipes(true) }" :disabled="busyAny || !connected">{{ busy.dashboard || busy.list ? '讀取中…' : '重新讀取' }}</button>
        <span class="status" :class="connected ? 'ok' : 'warn'">{{ connected ? '已連線' : '尚未連線' }}</span>
      </div>
      <p v-if="recipeList" class="hint">服務重啟後請重新連線；已提交的內容不會自動重送，請以重新讀取確認目前狀態。</p>
    </div>

    <div v-if="error" class="panel error-panel" data-testid="recipe-error">{{ error }}</div>
    <div v-if="runtimeBlocked" class="panel error-panel" role="alert">
      {{ runtimeReason }}：目前為唯讀，禁止新的寫入操作；重新連線不會解除此狀態，保留資料供後續檢查。
    </div>

    <section class="panel" data-testid="recipe-editor">
      <h2 v-if="editorMode === 'create'">建立配方草稿</h2>
      <h2 v-else-if="editorMode === 'edit'">編輯配方草稿</h2>
      <h2 v-else>配方內容（唯讀）</h2>

      <p v-if="editorMode !== 'create' && loadedDraft" class="hint">
        草稿 id={{ loadedDraft.id }} · 系列={{ loadedDraft.family_id }} · revision={{ loadedDraft.revision }}
        · 狀態：{{ stateLabel(loadedDraft.state) }}<span v-if="loadedDraft.published_id"> · 已發布版本：{{ loadedDraft.published_id }}</span><span v-if="loadedDraft.base_id"> · 複製自：{{ loadedDraft.base_id }}</span>
      </p>
      <p v-if="loadedDraft" class="hint">當次 digest=<code>{{ loadedDraft.digest }}</code></p>

      <div class="row" v-if="editorMode === 'create'">
        <label>複製基底版本（選填；將沿用其配方系列）
          <select data-testid="recipe-base" v-model="baseId" @change="applyBaseVersion">
            <option value="">（不複製，建立新配方系列）</option>
            <option v-for="v in publishedVersions" :key="v.id" :value="v.id">{{ v.name }} · v{{ v.version }} · {{ v.id }}{{ v.state === 'retired' ? '（已停用）' : '' }}</option>
          </select>
        </label>
      </div>
      <div class="row">
        <label>配方名稱（上限 80 字）
          <input data-testid="recipe-name" v-model="name" maxlength="80" :disabled="editorMode === 'review' || (editorMode === 'edit' && offlineActor !== 'operator')" placeholder="例如：標準機型部署配方" />
        </label>
      </div>
      <div class="row">
        <label>說明（選填，上限 500 字，可換行）
          <textarea data-testid="recipe-description" v-model="description" maxlength="500" rows="3" :disabled="editorMode === 'review' || (editorMode === 'edit' && offlineActor !== 'operator')"></textarea>
        </label>
      </div>
      <div class="row">
        <label>作業系統映像
          <select data-testid="recipe-image" v-model="imageId" :disabled="editorMode === 'review' || (editorMode === 'edit' && offlineActor !== 'operator')">
            <option value="">（未選）</option>
            <option v-for="i in osImages" :key="i.id" :value="i.id">{{ i.name }} · {{ i.id }}</option>
          </select>
        </label>
      </div>
      <div class="row">
        <label>raid 範本
          <select data-testid="recipe-template-raid" v-model="templateIds.raid" :disabled="editorMode === 'review' || (editorMode === 'edit' && offlineActor !== 'operator')">
            <option value="">（未選）</option>
            <option v-for="t in publishedTemplates('raid')" :key="t.id" :value="t.id">v{{ t.version }} · {{ t.id }}</option>
          </select>
        </label>
        <label>configdrive 範本
          <select data-testid="recipe-template-configdrive" v-model="templateIds.configdrive" :disabled="editorMode === 'review' || (editorMode === 'edit' && offlineActor !== 'operator')">
            <option value="">（未選）</option>
            <option v-for="t in publishedTemplates('configdrive')" :key="t.id" :value="t.id">v{{ t.version }} · {{ t.id }}</option>
          </select>
        </label>
        <label>erase 範本
          <select data-testid="recipe-template-erase" v-model="templateIds.erase" :disabled="editorMode === 'review' || (editorMode === 'edit' && offlineActor !== 'operator')">
            <option value="">（未選）</option>
            <option v-for="t in publishedTemplates('erase')" :key="t.id" :value="t.id">v{{ t.version }} · {{ t.id }}</option>
          </select>
        </label>
        <label>acceptance 範本
          <select data-testid="recipe-template-acceptance" v-model="templateIds.acceptance" :disabled="editorMode === 'review' || (editorMode === 'edit' && offlineActor !== 'operator')">
            <option value="">（未選）</option>
            <option v-for="t in publishedTemplates('acceptance')" :key="t.id" :value="t.id">v{{ t.version }} · {{ t.id }}</option>
          </select>
        </label>
      </div>
      <div class="row">
        <label>逾時設定
          <select data-testid="recipe-timeout" v-model="timeoutProfileId" :disabled="editorMode === 'review' || (editorMode === 'edit' && offlineActor !== 'operator')">
            <option value="">（未選）</option>
            <option v-for="p in dashboard?.profiles?.filter(p => p.kind === 'timeout') ?? []" :key="p.id" :value="p.id">{{ p.id }} · v{{ p.version }}</option>
          </select>
        </label>
        <label>驗收設定
          <select data-testid="recipe-acceptance" v-model="acceptanceProfileId" :disabled="editorMode === 'review' || (editorMode === 'edit' && offlineActor !== 'operator')">
            <option value="">（未選）</option>
            <option v-for="p in dashboard?.profiles?.filter(p => p.kind === 'acceptance') ?? []" :key="p.id" :value="p.id">{{ p.id }} · v{{ p.version }}</option>
          </select>
        </label>
      </div>

      <div class="row">
        <button v-if="editorMode === 'create'" type="button" data-testid="recipe-create" @click="createDraft" :disabled="!canOperate || !formOk || busy.create">{{ busy.create ? '建立中…' : '建立草稿' }}</button>
        <button v-if="editorMode === 'edit'" type="button" data-testid="recipe-save" @click="saveDraft" :disabled="!canOperate || !formOk || !loadedDraft || loadedDraft.state !== 'draft' || busy.save">{{ busy.save ? '儲存中…' : '儲存修改' }}</button>
        <button v-if="editorMode !== 'create'" type="button" @click="backToCreate" :disabled="busyAny">{{ editorMode === 'edit' ? '改為建立新草稿' : '建立新草稿' }}</button>
      </div>
      <p class="hint">建立與修改都不會自動發布；已發布版本內容不可修改。編輯需由建立草稿的 operator 進行，且以 revision 確認沒有他人同時修改。</p>

      <details v-if="loadedDraft" class="refs-box"><summary>固定參照與雜湊紀錄</summary>
        <h3>固定參照</h3>
        <p>映像：{{ loadedDraft.refs.image.id }} · digest={{ loadedDraft.refs.image.digest }}</p>
        <p v-for="t in loadedDraft.refs.templates" :key="t.id">{{ t.kind }}：{{ t.id }} · digest={{ t.digest }}</p>
        <p v-if="loadedDraft.refs.profiles">逾時：{{ loadedDraft.refs.profiles.timeout.id }} · v{{ loadedDraft.refs.profiles.timeout.version }}；驗收：{{ loadedDraft.refs.profiles.acceptance.id }} · v{{ loadedDraft.refs.profiles.acceptance.version }}</p>
      </details>

      <div v-if="loadedDraft" class="diff-box" data-testid="recipe-diff">
        <h3>內容比對</h3>
        <table class="comparison"><thead><tr><th>項目</th><th>基底版本</th><th>目前草稿</th></tr></thead>
          <tbody><tr v-for="row in comparisonRows" :key="row.field" :class="{ changed: row.changed }"><td>{{ row.field }}</td><td>{{ row.before }}</td><td>{{ row.after }}</td></tr></tbody>
        </table>
        <details><summary>詳細內容與固定參照比對</summary>
        <div class="diff-grid">
          <div>
            <h4>修改前</h4>
            <pre class="json-area">{{ diffBeforeText }}</pre>
          </div>
          <div>
            <h4>修改後</h4>
            <pre class="json-area">{{ diffAfterText }}</pre>
          </div>
        </div>
        </details>
      </div>

      <div v-if="loadedDraft && loadedDraft.state === 'draft'" class="publish-box">
        <div class="row">
          <button type="button" data-testid="recipe-publish" @click="publishDraft" :disabled="!canApprove || formDirty || busy.publish">{{ busy.publish ? '發布中…' : '審查發布此版本（approver）' }}</button>
        </div>
        <p v-if="formDirty" class="warn">表單有尚未儲存的修改，不能審查發布；請由 operator 儲存，或重新載入草稿後再審查。</p>
        <p class="hint">發布以上方當次 digest 與 revision 校驗：若草稿在載入後被修改，發布會被拒絕，請重新載入後再發布。發布者需與建立者為不同角色。</p>
      </div>
    </section>

    <section class="panel">
      <h2>配方草稿（{{ recipeList?.drafts?.length ?? 0 }}）</h2>
      <ul class="item-list" data-testid="recipe-drafts">
        <li v-for="d in recipeList?.drafts ?? []" :key="d.id">
          <div class="item-head">
            <strong>{{ d.name }}</strong>
            <span :class="d.state === 'draft' ? 'warn' : 'pass'">{{ stateLabel(d.state) }}</span>
          </div>
          <p class="hint">id={{ d.id }} · 系列={{ d.family_id }} · revision={{ d.revision }} · 建立者={{ d.created_by }}<span v-if="d.published_id"> · 已發布為 {{ d.published_id }}</span></p>
          <p class="hint">digest={{ d.digest }}</p>
          <div class="row">
            <button type="button" data-testid="recipe-draft-load" @click="openDraft(d.id)" :disabled="busyAny">{{ busy.loadDraft ? '載入中…' : '載入內容' }}</button>
          </div>
        </li>
      </ul>
      <p v-if="!recipeList?.drafts?.length" class="hint">目前尚無配方草稿。建立草稿後仍需由 approver 審查發布。</p>
    </section>

    <section class="panel">
      <h2>已發布版本（{{ recipeList?.versions?.length ?? 0 }}）</h2>
      <ul class="item-list" data-testid="recipe-versions">
        <li v-for="v in recipeList?.versions ?? []" :key="v.id">
          <div class="item-head">
            <strong>{{ v.name }}</strong>
            <span>v{{ v.version }} · <span :class="v.state === 'published' ? 'pass' : 'warn'">{{ stateLabel(v.state) }}</span></span>
          </div>
          <p class="hint">id={{ v.id }} · 系列={{ v.family_id }} · digest={{ v.digest }}</p>
          <p class="hint">建立者={{ v.created_by }} · 發布者={{ v.published_by }} · 時間={{ v.published_at }}</p>
          <p>
            <span :class="v.usable ? 'pass' : 'warn'">{{ v.usable ? '可用於建立新工作單' : '暫不能用於新工作單' }}</span><span v-if="v.blocked_reason">：{{ explainCode(v.blocked_reason) }}</span>
          </p>
          <div class="row">
            <a v-if="v.usable" class="nav-link" data-testid="recipe-version-link" :href="'/deployments?recipe=' + encodeURIComponent(v.id)">以此配方建立部署工作單</a>
            <button type="button" data-testid="recipe-copy" @click="copyVersion(v)" :disabled="!canOperate">複製成新版本草稿</button>
            <button v-if="v.state === 'published'" type="button" data-testid="recipe-retire" @click="retireVersion(v)" :disabled="!canApprove || busy.retire">{{ busy.retire ? '處理中…' : '停用此版本（approver）' }}</button>
          </div>
        </li>
      </ul>
      <p v-if="!recipeList?.versions?.length" class="hint">目前尚無已發布版本。</p>
      <p class="hint">停用版本只會擋下新工作單；已建立的部署工作單與歷史紀錄不受影響。</p>
    </section>
  </div>
</template>

<style scoped>
.recipe-center .panel.compact { padding: 0.5rem 0.75rem; }
.recipe-center .panel { padding: 16px; margin-bottom: 0.75rem; }
.recipe-center p, .recipe-center li, .recipe-center code { overflow-wrap: anywhere; }
.recipe-center select, .recipe-center input, .recipe-center textarea { max-width: 100%; }
.recipe-center button { border: 1px solid #b9cdd7; border-radius: 5px; padding: 7px 11px; cursor: pointer; color: #21666d; background: #fff; }
.recipe-center button:disabled { opacity: 0.5; cursor: not-allowed; }
.recipe-center button:focus-visible, .recipe-center select:focus-visible, .recipe-center input:focus-visible, .recipe-center textarea:focus-visible, .recipe-center a:focus-visible { outline: 3px solid #50c4c6; outline-offset: 2px; }
.recipe-center .row { display: flex; flex-wrap: wrap; gap: 0.75rem; align-items: center; margin-bottom: 0.5rem; }
.recipe-center label { display: flex; flex-direction: column; font-size: 0.85rem; gap: 0.2rem; }
.recipe-center select, .recipe-center input, .recipe-center textarea { font-size: 0.85rem; padding: 0.25rem; }
.recipe-center .status.ok { color: #0f766e; font-weight: 600; }
.recipe-center .status.warn { color: #b45309; font-weight: 600; }
.recipe-center .error-panel { background: #fef2f2; border: 1px solid #fca5a5; color: #991b1b; padding: 0.6rem 0.9rem; white-space: pre-wrap; }
.recipe-center .hint { color: #475569; font-size: 0.85rem; }
.recipe-center .warn { color: #b45309; }
.recipe-center .pass { color: #0f766e; }
.recipe-center ul { list-style: none; padding-left: 0; margin: 0.3rem 0; }
.recipe-center .item-list li { border: 1px solid #e2e8f0; border-radius: 6px; padding: 0.5rem 0.6rem; margin-bottom: 0.4rem; background: #fff; font-size: 0.85rem; }
.recipe-center .item-head { display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: baseline; }
.recipe-center .refs-box { border: 1px solid #cbd5e1; border-radius: 6px; background: #f8fafc; padding: 0.5rem 0.7rem; margin-top: 0.6rem; }
.recipe-center .refs-box h3, .recipe-center .diff-box h3, .recipe-center .publish-box h3 { margin-top: 0; }
.recipe-center .refs-box p, .recipe-center .diff-box p, .recipe-center .publish-box p { margin: 0.25rem 0; font-size: 0.85rem; }
.recipe-center .diff-box { border: 1px solid #b9cdd7; border-radius: 6px; background: #f0f7f8; padding: 0.5rem 0.7rem; margin-top: 0.6rem; }
.recipe-center .comparison { width: 100%; border-collapse: collapse; font-size: 0.85rem; margin-bottom: 0.5rem; }
.recipe-center .comparison td, .recipe-center .comparison th { text-align: left; padding: 6px; border-bottom: 1px solid #cbd5e1; overflow-wrap: anywhere; }
.recipe-center .comparison .changed { background: #e5f3f2; }
.recipe-center .diff-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 0.6rem; margin-top: 0.3rem; }
.recipe-center .diff-grid h4 { margin: 0 0 0.2rem; font-size: 0.85rem; }
.recipe-center .publish-box { border: 1px solid #b9cdd7; border-radius: 6px; background: #f0f7f8; padding: 0.5rem 0.7rem; margin-top: 0.6rem; }
.recipe-center .json-area { width: 100%; font-family: monospace; font-size: 0.8rem; white-space: pre-wrap; background: #fff; border: 1px solid #cbd5e1; padding: 0.4rem; margin: 0; }
.recipe-center .nav-link { color: #21666d; font-weight: 600; }
@media (max-width: 640px) {
  .recipe-center .page-heading { flex-direction: column; align-items: flex-start; gap: 8px; }
  .recipe-center .row { flex-direction: column; align-items: stretch; }
  .recipe-center .diff-grid { grid-template-columns: 1fr; }
}
</style>
