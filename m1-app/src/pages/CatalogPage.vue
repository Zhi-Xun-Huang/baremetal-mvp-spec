<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { provider, dataset } from '../app/context'
import { formatCapacity, formatTime } from '../domain/format'
import type { DeepReadonly, ImageView, ListQuery, Page, Result, TemplateView } from '../domain/models'

type Failure = Extract<Result<never>, { ok: false }>
type PageRead<T> = { ok: true; items: DeepReadonly<T>[]; partial: boolean } | Failure
const maxListPages = 100

const images = ref<DeepReadonly<ImageView>[]>([])
const templates = ref<DeepReadonly<TemplateView>[]>([])
const status = ref<'loading' | 'ready' | 'error'>('loading')
const failure = ref<Failure | null>(null)
const partialNote = ref('')
const activeTab = ref<'image' | 'template'>('image')
const purposeFilter = ref<'all' | 'os' | 'ipa'>('all')
const searchTerm = ref('')
const drawerOpen = ref(false)
const drawerTitle = ref('')
const selectedImage = ref<DeepReadonly<ImageView> | null>(null)
const selectedTemplate = ref<DeepReadonly<TemplateView> | null>(null)
const drawerShell = ref<HTMLElement | null>(null)
const drawerOpener = ref<HTMLElement | null>(null)
let disposed = false

const purposeLabels: Record<ImageView['purpose'], string> = {
  os: 'OS 映像（安裝作業系統）',
  ipa_kernel: 'IPA kernel（部署代理核心）',
  ipa_ramdisk: 'IPA ramdisk（部署代理根檔案系統）',
}

// Local UI-only filters over already-read pages; no extra provider calls or new API.
const filteredImages = computed(() => {
  const term = searchTerm.value.trim().toLowerCase()
  return images.value.filter(item => {
    const purposeOk = purposeFilter.value === 'all' || (purposeFilter.value === 'os' ? item.purpose === 'os' : item.purpose !== 'os')
    const termOk = term === '' || [item.name, item.uuid, item.digest].some(field => field.toLowerCase().includes(term))
    return purposeOk && termOk
  })
})
const filteredTemplates = computed(() => {
  const term = searchTerm.value.trim().toLowerCase()
  return templates.value.filter(item => term === '' || [item.name, item.template_id, item.digest].some(field => field.toLowerCase().includes(term)))
})

async function readAllPages<T>(read: (query?: ListQuery) => Promise<Result<Page<T>>>): Promise<PageRead<T>> {
  const items: DeepReadonly<T>[] = []
  let after: string | null = null
  for (let page = 0; page < maxListPages; page++) {
    const result = await read({ limit: 100, after })
    if (!result.ok) return result
    items.push(...result.data.items)
    if (result.data.next_after === null) return { ok: true, items, partial: false }
    after = result.data.next_after
  }
  return { ok: true, items, partial: true }
}

onMounted(load)
onBeforeUnmount(() => { disposed = true })

async function load() {
  const current = provider.value // capture this round's provider; App re-keys the page per scenario/route.
  status.value = 'loading'
  failure.value = null
  partialNote.value = ''
  closeDrawer()
  const [imageRead, templateRead] = await Promise.all([
    readAllPages<ImageView>(query => current.listImages(query)),
    readAllPages<TemplateView>(query => current.listTemplateVersions(query)),
  ])
  if (disposed) return
  if (!imageRead.ok || !templateRead.ok) {
    failure.value = !imageRead.ok ? imageRead : !templateRead.ok ? templateRead : null
    status.value = 'error'
    return
  }
  images.value = imageRead.items
  templates.value = templateRead.items
  partialNote.value = imageRead.partial || templateRead.partial ? '已達本地分頁讀取上限（100 頁）；以下僅為已載入部分，可能不完整。' : ''
  status.value = 'ready'
}

