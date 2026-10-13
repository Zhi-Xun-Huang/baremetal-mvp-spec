<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { provider, dataset } from '../app/context'
import { dimensions } from '../domain/models'
import type { AssetView, Page, Result, ListQuery } from '../domain/models'
import ObservationCell from '../components/ObservationCell.vue'

const route = useRoute()
const router = useRouter()
// Capture the provider for this mount so every call in this load() shares one scenario snapshot.
const activeProvider = provider.value
const result = ref<Result<Page<AssetView>> | null>(null)

const labels = { asset_status: '資產', provision_state: '佈建', power_observation: '電源', job_state: '任務', readiness: '就緒度', health: '健康' }

const location = ref(typeof route.query.location === 'string' ? route.query.location : '')
const stateFilter = ref(typeof route.query.state === 'string' ? route.query.state : '')
const attentionOnly = ref(route.query.attention === '1')

function currentAfter(): string | null {
  return typeof route.query.after === 'string' ? route.query.after : null
}
function trailArray(): string[] {
  return typeof route.query.trail === 'string' && route.query.trail.length > 0 ? route.query.trail.split(',') : []
}
function baseQuery(includeStateDraft = false): Record<string, string> {
  const query: Record<string, string> = {}
  if (dataset.value === 'snapshot') query.dataset = 'snapshot'
  if (location.value) query.location = location.value
  const appliedState = typeof route.query.state === 'string' ? route.query.state : ''
  const state = includeStateDraft ? stateFilter.value : appliedState
  if (state) query.state = state
  if (attentionOnly.value) query.attention = '1'
  return query
}
function applyFilters() {
  void router.replace({ path: '/machines', query: baseQuery() })
}
function applyState() { void router.replace({ path: '/machines', query: baseQuery(true) }) }
function appliedQuery(): Record<string, string> {
  const query: Record<string, string> = {}
  for (const key of ['dataset', 'location', 'state', 'attention']) {
    const value = route.query[key]
    if (typeof value === 'string' && value) query[key] = value
  }
  return query
}
function updateLocation(value: string) { location.value = value; applyFilters() }
function updateState(value: string) { stateFilter.value = value }
function updateAttention(value: string | number | boolean) { attentionOnly.value = Boolean(value); applyFilters() }
function goFirstPage() { void router.replace({ path: '/machines', query: appliedQuery() }) }
function goNextPage() {
  const nextAfter = result.value?.ok ? result.value.data.next_after : null
  if (!nextAfter) return
  const trail = trailArray()
  trail.push(currentAfter() ?? 'FIRST')
  void router.replace({ path: '/machines', query: { ...appliedQuery(), after: nextAfter, trail: trail.join(',') } })
}
function goPrevPage() {
  const trail = trailArray()
  if (trail.length === 0) return
  const previous = trail.pop() ?? ''
  const query: Record<string, string> = { ...appliedQuery() }
  if (previous && previous !== 'FIRST') query.after = previous
  if (trail.length) query.trail = trail.join(',')
  void router.replace({ path: '/machines', query })
}

