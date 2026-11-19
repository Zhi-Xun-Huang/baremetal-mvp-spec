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
const highlights = [
  '全自動部署',
  '批次操作',
  'GPU 跑測',
  'KVM 遠端主控台',
]
</script>

<template>
  <div class="login-shell" data-testid="login-shell">
    <div class="login-stage">
      <section class="login-intro" data-testid="login-intro">
        <div class="login-brand">
          <div class="login-logo" aria-hidden="true">A</div>
          <div>
            <h1 class="login-title">{{ tr('AIDC BMaaS') }}</h1>
            <p class="login-subtitle">{{ tr('裸機即服務平台') }}</p>
          </div>
        </div>
        <p class="login-summary">
          {{ tr('透過網頁管理 GPU 伺服器的完整生命週期——入庫、盤點、擦除、部署作業系統、驗收與回收，支援批次與全自動部署、GPU 跑測與遠端主控台。') }}
        </p>
        <ul class="login-highlights">
          <li v-for="item in highlights" :key="item" class="login-highlight-item">
            <span class="login-highlight-dot" aria-hidden="true" />
            <span>{{ tr(item) }}</span>
          </li>
        </ul>
      </section>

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
    </div>
  </div>
</template>

<style scoped>
.login-shell {
  min-height: 100vh;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 32px 24px;
  background:
    radial-gradient(640px 320px at 16% 18%, var(--bg-glow), transparent 70%),
    var(--bg);
}
.login-stage {
  width: 100%;
  max-width: 960px;
  display: grid;
  grid-template-columns: minmax(0, 1.15fr) minmax(0, 0.95fr);
  gap: 28px;
  align-items: stretch;
}
.login-intro {
  background: linear-gradient(155deg, var(--surface) 0%, var(--surface-tint) 100%);
  border: 1px solid var(--line);
  border-radius: var(--radius);
  box-shadow: var(--card-shadow);
  padding: 32px 28px;
  display: flex;
  flex-direction: column;
  justify-content: center;
  gap: 18px;
}
.login-brand {
  display: flex;
  align-items: center;
  gap: 14px;
}
.login-logo {
  width: 44px;
  height: 44px;
  border-radius: 12px;
  background: var(--brand-500);
  color: #ffffff;
  font-weight: 700;
  font-size: 20px;
  display: grid;
  place-items: center;
  flex: none;
}
.login-title {
  margin: 0;
  font-size: 24px;
  font-weight: 700;
  letter-spacing: -0.02em;
  color: var(--text);
  line-height: 1.2;
}
.login-subtitle {
  margin: 4px 0 0;
  font-size: 14px;
  font-weight: 600;
  color: var(--active-fg);
}
.login-summary {
  margin: 0;
  font-size: 14.5px;
  line-height: 1.7;
  color: var(--text);
}
.login-highlights {
  list-style: none;
  margin: 4px 0 0;
  padding: 0;
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px 14px;
}
.login-highlight-item {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 9px 12px;
  border-radius: 10px;
  border: 1px solid var(--line);
  background: var(--surface);
  font-size: 13px;
  font-weight: 600;
  color: var(--text);
}
.login-highlight-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--brand-500);
  flex: none;
}
.login-card {
  margin: 0;
  display: flex;
  flex-direction: column;
  justify-content: center;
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
@media (max-width: 860px) {
  .login-shell {
    align-items: flex-start;
    padding: 20px 16px;
  }
  .login-stage {
    grid-template-columns: minmax(0, 1fr);
    gap: 16px;
  }
  .login-intro {
    padding: 22px 18px;
    gap: 14px;
  }
  .login-highlights {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
