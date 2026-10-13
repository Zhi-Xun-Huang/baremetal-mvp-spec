<script setup lang="ts">
import type { DeepReadonly, FieldView } from '../domain/models'
import ObservationCell from './ObservationCell.vue'
defineProps<{ fields: readonly DeepReadonly<FieldView>[] }>()
</script>
<template>
  <section v-for="field in fields" :key="field.label" class="panel" style="padding: 16px">
    <strong>{{ field.label }}</strong><ObservationCell :value="field.observation" />
    <small>received_at_utc: {{ field.observation.received_at_utc }}</small>
  </section>
</template>
