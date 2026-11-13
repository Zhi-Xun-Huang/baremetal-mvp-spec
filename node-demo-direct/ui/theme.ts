import { ref } from 'vue'

// Light/dark UI theme. Dark sets <html class="dark" data-theme="dark"> so
// Element Plus dark css-vars and the html.dark tokens in styles.css apply.
export type UiTheme = 'light' | 'dark'
const storageKey = 'aidc-ui-theme'
function savedTheme(): UiTheme {
  try { return localStorage.getItem(storageKey) === 'dark' ? 'dark' : 'light' } catch { return 'light' }
}
export const theme = ref<UiTheme>(savedTheme())
function apply(value: UiTheme) {
  const root = document.documentElement
  root.classList.toggle('dark', value === 'dark')
  root.dataset.theme = value
}
export function setTheme(value: UiTheme) {
  if (value !== 'light' && value !== 'dark') return
  theme.value = value
  apply(value)
  try { localStorage.setItem(storageKey, value) } catch { /* Restricted storage still allows session switching. */ }
}
export function toggleTheme() { setTheme(theme.value === 'dark' ? 'light' : 'dark') }
apply(theme.value)
