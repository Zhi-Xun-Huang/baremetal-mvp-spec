<script setup lang="ts">
import zhTw from 'element-plus/es/locale/lang/zh-tw'
import { computed, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { scenarios } from '../domain/models'
import { scenario, dataset } from './context'
const route = useRoute()
const router = useRouter()
const offlineMode = computed(() => route.path === '/offline')
watch(() => route.query.dataset, value => { dataset.value = value === 'snapshot' ? 'snapshot' : 'synthetic' }, { immediate: true })
function switchDataset(value: string) {
  dataset.value = value === 'snapshot' ? 'snapshot' : 'synthetic'
  scenario.value = 'normal'
  void router.push({ path: '/machines', query: dataset.value === 'snapshot' ? { dataset: 'snapshot' } : {} })
}
</script>
<template>
  <el-config-provider :locale="zhTw">
    <div class="shell">
      <aside class="rail">
        <div class="brand"><span class="brand-symbol">A</span><div>AIDC<span class="brand-sub">裸機工作台</span></div></div>
        <div class="rail-label">{{ offlineMode ? 'OFFLINE SIMULATOR' : 'READ-ONLY WORKSPACE' }}</div>
        <nav aria-label="主要導覽">
          <router-link :to="{ path: '/machines', query: dataset === 'snapshot' ? { dataset: 'snapshot' } : {} }">▦　機器資產</router-link>
          <router-link :to="{ path: '/catalog', query: dataset === 'snapshot' ? { dataset: 'snapshot' } : {} }">◫　映像與範本</router-link>
          <router-link to="/offline">▷　離線流程工作台</router-link>
        </nav>
        <div class="rail-foot"><span class="dot"></span> 本地限定<br><small>{{ offlineMode ? '本地模擬 / SQLite' : '唯讀展示 / ' + dataset }}<br>不接入任何實機</small></div>
      </aside>
      <div class="workspace">
        <header class="topbar"><span>平台 / {{ offlineMode ? '離線 simulator' : 'M1 mock UI' }}</span><span class="environment">LOCAL · {{ offlineMode ? 'OFFLINE SIMULATOR' : dataset === 'snapshot' ? 'HISTORICAL SNAPSHOT' : 'SYNTHETIC' }}</span></header>
        <div class="mock-banner" role="status">{{ offlineMode ? '離線模擬 · 只改本地 SQLite；無實機 adapter、憑證或真正 SSO；合成結果不是硬體資格／正式 M1–M3 驗收' : dataset === 'snapshot' ? '本地匯入快照 · aidchulk03：2026-09-30 OS／2026-10-07 BMC；映像：2026-10-07；不是今天的狀態、未接入後端；不授權操作' : 'Mock／合成資料 · 僅展示讀取，未接入後端；不是正式 M1 驗收' }}</div>
        <div v-if="!offlineMode" class="scenario-bar">
          <label>資料集
            <select :value="dataset" data-testid="dataset-select" aria-label="資料集" @change="switchDataset(($event.target as HTMLSelectElement).value)">
              <option value="synthetic">合成資料</option>
              <option value="snapshot">本地匯入快照（aidchulk03／映像）</option>
            </select>
          </label>
          <div><strong>展示情境</strong><small>不是使用者／權限登入，也不觸發任何操作</small></div>
          <el-select v-model="scenario" :disabled="dataset === 'snapshot'" aria-label="展示情境" data-testid="scenario-select" style="width: 210px">
            <el-option v-for="item in scenarios" :key="item" :value="item" :label="item" />
          </el-select>
        </div>
        <main><router-view :key="route.fullPath + scenario + dataset" /></main>
        <footer>{{ offlineMode ? '模擬目標與歷史快照分離；每階段獨立 plan／approval／job；未知不重送，沒有解除未知 fence 的按鈕' : dataset === 'snapshot' ? '歷史快照／欄位最小化擷取；未知欄位不補造；真實資料已包含在本地 bundle，不得沿用合成資料外送授權' : '合成參考時鐘：2026-10-13 10:00 Asia/Taipei · 四畫面唯讀 mock，不是正式 M1' }}</footer>
      </div>
    </div>
  </el-config-provider>
</template>
