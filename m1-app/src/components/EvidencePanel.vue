<script setup lang="ts">
import { ref } from 'vue'
import type { DeepReadonly, EvidenceView } from '../domain/models'
import { formatTime } from '../domain/format'
withDefaults(defineProps<{ items: readonly DeepReadonly<EvidenceView>[]; synthetic?: boolean }>(), { synthetic: true })
const open = ref(false)
</script>
<template>
  <el-button @click="open = true">{{ synthetic ? '檢視合成證據摘要' : '檢視歷史來源摘要' }}</el-button>
  <el-drawer v-model="open" :title="synthetic ? '合成證據／來源摘要' : '歷史匯入／來源摘要'" destroy-on-close>
    <p>{{ synthetic ? '只有本地合成投影，不是 audit API 或可信 artifact 服務。' : '只有本地歷史報告欄位擷取，未重新驗證 artifact，亦非即時 audit API。' }}</p>
    <section v-for="item in items" :key="item.ref" class="panel" style="padding: 16px">
      <strong>{{ item.resolved ? '合成內容可展示' : '未解析／證據缺失' }}</strong>
      <p>{{ item.summary }}</p><code>{{ item.ref }}</code>
      <p>關聯：{{ item.owner_ref }} · 來源：{{ item.source }}</p>
      <p>觀察：{{ formatTime(item.source_observed_at) }}</p><p>接收：{{ formatTime(item.received_at_utc) }}</p>
    </section>
  </el-drawer>
</template>
