<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { offlineActor, offlineApi, request } from './client'
import type { OfflineDashboard, RecipeList, SimNode, SimRuntime } from './types'

interface LifecycleStage { id: string; label: string; description: string; state: string; operations: unknown[] }
interface LifecycleView {
  id: string; title: string; node_id: string; node_name: string; cycle: number; state: string
  current_stage: string | null; stages: LifecycleStage[]; can_prepare: boolean; can_approve: boolean
  can_run: boolean; can_next_cycle: boolean; current_plan: unknown; current_job: unknown
  current_approval: unknown; history: unknown[]; runtime: SimRuntime; node: SimNode; recipe: unknown; blocked_reason?: string | null; can_refresh_inventory?: boolean
}
interface LifecycleList { items: LifecycleView[]; runtime?: SimRuntime }
const dashboard = ref<OfflineDashboard | null>(null)
const recipes = ref<RecipeList | null>(null)
const list = ref<LifecycleList | null>(null)
const selected = ref<LifecycleView | null>(null)
const selectedId = ref('')
const nodeId = ref('')
const recipeId = ref('')
const title = ref('')
const busy = ref(false)
const connected = ref(false)
const uncertain = ref(false)
const error = ref('')
const showCreate = ref(false)
const usableRecipes = computed(() => recipes.value?.versions.filter(v => v.state === 'published' && v.usable) ?? [])
const previewNode = computed(() => showCreate.value || !list.value?.items.length ? dashboard.value?.nodes.find(n => n.id === nodeId.value) : selected.value?.node)
const blocked = computed(() => !connected.value || uncertain.value || busy.value || !!dashboard.value?.runtime.blocked || !!list.value?.runtime?.blocked || !!selected.value?.runtime.blocked || !!recipes.value?.runtime.blocked)
const operator = computed(() => !blocked.value && offlineActor.value === 'operator')
const approver = computed(() => !blocked.value && offlineActor.value === 'approver')
const completed = computed(() => selected.value?.stages.filter(s => s.state === 'completed').length ?? 0)
const operationNames: Record<string, string> = { deployment_release: '結束目前部署並正常關機', node_manage: '回到可管理狀態', inventory_inspect: '採集硬體與磁碟盤點', native_erase: '完整擦除磁碟', raid_build: '建立配方中的儲存配置', node_provide: '準備可部署狀態', vif_bind: '綁定作業系統網路', os_deploy: '寫入作業系統並開機', acceptance_check: '執行交付驗收' }
const currentOperation = computed(() => {
  const p = selected.value?.current_plan as { operation?: string } | null
  return p?.operation ? operationNames[p.operation] ?? p.operation : ''
})
const stageActions: Record<string, string> = {
  enroll: '確認入庫', prepare: '回收至可管理', inspect: '開始硬體盤點', storage: '擦除與建立 OS 儲存配置',
  network: '準備網路與部署', deploy: '部署作業系統', accept: '執行交付驗收', recycle: '退役與回收',
}
function stateText(state: string) {
  return ({ completed: '已完成', current: '目前階段', pending: '待進行', ready: '可準備', awaiting_approval: '等待核准', approved: '已核准', running: '執行中', needs_attention: '需要處理', retired: '已回收', succeeded: '已完成', failed: '未完成', frozen: '待核准', queued: '排隊中', reconciling: '結果待確認', awaiting_operator: '待人工確認', blocked: '受阻', cancelled: '已取消' } as Record<string, string>)[state] ?? state
}
function json(value: unknown) { return JSON.stringify(value, null, 2) }
function historyLabel(value: unknown, index: number) {
  if (!value || typeof value !== 'object') return '紀錄 ' + (index + 1)
  const row = value as Record<string, unknown>
  const stage = selected.value?.stages.find(s => s.id === row.stage_id)
  return '第 ' + String(row.cycle ?? '—') + ' 輪 · ' + (stage?.label ?? '重新盤點') + ' / ' + (operationNames[String(row.operation)] ?? String(row.operation ?? '操作紀錄')) + ' · ' + stateText(String(row.state ?? ''))
}
function message(e: unknown) {
  const raw = e instanceof Error ? e.message : String(e)
  if (raw === 'INVENTORY_STALE') return '磁碟盤點已過期，請先使用「重新盤點磁碟」，完成核准與採集後再接續目前階段。'
  if (raw === 'NOT_FOUND') return '找不到流程或 API 尚未更新。請確認流程網址；若剛更新程式，請在原 MVP 終端停止並重新執行 pnpm offline。'
  if (raw === 'NOTIFICATION_DEGRADED') return '通知通路需要處理，暫停新的破壞性工作。請至部署中心確認通知設定。'
  return ({ ACCESS_DENIED: '目前角色無法執行此操作。', NODE_BUSY: '這台機器已有進行中的工作，請先處理原工作。', LIFECYCLE_EXISTS: '這台機器已有生命週期，請從上方選取。', SESSION_REQUIRED: '連線已失效，請重新連線。', CLOCK_UNCERTAIN: '平台時間需要確認，已停止操作。', STORAGE_UNAVAILABLE: '紀錄無法保存，已停止操作。', PLAN_CHANGED: '計畫或機器狀態已改變，請重新讀取後確認。' } as Record<string, string>)[raw] ?? raw
}
function setSelection(view: LifecycleView) {
  selected.value = view; selectedId.value = view.id; showCreate.value = false
  const url = new URL(window.location.href); url.searchParams.set('lifecycle', view.id)
  window.history.replaceState({}, '', url)
}
async function readAll() {
  const [d, r, l] = await Promise.all([offlineApi.dashboard(), offlineApi.recipes(), request<LifecycleList>('/lifecycles')])
  dashboard.value = d; recipes.value = r; list.value = l
  if (!nodeId.value) nodeId.value = d.nodes[0]?.id ?? ''
  if (!recipeId.value || !usableRecipes.value.some(v => v.id === recipeId.value)) recipeId.value = usableRecipes.value[0]?.id ?? ''
  if (selectedId.value) {
    try { setSelection(await request<LifecycleView>('/lifecycles/' + encodeURIComponent(selectedId.value))) }
    catch (e) {
      if (!(e instanceof Error) || e.message !== 'NOT_FOUND') throw e
      selectedId.value = ''; selected.value = null
      const url = new URL(window.location.href); url.searchParams.delete('lifecycle'); window.history.replaceState({}, '', url)
      error.value = '這個流程已不存在，已返回流程列表；請重新選擇。'
    }
  }
}
async function connect() {
  if (busy.value) return
  busy.value = true; error.value = ''
  try { await offlineApi.connect(); connected.value = true; await readAll(); uncertain.value = false }
  catch (e) { connected.value = false; error.value = message(e) }
  finally { busy.value = false }
}
async function selectLifecycle() {
  if (busy.value || !selectedId.value) return
  busy.value = true; error.value = ''
  try { setSelection(await request<LifecycleView>('/lifecycles/' + encodeURIComponent(selectedId.value))) }
  catch (e) { error.value = message(e); uncertain.value = true }
  finally { busy.value = false }
}
async function create() {
  if (!operator.value || !nodeId.value || !recipeId.value || !title.value.trim()) return
  busy.value = true; error.value = ''
  try {
    const key = 'lifecycle-' + Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('')
    setSelection(await request<LifecycleView>('/lifecycles', { title: title.value.trim(), node_id: nodeId.value, recipe_id: recipeId.value }, key))
    await readAll()
  } catch (e) { error.value = message(e); uncertain.value = true }
  finally { busy.value = false }
}
async function act(action: 'prepare' | 'approve' | 'run' | 'next-cycle' | 'refresh-inventory') {
  const view = selected.value
  if (!view || blocked.value) return
  const allowed = action === 'approve' ? approver.value && view.can_approve : operator.value && (action === 'prepare' ? view.can_prepare : action === 'run' ? view.can_run : action === 'refresh-inventory' ? view.can_refresh_inventory === true : view.can_next_cycle)
  if (!allowed) return
  if (action === 'next-cycle' && !window.confirm('開始新一輪生命週期？本輪紀錄會保留，新的流程需重新準備與核准。')) return
  busy.value = true; error.value = ''
  try {
    setSelection(await request<LifecycleView>('/lifecycles/' + encodeURIComponent(view.id) + '/' + action, action === 'next-cycle' ? { expected_cycle: view.cycle } : {}))
    await readAll()
  } catch (e) { error.value = message(e); uncertain.value = true }
  finally { busy.value = false }
}
onMounted(() => {
  selectedId.value = new URLSearchParams(window.location.search).get('lifecycle') ?? ''
  void connect()
})
</script>

