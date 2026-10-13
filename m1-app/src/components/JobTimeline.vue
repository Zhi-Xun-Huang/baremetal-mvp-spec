<script setup lang="ts">
import type { DeepReadonly, StepView, EventView } from '../domain/models'
import { formatTime } from '../domain/format'
defineProps<{ steps: readonly DeepReadonly<StepView>[]; events: readonly DeepReadonly<EventView>[] }>()
</script>
<template>
  <el-timeline>
    <el-timeline-item v-for="(step, index) in steps" :key="index" :timestamp="step.elapsed_seconds + 's elapsed'">
      <strong>{{ step.name }}</strong><p>{{ step.result }}</p>
      <p>{{ step.measured_percent === null ? '進度 unknown；沒有總體百分比' : '當次量測 ' + step.measured_percent + '%' }}</p>
    </el-timeline-item>
  </el-timeline>
  <section v-for="event in events" :key="event.event_id" class="panel" style="padding: 16px">
    <strong>event_seq {{ event.event_seq }}</strong>
    <p>來源觀察：{{ formatTime(event.source_observed_at) }}</p><p>接收：{{ formatTime(event.received_at_utc) }}</p>
    <pre style="white-space: pre-wrap; overflow-wrap: anywhere">{{ event.message }}</pre>
  </section>
</template>
