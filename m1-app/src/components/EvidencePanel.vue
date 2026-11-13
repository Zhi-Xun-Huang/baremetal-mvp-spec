<script setup lang="ts">
import { ref } from 'vue'
import type { DeepReadonly, EvidenceView } from '../domain/models'
import { formatTime } from '../domain/format'
withDefaults(defineProps<{ items: readonly DeepReadonly<EvidenceView>[]; synthetic?: boolean }>(), { synthetic: true })
const open = ref(false)
</script>
<template>
  <el-button @click="open = true">檢視證據摘要</el-button>
  <el-drawer v-model="open" title="證據／來源摘要" destroy-on-close>
    <section v-for="item in items" :key="item.ref" class="panel" style="padding: 16px">
      <strong>{{ item.resolved ? '內容已解析' : '未解析／證據缺失' }}</strong>
      <p>{{ item.summary }}</p><code>{{ item.ref }}</code>
      <p>關聯：{{ item.owner_ref }} · 來源：{{ item.source }}</p>
      <p>觀察：{{ formatTime(item.source_observed_at) }}</p><p>接收：{{ formatTime(item.received_at_utc) }}</p>
    </section>
  </el-drawer>
</template>