<template>
  <main class="lifecycle-center">
    <header class="page-heading">
      <div><h1>機器生命週期</h1><p>從入庫到部署、交付與回收，在同一個流程接續操作。</p></div>
      <div class="toolbar"><label>操作角色 <select v-model="offlineActor" :disabled="busy"><option value="operator">操作人員</option><option value="approver">核准人員</option><option value="viewer">檢視人員</option></select></label><button :disabled="busy" @click="connect">{{ busy ? '讀取／處理中…' : '重新連線與讀取' }}</button></div>
    </header>
    <div v-if="error" class="notice error" role="alert"><strong>本次操作未完成</strong><p>{{ error }}</p><p>不會自動重送。請按「重新連線與讀取」確認最新狀態，再決定下一步。</p></div>
    <div v-if="list?.runtime?.blocked || selected?.runtime.blocked" class="notice error">平台暫停操作：{{ selected?.runtime.reason || list?.runtime?.reason }}。既有紀錄仍保留。</div>
    <div v-if="selected?.blocked_reason" class="notice error">目前流程需要處理：{{ message(new Error(selected.blocked_reason)) }}</div>
    <section class="panel selection">
      <div class="toolbar"><router-link to="/recipes">管理部署配方</router-link><router-link to="/deployments">登記機器</router-link></div>
      <label>目前流程 <select v-model="selectedId" :disabled="busy || !connected" @change="selectLifecycle"><option value="" disabled>選擇生命週期</option><option v-for="item in list?.items" :key="item.id" :value="item.id">{{ item.node_name }} · {{ item.title }} · 第 {{ item.cycle }} 輪</option></select></label>
      <button :disabled="!operator" @click="showCreate = !showCreate">{{ showCreate ? '返回目前流程' : '建立生命週期' }}</button>
    </section>
    <form v-if="showCreate || (connected && !list?.items.length)" class="panel create-form" @submit.prevent="create">
      <h2>選擇機器與部署配方</h2><p>使用已入庫的機器，以及已發布的配方建立流程；建立後不會自動執行。</p>
      <div class="form-grid"><label>流程名稱 <input aria-label="流程名稱" v-model="title" maxlength="80" placeholder="例如：研發環境第一輪部署" :disabled="busy"></label><label>機器 <select aria-label="機器" v-model="nodeId" :disabled="busy"><option v-for="node in dashboard?.nodes" :key="node.id" :value="node.id">{{ node.name }}</option></select></label><label>部署配方 <select aria-label="部署配方" v-model="recipeId" :disabled="busy"><option value="" disabled>選擇配方</option><option v-for="recipe in usableRecipes" :key="recipe.id" :value="recipe.id">{{ recipe.name }} · v{{ recipe.version }}</option></select></label></div>
      <p v-if="!usableRecipes.length">目前沒有可用配方，請先至配方中心發布配方。</p><button class="primary" :disabled="!operator || !nodeId || !recipeId || !title.trim()">建立流程</button>
    </form>
    <section v-if="previewNode" class="panel asset-summary" aria-label="機器資訊預覽"><div><span class="eyebrow">目前機器</span><h2>{{ previewNode.name }}</h2></div><dl><div><dt>管理狀態</dt><dd>{{ previewNode.provision }}</dd></div><div><dt>電源</dt><dd>{{ previewNode.power }}</dd></div><div><dt>磁碟盤點</dt><dd>{{ previewNode.inventory ? previewNode.inventory.disk_ids.length + ' 顆 · ' + previewNode.inventory.collected_at : '尚未採集' }}</dd></div><div><dt>OS 儲存配置</dt><dd>{{ previewNode.raid ? previewNode.raid.layout + ' · ' + previewNode.raid.sync : '尚未建立' }}</dd></div></dl></section>
    <template v-if="selected && !showCreate">
      <section class="panel" v-if="selected.node.write_completed || selected.node.checks?.length">
        <h2>部署與交付狀態</h2>
        <p>作業系統：{{ selected.node.write_completed ? '已寫入' : '尚未寫入' }} · 電源：{{ selected.node.power === 'on' ? '已開機' : '已關機' }} · RAID：{{ selected.node.raid?.sync === 'completed' ? '同步完成' : selected.node.raid ? '尚未同步完成' : '尚未建立' }}</p>
        <p>交付驗收：{{ selected.node.workload_ready ? '本輪檢查通過' : '尚未通過，不等同於開機成功' }}</p>
        <details v-if="selected.node.checks?.length"><summary>查看驗收項目</summary>
          <ul><li v-for="check in selected.node.checks" :key="check.check_id">{{ check.check_id }} {{ check.label }}：{{ check.result === 'pass' ? '通過' : check.result === 'fail' ? '未通過' : '待確認' }}{{ check.reason_code ? '（' + check.reason_code + '）' : '' }}</li></ul>
        </details>
      </section>
      <section class="panel" v-if="currentOperation || selected.can_refresh_inventory">
        <h2 v-if="currentOperation">本次工作：{{ currentOperation }}</h2>
        <p>一個階段可能包含數個工作；每個工作分別準備、核准與執行，不會自動接續下一個工作。</p>
        <button v-if="selected.can_refresh_inventory" :disabled="!operator" @click="act('refresh-inventory')">重新盤點磁碟（先準備計畫）</button>
      </section>
      <section class="panel progress-heading"><div><h2>{{ selected.title }}</h2><p>第 {{ selected.cycle }} 輪 · {{ completed }}/8 階段完成 · {{ stateText(selected.state) }}</p></div><button v-if="selected.can_next_cycle" class="primary" :disabled="!operator" @click="act('next-cycle')">開始新一輪生命週期</button></section>
      <section class="stage-grid" aria-label="生命週期八階段">
        <article v-for="(stage, index) in selected.stages" :key="stage.id" class="stage-card" :class="{ current: stage.id === selected.current_stage, completed: stage.state === 'completed' }">
          <div class="stage-title"><h3><span>{{ index + 1 }}</span>{{ stage.label }}</h3><small>{{ stateText(stage.state) }}</small></div>
          <p>{{ stage.description }}</p>
          <div v-if="stage.id === selected.current_stage" class="current-actions">
            <strong>下一步：{{ currentOperation || stageActions[stage.id] || stage.label }}</strong>
            <p v-if="selected.can_approve">計畫已準備，請切換核准人員檢查後核准。</p>
            <p v-else-if="selected.can_run">{{ selected.current_job ? '此工作尚未完成，繼續推進目前工作。' : '計畫已核准，可由操作人員執行。' }}</p>
            <p v-else-if="selected.can_prepare">先準備本階段計畫，確認內容後再由核准人員核准。</p>
            <p v-else>目前無法進行新操作，請查看工作紀錄與最新狀態。</p>
            <button v-if="selected.can_prepare" class="primary" :disabled="!operator" @click="act('prepare')">準備本階段計畫</button>
            <button v-if="selected.can_approve" class="primary" :disabled="!approver" @click="act('approve')">核准本階段計畫</button>
            <button v-if="selected.can_run" class="primary" :disabled="!operator" @click="act('run')">{{ selected.current_job ? '繼續目前工作' : currentOperation || stageActions[stage.id] || '執行本階段' }}</button>
          </div>
        </article>
      </section>
      <section class="panel"><h2>目前工作與計畫</h2><p v-if="!selected.current_plan && !selected.current_job">尚未準備工作。請從目前階段開始。</p><details v-if="selected.current_plan"><summary>查看凍結計畫</summary><pre>{{ json(selected.current_plan) }}</pre></details><details v-if="selected.current_approval"><summary>查看核准紀錄</summary><pre>{{ json(selected.current_approval) }}</pre></details><details v-if="selected.current_job" open><summary>目前工作紀錄</summary><pre>{{ json(selected.current_job) }}</pre></details><p class="subtle">每次按鈕只送出一次操作；重新整理頁面只讀取紀錄，不會重新執行。</p></section>
      <section class="panel"><h2>歷輪紀錄</h2><p v-if="!selected.history?.length">尚無歷輪紀錄。</p><details v-for="(entry, index) in selected.history" :key="index"><summary>{{ historyLabel(entry, index) }}</summary><pre>{{ json(entry) }}</pre></details></section>
    </template>
    <p v-else-if="connected && !showCreate && list?.items.length" class="empty">選取一個流程，查看機器與下一步操作。</p>
  </main>
