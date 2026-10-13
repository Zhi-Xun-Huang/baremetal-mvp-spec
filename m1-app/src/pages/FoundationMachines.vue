<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { provider } from '../app/context'
import { dimensions } from '../domain/models'
import type { AssetView, Page, Result } from '../domain/models'
import ObservationCell from '../components/ObservationCell.vue'
const route = useRoute()
const router = useRouter()
const result = ref<Result<Page<AssetView>> | null>(null)
const location = typeof route.query.location === 'string' ? route.query.location : ''
const labels = { asset_status: '資產', provision_state: '佈建', power_observation: '電源', job_state: '任務', readiness: '就緒度', health: '健康' }
onMounted(async () => { result.value = await provider.value.listAssets({ location }) })
function updateLocation(value: string) { void router.replace({ path: '/machines', query: value ? { location: value } : {} }) }
</script>
<template>
  <div class="page-heading"><div><div class="eyebrow">ASSET OBSERVATIONS</div><h1>機器資產</h1><p>分開查看各來源的觀察，不以單一狀態推定就緒。</p></div><el-tag type="info">Foundation · A</el-tag></div>
  <el-alert title="這是 foundation 可視預覽，不是完成的 S-01。詳情、目錄與歷史任務頁仍待 B／C 切片。" type="info" :closable="false" />
  <div class="panel">
    <div class="panel-toolbar"><strong>合成資產列表</strong><el-select :model-value="location" placeholder="全部位置" aria-label="位置篩選" style="width: 210px" @update:model-value="updateLocation"><el-option label="全部位置" value="" /><el-option label="LAB-A" value="LAB-A" /><el-option label="LAB-B" value="LAB-B" /></el-select></div>
    <p style="padding: 0 20px">較窄視窗可橫向捲動表格，查看完整六維觀察。</p>
    <div v-if="!result" role="status" class="state-message">載入合成資料中…</div>
    <el-alert v-else-if="!result.ok" data-testid="read-error" :title="result.message" type="warning" :closable="false" />
    <el-empty v-else-if="result.data.items.length === 0" description="沒有合成資料" />
    <el-table v-else :data="[...result.data.items]" stripe aria-label="六維合成機器列表" data-testid="machine-table">
      <el-table-column label="機器／位置" min-width="230"><template #default="{ row }"><router-link :to="{ path: '/machines/' + row.asset_id, query: route.query }">{{ row.name }}</router-link><small class="block">{{ row.asset_id }} → {{ row.node_id }}</small><small class="block">{{ row.location }} · {{ row.arch }}</small><small class="block">{{ row.sku }} · maintenance={{ row.maintenance }}</small></template></el-table-column>
      <el-table-column v-for="dimension in dimensions" :key="dimension" :label="labels[dimension]" min-width="155"><template #default="{ row }"><ObservationCell :value="row.states[dimension]" /></template></el-table-column>
    </el-table>
  </div>
</template>
