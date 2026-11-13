<script setup lang="ts">
import { scenario } from '../app/context'
defineProps<{ title: string; slice: string }>()
</script>
<template>
  <div class="page-heading"><div><div class="eyebrow">FOUNDATION ROUTE</div><h1>{{ title }}</h1></div><el-tag type="info">{{ slice }}</el-tag></div>
  <el-alert v-if="scenario === 'denied' || scenario === 'scope-unknown'" title="無法確認讀取範圍；不提供明細。" type="warning" :closable="false" />
  <el-empty v-else description="此功能尚未提供。" />
  <router-link :to="{ path: '/machines', query: $route.query }">返回機器列表</router-link>
</template>