function openImage(item: DeepReadonly<ImageView>) {
  drawerOpener.value = document.activeElement instanceof HTMLElement ? document.activeElement : null
  selectedTemplate.value = null
  selectedImage.value = item
  drawerTitle.value = '映像摘要（固定版本）'
  drawerOpen.value = true
  void nextTick(() => drawerShell.value?.focus())
}
function openTemplate(item: DeepReadonly<TemplateView>) {
  drawerOpener.value = document.activeElement instanceof HTMLElement ? document.activeElement : null
  selectedImage.value = null
  selectedTemplate.value = item
  drawerTitle.value = '範本版本摘要（固定版本）'
  drawerOpen.value = true
  void nextTick(() => drawerShell.value?.focus())
}
function closeDrawer() {
  drawerOpen.value = false
  selectedImage.value = null
  selectedTemplate.value = null
  void nextTick(() => { if (!disposed) drawerOpener.value?.focus() })
}
function drawerKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape') { event.preventDefault(); closeDrawer(); return }
  if (event.key !== 'Tab' || !drawerShell.value) return
  const controls = [...drawerShell.value.querySelectorAll<HTMLElement>('button, a[href], input, select, textarea, [tabindex]:not([tabindex="-1"])')]
  const first = controls[0], last = controls.at(-1)
  if (!first || !last) { event.preventDefault(); return }
  if (event.shiftKey && (document.activeElement === first || document.activeElement === drawerShell.value)) { event.preventDefault(); last.focus() }
  else if (!event.shiftKey && (document.activeElement === last || document.activeElement === drawerShell.value)) { event.preventDefault(); first.focus() }
}
</script>