</template>

<style scoped>
.lifecycle-center{max-width:1440px;margin:auto;padding:24px;color:#1c3550}.page-heading,.toolbar,.selection,.progress-heading,.stage-title{display:flex;align-items:center;justify-content:space-between;gap:16px}.page-heading{align-items:flex-start;margin-bottom:20px}h1{margin:0;font-size:28px}h2{font-size:19px;margin:0 0 10px}h3{font-size:16px;margin:0}p{line-height:1.65;margin:8px 0 14px}.page-heading p,.subtle,.eyebrow{color:#61768d}.toolbar{flex-wrap:wrap;justify-content:flex-end}.panel,.stage-card{background:#fff;border:1px solid #d8e3ee;border-radius:12px;padding:22px;margin-bottom:18px}.selection label{flex:1;max-width:740px}label{display:flex;flex-direction:column;gap:7px;font-size:14px}input,select,button{font:inherit;border-radius:7px;border:1px solid #c6d5e3;padding:10px 12px;min-height:42px}input,select{color:#1c3550;background:#fff;max-width:100%;min-width:0}button{cursor:pointer;background:#fff;color:#205b69;white-space:normal}button.primary{background:#107b7c;color:#fff;border-color:#107b7c}button:disabled{cursor:not-allowed;opacity:.45}.form-grid{display:grid;grid-template-columns:1.2fr 1fr 1fr;gap:18px;margin:18px 0}.asset-summary{display:flex;gap:30px;align-items:center;background:#f4fafc}.asset-summary dl{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:18px;flex:1;margin:0}.asset-summary dt{color:#61768d;font-size:13px}.asset-summary dd{margin:6px 0 0;overflow-wrap:anywhere}.stage-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:16px}.stage-card{margin:0;display:flex;flex-direction:column}.stage-card.current{border:2px solid #168384;background:#f5fbfb}.stage-card.completed{background:#f7fafb}.stage-title{gap:8px;align-items:flex-start}.stage-title h3{display:flex;align-items:center;gap:8px}.stage-title h3 span{display:inline-grid;place-items:center;background:#e7edf4;border-radius:50%;width:26px;height:26px;flex-shrink:0}.stage-title small{font-size:12px;white-space:nowrap;color:#61768d}.completed .stage-title small{color:#258453}.current-actions{border-top:1px solid #d9e9e9;padding-top:16px;margin-top:auto}.current-actions p{font-size:14px}.current-actions button{width:100%}.notice{padding:18px;border-radius:9px;margin:15px 0}.notice.error{background:#fff3ee;border:1px solid #e7b29d;color:#8e372c}.notice p{margin-bottom:0}details{margin:12px 0;border:1px solid #e0e7ee;padding:12px;border-radius:7px}summary{cursor:pointer;font-weight:600}pre{overflow:auto;max-height:420px;padding:15px;background:#f2f5f8;font-size:12px;line-height:1.6;white-space:pre-wrap;overflow-wrap:anywhere}.empty{text-align:center;padding:32px}.progress-heading{margin-top:18px}.eyebrow{font-size:12px}button:focus-visible,input:focus-visible,select:focus-visible,summary:focus-visible{outline:3px solid #74bfc4;outline-offset:3px}@media(max-width:1050px){.stage-grid{grid-template-columns:repeat(2,minmax(0,1fr))}.asset-summary dl{grid-template-columns:repeat(2,minmax(0,1fr))}.page-heading{flex-direction:column}.form-grid{grid-template-columns:1fr}}@media(max-width:650px){.lifecycle-center{padding:14px}.stage-grid{grid-template-columns:1fr}.selection,.asset-summary,.progress-heading{align-items:stretch;flex-direction:column}.toolbar{justify-content:flex-start}.asset-summary dl{grid-template-columns:1fr 1fr}.panel,.stage-card{padding:17px}}
</style>
