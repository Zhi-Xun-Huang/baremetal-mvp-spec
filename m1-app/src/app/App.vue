<script setup lang="ts">
import zhTw from 'element-plus/es/locale/lang/zh-tw'
import { computed, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { scenarios } from '../domain/models'
import { scenario, dataset } from './context'
const route = useRoute()
const router = useRouter()
const offlineMode = computed(() => ['/offline', '/lifecycles', '/deployments', '/recipes', '/batches', '/evidence'].includes(route.path))
watch(() => route.query.dataset, value => { dataset.value = value === 'snapshot' ? 'snapshot' : 'synthetic' }, { immediate: true })
function switchDataset(value: string) {
  dataset.value = value === 'snapshot' ? 'snapshot' : 'synthetic'
  scenario.value = 'normal'
  void router.push({ path: '/machines', query: dataset.value === 'snapshot' ? { dataset: 'snapshot' } : {} })
}
</script>
<template>
  <el-config-provider :locale="zhTw">
    <div class="shell" :class="{ 'deployment-shell': ['/lifecycles', '/deployments', '/recipes', '/batches', '/evidence'].includes(route.path) }">
      <aside class="rail">
        <div class="brand"><span class="brand-symbol">A</span><div>AIDC<span class="brand-sub">裸機工作台</span></div></div>
        <div class="rail-label">AIDC PLATFORM</div>
        <nav aria-label="主要導覽">
          <router-link to="/lifecycles">↻　生命週期</router-link>
          <router-link to="/deployments">◈　部署中心</router-link>
          <router-link to="/evidence">✓　交付驗收與證據</router-link>
          <router-link to="/batches">▤　批次部署</router-link>
          <router-link to="/recipes">◇　部署配方</router-link>
          <router-link :to="{ path: '/machines', query: dataset === 'snapshot' ? { dataset: 'snapshot' } : {} }">▦　機器資產</router-link>
          <router-link :to="{ path: '/catalog', query: dataset === 'snapshot' ? { dataset: 'snapshot' } : {} }">◫　映像與範本</router-link>
          <router-link to="/offline">▷　流程工作台</router-link>
        </nav>
        <div class="rail-foot"><span class="dot"></span> 裸機管理平台<br><small>資產 · 流程 · 稽核</small></div>
      </aside>
      <div class="workspace">
        <header class="topbar"><span>平台 / {{ route.path === '/lifecycles' ? '機器生命週期' : route.path === '/evidence' ? '交付驗收與證據' : route.path === '/batches' ? '批次部署' : route.path === '/recipes' ? '部署配方' : route.path === '/deployments' ? '部署中心' : offlineMode ? '流程工作台' : '資產管理' }}</span><span class="environment">AIDC</span></header>
        <div v-if="!offlineMode" class="scenario-bar">
          <label>資料集
            <select :value="dataset" data-testid="dataset-select" aria-label="資料集" @change="switchDataset(($event.target as HTMLSelectElement).value)">
              <option value="synthetic">資產目錄</option>
              <option value="snapshot">匯入紀錄（aidchulk03／映像）</option>
            </select>
          </label>
          <div><strong>檢視情境</strong></div>
          <el-select v-model="scenario" :disabled="dataset === 'snapshot'" aria-label="檢視情境" data-testid="scenario-select" style="width: 210px">
            <el-option v-for="item in scenarios" :key="item" :value="item" :label="item" />
          </el-select>
        </div>
        <main><router-view :key="route.fullPath + scenario + dataset" /></main>
        <footer>AIDC · 裸機管理平台</footer>
      </div>
    </div>
  </el-config-provider>
</template>
<style scoped>
@media (max-width: 640px) {
  .deployment-shell { flex-direction: column; }
  .deployment-shell .rail { width: 100%; padding: 12px 16px; }
  .deployment-shell .brand { font-size: 20px; }
  .deployment-shell .rail-label, .deployment-shell .rail-foot { display: none; }
  .deployment-shell nav { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 4px; margin-top: 12px; }
  .deployment-shell nav a { padding: 10px 8px; margin: 0; }
  .deployment-shell main { padding: 16px; }
  .deployment-shell .topbar { height: 48px; padding: 0 16px; }
}
</style>