<template>
  <div data-testid="catalog" class="catalog-page">
    <div class="page-heading">
      <div>
        <div class="eyebrow">IMAGE &amp; TEMPLATE CATALOG</div>
        <h1>映像／範本目錄</h1>
        <p>唯讀展示固定版本；顯示名稱改變不影響 UUID／固定版本／digest 身分欄位。沒有上傳、下載、發布或編輯入口。</p>
      </div>
      <el-tag type="info">C · S-03</el-tag>
    </div>

    <div v-if="status === 'loading'" role="status" class="state-message">載入合成目錄資料中…</div>
    <el-alert v-else-if="status === 'error' && failure" data-testid="read-error" :title="failure.message" type="warning" :closable="false" />
    <template v-else>
      <p v-if="partialNote" class="catalog-note">{{ partialNote }}</p>
      <div class="catalog-toolbar">
        <div class="catalog-tabs" role="tablist" aria-label="目錄分類">
          <button type="button" role="tab" data-testid="catalog-tab-image" :aria-selected="activeTab === 'image'" :class="{ active: activeTab === 'image' }" @click="activeTab = 'image'">Image（映像）</button>
          <button type="button" role="tab" data-testid="catalog-tab-template" :aria-selected="activeTab === 'template'" :class="{ active: activeTab === 'template' }" @click="activeTab = 'template'">Template（範本版本）</button>
        </div>
        <div class="catalog-tools">
          <label>用途篩選
            <select v-model="purposeFilter" data-testid="catalog-purpose-filter">
              <option value="all">全部用途</option>
              <option value="os">OS 映像</option>
              <option value="ipa">IPA kernel／ramdisk</option>
            </select>
          </label>
          <label>搜尋（名稱／UUID／digest）
            <input v-model="searchTerm" type="search" data-testid="catalog-search" placeholder="輸入關鍵字" />
          </label>
        </div>
      </div>

      <section v-if="activeTab === 'image'" role="tabpanel" aria-label="映像清單">
        <p v-if="filteredImages.length === 0" class="state-message">沒有符合條件的映像（空清單或篩選無結果）。</p>
        <ul v-else class="catalog-list" data-testid="catalog-image-list">
          <li v-for="image in filteredImages" :key="image.image_id" class="catalog-row" :data-uuid="image.uuid">
            <div class="catalog-row-main">
              <strong>{{ image.name }}</strong>
              <small class="block">用途：{{ purposeLabels[image.purpose] }}（purpose={{ image.purpose }}）</small>
              <small class="block">UUID：{{ image.uuid }} · 固定版本 version={{ image.version ?? 'unknown（Glance 未提供）' }} · arch={{ image.arch }}</small>
              <small class="block">digest：{{ image.digest }}</small>
              <small class="block">qualification_source：{{ image.qualification_source }}</small>
              <small v-if="image.snapshot" class="block">歷史快照：{{ formatTime(image.snapshot.source_observed_at) }} · {{ image.snapshot.disk_format }} · {{ formatCapacity(image.snapshot.size_bytes) }} · Glance status={{ image.snapshot.status }}（非今日／非 qualified）</small>
              <span class="catalog-badge">資格：未驗證（非 qualified）</span>
            </div>
            <button type="button" class="catalog-open" @click="openImage(image)">檢視摘要</button>
          </li>
        </ul>
        <p class="catalog-note">OS 映像與 IPA kernel／ramdisk 用途分開；IPA 成品資格未驗證，不代表可執行。映像身分以 UUID／固定版本／digest 為準。</p>
      </section>

      <section v-else role="tabpanel" aria-label="範本版本清單">
        <p v-if="filteredTemplates.length === 0" class="state-message">{{ dataset === 'snapshot' ? '未匯入版本化範本；歷史 ConfigDrive 可能含敏感內容，不直接展示或轉作範本。' : '沒有符合條件的範本版本（空清單或篩選無結果）。' }}</p>
        <ul v-else class="catalog-list" data-testid="catalog-template-list">
          <li v-for="template in filteredTemplates" :key="template.template_id + ':' + template.version" class="catalog-row" :data-template-id="template.template_id" :data-version="template.version">
            <div class="catalog-row-main">
              <strong>{{ template.name }}</strong>
              <small class="block">template_id：{{ template.template_id }} · 固定版本 version={{ template.version }}</small>
              <small class="block">digest：{{ template.digest }}</small>
              <small class="block">kind：{{ template.kind }}（僅供參考的合成 kind）</small>
              <small class="block">profile_publication=null：schema 缺欄位 → 狀態未知／未決，不可視為 published／qualified。</small>
              <span class="catalog-badge">資格：未驗證（非 qualified）</span>
            </div>
            <button type="button" class="catalog-open" @click="openTemplate(template)">檢視摘要</button>
          </li>
        </ul>
        <p class="catalog-note">只顯示固定版本；本頁不新增 publication status 欄位，也不提供 draft／publish／編輯入口。</p>
      </section>

      <div v-if="drawerOpen && (selectedImage || selectedTemplate)" class="drawer-backdrop" @click.self="closeDrawer">
        <section ref="drawerShell" role="dialog" aria-modal="true" :aria-label="drawerTitle" tabindex="-1" class="drawer-panel" data-testid="catalog-drawer" @keydown="drawerKeydown">
          <div class="drawer-head">
            <strong>{{ drawerTitle }}</strong>
            <button type="button" @click="closeDrawer">關閉摘要</button>
          </div>
          <template v-if="selectedImage">
            <p>名稱：{{ selectedImage.name }}</p>
            <p>UUID：{{ selectedImage.uuid }}</p>
            <p>固定版本：version={{ selectedImage.version ?? 'unknown（Glance 未提供，不由名稱猜測）' }}</p>
            <p>digest：{{ selectedImage.digest }}</p>
            <p>arch：{{ selectedImage.arch }}</p>
            <p>用途：{{ purposeLabels[selectedImage.purpose] }}（{{ selectedImage.purpose }}）</p>
            <p>qualification_source：{{ selectedImage.qualification_source }}</p>
            <template v-if="selectedImage.snapshot">
              <p>來源：{{ selectedImage.snapshot.source }} · 歷史／未重新驗證</p>
              <p>快照收集：{{ formatTime(selectedImage.snapshot.source_observed_at) }}</p>
              <p>Glance updated_at：{{ formatTime(selectedImage.snapshot.updated_at) }}（不是快照收集時間）</p>
              <p>格式／大小：{{ selectedImage.snapshot.disk_format }} · {{ formatCapacity(selectedImage.snapshot.size_bytes) }}</p>
              <p>當時 Glance status：{{ selectedImage.snapshot.status }}；未讀取映像本體，未提供下載／部署</p>
            </template>
            <p class="catalog-note">資格未驗證：本摘要不是 qualification 宣告。名稱改變不會改變 UUID／固定版本／digest；沒有 upload／download／publish 入口。</p>
          </template>
          <template v-else-if="selectedTemplate">
            <p>範本：{{ selectedTemplate.name }}（{{ selectedTemplate.template_id }}）</p>
            <p>固定版本：version={{ selectedTemplate.version }}</p>
            <p>digest：{{ selectedTemplate.digest }}</p>
            <p>kind：{{ selectedTemplate.kind }}</p>
            <p>profile publication：缺欄位（profile_publication=null；schema 未承載）→ 狀態未知／未決，不可視為 published。</p>
            <p class="catalog-note">僅固定版本展示；沒有 draft／publish／編輯入口，也不新增 publication status 欄位。</p>
          </template>
        </section>
      </div>
    </template>
  </div>
