<script setup lang="ts">
import { scenario } from '../app/context'
defineProps<{ title: string; slice: string }>()
</script>
<template>
  <div class="page-heading"><div><div class="eyebrow">FOUNDATION ROUTE</div><h1>{{ title }}</h1></div><el-tag type="info">{{ slice }}</el-tag></div>
  <el-alert v-if="scenario === 'denied' || scenario === 'scope-unknown'" title="無法確認讀取範圍；不提供明細。（模擬，非正式 RBAC）" type="warning" :closable="false" />
  <el-empty v-else description="此畫面尚未實作；目前只驗證路由骨架。" />
  <router-link :to="{ path: '/machines', query: $route.query }">返回機器列表</router-link>
</template>
