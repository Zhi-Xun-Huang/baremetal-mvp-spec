<script setup lang="ts">
import type { Observation } from '../domain/models'
import { freshness, formatTime } from '../domain/format'
defineProps<{ value: Observation }>()
</script>
<template>
  <div class="observation">
    <code>raw: {{ value.raw ?? 'unknown' }}</code>
    <small>normalized: {{ value.normalized ?? 'unknown' }}</small>
    <span class="freshness" :class="freshness(value)">{{ freshness(value) }}</span>
    <small>{{ value.source }}</small>
    <small>{{ formatTime(value.source_observed_at) }}</small>
    <small>observed UTC: {{ value.source_observed_at ?? 'unknown' }}</small>
    <small>received: {{ formatTime(value.received_at_utc) }}</small>
  </div>
</template>