</template>

<style scoped>
.catalog-toolbar { display: flex; flex-wrap: wrap; gap: 14px; align-items: flex-end; justify-content: space-between; padding: 14px 20px; border-bottom: 1px solid #e5eaf0; }
.catalog-tabs { display: flex; gap: 8px; }
.catalog-tabs button { border: 1px solid #c7d4de; background: #fff; border-radius: 7px; padding: 9px 16px; font-size: 13px; color: #354960; cursor: pointer; }
.catalog-tabs button.active { background: #187c83; border-color: #187c83; color: #fff; font-weight: 600; }
.catalog-tabs button:focus-visible, .catalog-open:focus-visible, .drawer-head button:focus-visible, .catalog-tools input:focus-visible, .catalog-tools select:focus-visible { outline: 3px solid #50c4c6; outline-offset: 2px; }
.catalog-tools { display: flex; flex-wrap: wrap; gap: 12px; font-size: 12px; color: #51616f; }
.catalog-tools select, .catalog-tools input { display: block; margin-top: 4px; border: 1px solid #c7d4de; border-radius: 6px; padding: 7px 9px; font-size: 13px; min-width: 170px; }
.catalog-list { list-style: none; margin: 0; padding: 0; }
.catalog-row { display: flex; flex-wrap: wrap; gap: 10px; justify-content: space-between; align-items: center; padding: 14px 20px; border-bottom: 1px solid #edf1f5; }
.catalog-row-main { min-width: 0; }
.catalog-row-main strong { font-size: 14px; }
.catalog-open { border: 1px solid #187c83; background: #fff; color: #13777f; border-radius: 6px; padding: 8px 13px; font-size: 12px; cursor: pointer; }
.catalog-badge { display: inline-block; margin-top: 6px; padding: 2px 7px; border-radius: 3px; background: #fff0d1; color: #8b5c00; font-size: 11px; }
.catalog-note { padding: 12px 20px; margin: 0; font-size: 12px; color: #728193; }
.drawer-backdrop { position: fixed; inset: 0; background: rgba(18, 43, 64, .45); display: flex; justify-content: flex-end; z-index: 30; }
.drawer-panel { width: min(430px, 92vw); background: #fff; height: 100%; overflow-y: auto; padding: 18px 20px; }
.drawer-head { display: flex; justify-content: space-between; align-items: center; gap: 10px; margin-bottom: 10px; }
.drawer-head button { border: 1px solid #c7d4de; background: #fff; border-radius: 6px; padding: 7px 12px; font-size: 12px; cursor: pointer; }
.drawer-panel p { overflow-wrap: anywhere; }
@media (max-width: 1100px) { .catalog-toolbar { flex-direction: column; align-items: stretch; } }
</style>