onMounted(async () => {
  const query: ListQuery = {
    limit: 2,
    location: location.value || undefined,
    state: stateFilter.value || undefined,
    needsAttention: attentionOnly.value || undefined,
    after: currentAfter(),
  }
  result.value = await activeProvider.listAssets(query)
})
</script>
<template>
  <div class="page-heading">
    <div><div class="eyebrow">ASSET OBSERVATIONS</div><h1>機器列表</h1><p>分開查看各來源的觀察，不以單一狀態推定就緒；篩選與分頁會保留在網址查詢字串中。</p></div>
    <el-tag type="info">B · S-01</el-tag>
  </div>
  <el-alert :title="dataset === 'snapshot' ? '歷史匯入：asset_id 是本地展示 ID，不是權威資產 ID；Ironic node UUID 來自既有紀錄。未讀取目前實機狀態。' : '這是 M1 mock UI 的 S-01 機器列表；資料為本地合成投影，不是真實資產或後端讀取。'" type="info" :closable="false" />
  <div class="panel">
    <div class="panel-toolbar">
      <strong>{{ dataset === 'snapshot' ? '本地匯入資產快照' : '合成資產列表' }}</strong>
      <el-select
        :model-value="location"
        placeholder="全部位置"
        aria-label="位置篩選"
        data-testid="location-filter"
        style="width: 200px"
        @update:model-value="updateLocation"
      >
        <el-option label="全部位置" value="" />
        <el-option v-if="dataset === 'synthetic'" label="LAB-A" value="LAB-A" />
        <el-option v-if="dataset === 'synthetic'" label="LAB-B" value="LAB-B" />
        <el-option v-if="dataset === 'snapshot'" label="位置未知" value="unknown" />
      </el-select>
      <el-input
        :model-value="stateFilter"
        placeholder="原狀態（如 failed；Enter 套用）"
        aria-label="原狀態篩選"
        data-testid="state-filter"
        style="width: 220px"
        clearable
        @update:model-value="updateState"
        @keyup.enter="applyState"
        @clear="stateFilter = ''; applyState()"
      />
      <el-checkbox
        :model-value="attentionOnly"
        aria-label="需處理篩選"
        data-testid="attention-filter"
        @update:model-value="updateAttention"
      >
        僅顯示需處理
      </el-checkbox>
    </div>
    <p style="padding: 0 20px">較窄視窗（例如 1024×768）可橫向捲動表格查看完整六維觀察；位置／原狀態／需處理篩選會保留在查詢字串中，返回列表時沿用。</p>

    <div v-if="!result" role="status" class="state-message">載入合成資料中…</div>

    <template v-else-if="!result.ok">
      <el-alert
        data-testid="read-error"
        :title="result.message"
        :type="result.kind === 'read-error' ? 'error' : 'warning'"
        :closable="false"
      />
      <p v-if="result.kind === 'invalid-cursor'">
        <el-button @click="goFirstPage">回到第一頁</el-button>
      </p>
    </template>

    <el-empty v-else-if="result.data.items.length === 0" description="沒有符合篩選條件的合成資產（或此情境刻意回傳空清單）" />

    <template v-else>
      <el-table :data="[...result.data.items]" stripe aria-label="六維合成機器列表" data-testid="machine-table">
        <el-table-column label="機器／位置" min-width="230">
          <template #default="{ row }">
            <router-link :to="{ path: '/machines/' + row.asset_id, query: route.query }">{{ row.name }}</router-link>
            <small class="block">{{ row.asset_id }} → {{ row.node_id }}</small>
            <small class="block">{{ row.location }} · {{ row.arch }}</small>
            <small class="block">{{ row.sku }} · maintenance={{ row.maintenance ?? 'unknown' }}</small>
          </template>
        </el-table-column>
        <el-table-column v-for="dimension in dimensions" :key="dimension" :label="labels[dimension]" min-width="155">
          <template #default="{ row }"><ObservationCell :value="row.states[dimension]" /></template>
        </el-table-column>
        <el-table-column label="需處理" min-width="110">
          <template #default="{ row }">
            <el-tag :type="row.needsAttention ? 'warning' : 'success'">{{ row.needsAttention ? '需處理' : '無需處理' }}</el-tag>
          </template>
        </el-table-column>
      </el-table>
      <div class="panel-toolbar">
        <el-button :disabled="trailArray().length === 0" @click="goPrevPage">上一頁</el-button>
        <el-button :disabled="!result.data.next_after" @click="goNextPage">下一頁</el-button>
        <small>{{ dataset === 'snapshot' ? '單頁上限 2 筆；目前匯入 1 台歷史快照。' : '單頁合成上限 2 筆；本版資料總數固定為 3 台合成機器。' }}</small>
      </div>
    </template>
  </div>
</template>
