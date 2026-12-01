import { computed, onBeforeUnmount, ref } from 'vue'

export function usePlanCountdown(expiresAt: () => string | null | undefined) {
  const nowMs = ref(Date.now())
  let countdownTimer: ReturnType<typeof setInterval> | null = null

  function stopCountdown() {
    if (countdownTimer !== null) {
      clearInterval(countdownTimer)
      countdownTimer = null
    }
  }

  function startCountdown() {
    stopCountdown()
    nowMs.value = Date.now()
    countdownTimer = setInterval(() => {
      nowMs.value = Date.now()
    }, 1000)
  }

  const remainingSeconds = computed(() => {
    const raw = expiresAt()
    if (!raw) return 0
    const expires = Date.parse(raw)
    if (!Number.isFinite(expires)) return 0
    return Math.max(0, Math.ceil((expires - nowMs.value) / 1000))
  })

  const planExpired = computed(() => Boolean(expiresAt() && remainingSeconds.value <= 0))

  onBeforeUnmount(() => {
    stopCountdown()
  })

  return {
    nowMs,
    remainingSeconds,
    planExpired,
    startCountdown,
    stopCountdown,
  }
}
