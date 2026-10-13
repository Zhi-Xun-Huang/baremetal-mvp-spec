import { computed, ref } from 'vue'
import type { Scenario, Dataset } from '../domain/models'
import { createProvider } from '../data/provider'
export const scenario = ref<Scenario>('normal')
export const dataset = ref<Dataset>('synthetic')
export const provider = computed(() => createProvider(scenario.value, undefined, dataset.value))
