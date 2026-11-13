<script setup lang="ts">
import { ref } from 'vue'
import { tr } from '../i18n'

const emit = defineEmits<{
  (e: 'logged-in'): void
}>()

const username = ref('')
const password = ref('')
const loading = ref(false)
const error = ref('')

async function onSubmit() {
  if (loading.value) return
  const user = username.value.trim()
  const pass = password.value
  if (!user || !pass) {
    error.value = tr('請輸入本機帳號與密碼')
    return
  }
  loading.value = true
  error.value = ''
  try {
    const res = await fetch('/demo-api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: user, password: pass }),
    })
    const payload = await res.json().catch(() => ({}))
    if (!res.ok) {
      error.value = tr(payload?.error || '帳號或密碼錯誤')
      return
    }
    password.value = ''
    emit('logged-in')
  } catch {
    error.value = tr('無法連線至驗證服務，請稍後再試')
  } finally {
    loading.value = false
  }
}
</script>

<template>
  <section class="panel-card login-card" data-testid="login-panel">
    <div class="panel-head">
      <h3>{{ tr('登入 AIDC BMaaS') }}</h3>
    </div>
    <p class="login-desc">
      {{ tr('請使用平台本機帳號登入。不開放網頁自助註冊；帳號由管理員透過 CLI 建立。') }}
    </p>
    <el-alert
      v-if="error"
      class="login-alert"
      type="error"
      :closable="false"
      show-icon
      :title="error"
      data-testid="login-error"
    />
    <form class="login-form" @submit.prevent="onSubmit">
      <label class="login-field">
        <span>{{ tr('帳號') }}</span>
        <el-input
          v-model="username"
          data-testid="login-username"
          autocomplete="username"
          :disabled="loading"
          :placeholder="tr('請輸入本機帳號')"
        />
      </label>
      <label class="login-field">
        <span>{{ tr('密碼') }}</span>
        <el-input
          v-model="password"
          type="password"
          show-password
          data-testid="login-password"
          autocomplete="current-password"
          :disabled="loading"
          :placeholder="tr('請輸入密碼')"
        />
      </label>
      <div class="login-actions">
        <el-button
          native-type="submit"
          type="primary"
          data-testid="login-submit"
          :loading="loading"
          :disabled="loading"
        >
          {{ tr('登入') }}
        </el-button>
      </div>
    </form>
  </section>
</template>

<style scoped>
.login-card {
  max-width: 440px;
  margin: 48px auto;
}
.login-desc {
  margin: 0 0 14px;
  font-size: 13px;
  color: var(--muted, #5b6d87);
}
.login-alert {
  margin-bottom: 14px;
}
.login-form {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.login-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: 13.5px;
  font-weight: 600;
}
.login-actions {
  display: flex;
  justify-content: flex-end;
  margin-top: 4px;
}
</style>
