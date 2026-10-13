<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { useRoute } from 'vue-router'
import { provider, dataset } from '../app/context'
import type { AssetView, NodeView, EligibilityView, InventoryView, Page, Result } from '../domain/models'
import ObservationCell from '../components/ObservationCell.vue'
import FieldObservations from '../components/FieldObservations.vue'
import EvidencePanel from '../components/EvidencePanel.vue'

const route = useRoute()
const assetId = typeof route.params.assetId === 'string' ? route.params.assetId : ''
// Capture the provider once for this mount; every call below shares the same scenario snapshot.
const activeProvider = provider.value

const assetsResult = ref<Result<Page<AssetView>> | null>(null)
const asset = ref<AssetView | null>(null)
const assetLookupDone = ref(false)
const nodeResult = ref<Result<NodeView> | null>(null)
const eligibilityResult = ref<Result<EligibilityView> | null>(null)
const inventoryResult = ref<Result<InventoryView> | null>(null)

onMounted(async () => {
  const listed = await activeProvider.listAssets()
  assetsResult.value = listed
  if (!listed.ok) return
  const found = listed.data.items.find(item => item.asset_id === assetId) ?? null
  asset.value = found
  assetLookupDone.value = true
  if (!found) return
  const [node, eligibility, inventory] = await Promise.all([
    activeProvider.getNode(found.node_id),
    activeProvider.getEligibility(found.node_id),
    activeProvider.getInventory(found.node_id),
  ])
  nodeResult.value = node
  eligibilityResult.value = eligibility
  inventoryResult.value = inventory
})
</script>
<template>
  <div class="page-heading">
    <div><div class="eyebrow">NODE / SYSTEM / CONTROL-DOMAIN</div><h1>機器詳情</h1><p>{{ dataset === 'snapshot' ? '歷史欄位投影；本地 asset／system 參考不是權威綁定；未知不補造，觀察時間按來源保留。' : 'asset → node → system → control-domain 的合成投影；raw／normalized 與來源、觀察／接收時間分開顯示。' }}</p></div>
    <el-tag type="info">B · S-02</el-tag>
  </div>
  <el-alert :title="dataset === 'snapshot' ? '歷史快照：OS 資料為 2026-09-30、BMC 為 2026-10-07，不代表今日狀態；maintenance／CPU／GPU／目前部署與任務未知。' : '這是 M1 mock UI 的 S-02 機器詳情；資料為本地合成投影，不是真實資產或後端讀取，也不是正式 RBAC。'" type="info" :closable="false" />

  <div v-if="!assetsResult" role="status" class="state-message">載入合成資料中…</div>

  <el-alert
    v-else-if="!assetsResult.ok"
    data-testid="read-error"
    :title="assetsResult.message"
    :type="assetsResult.kind === 'read-error' ? 'error' : 'warning'"
    :closable="false"
  />

  <template v-else-if="assetLookupDone && !asset">
    <el-alert title="找不到資料：未知的 asset ID，不猜測對應節點或其他資產。" type="warning" :closable="false" />
    <router-link :to="{ path: '/machines', query: route.query }">返回機器列表</router-link>
  </template>

  <template v-else-if="asset">
    <p><strong>{{ asset.name }}</strong>　{{ asset.asset_id }} · {{ asset.location }}</p>

    <div v-if="!nodeResult" role="status" class="state-message">載入節點資料中…</div>

    <el-alert
      v-else-if="!nodeResult.ok"
      data-testid="read-error"
      title="節點綁定未解析（unresolved binding）：此資產綁定的節點查無資料，不猜測目標節點。"
      type="warning"
      :closable="false"
    />

    <div v-else data-testid="machine-detail">
      <el-tabs type="border-card">
        <el-tab-pane label="Overview">
          <section class="panel" style="padding: 16px">
            <p>node_id：{{ nodeResult.data.node_id }} · system_id：{{ nodeResult.data.system_id }} · control_domain_id：{{ nodeResult.data.control_domain_id }}</p>
            <el-tag type="warning">shared_domain：unverified（停用，不可操作）</el-tag>
            <el-tag type="warning">boot_next：pending_vendor（停用，不可操作）</el-tag>
          </section>
          <section class="panel" style="padding: 16px">
            <strong>六維觀察</strong>
            <div style="display: flex; flex-wrap: wrap; gap: 16px">
              <div v-for="(value, key) in nodeResult.data.states" :key="key" style="min-width: 160px">
                <small>{{ key }}</small>
                <ObservationCell :value="value" />
              </div>
            </div>
          </section>
          <section class="panel" style="padding: 16px">
            <strong>多來源電源觀察</strong>
            <p v-if="new Set(nodeResult.data.power_sources.map(item => item.raw)).size > 1">來源分歧：BMC／Ironic 觀察不一致，不推定目前真實電源。</p>
            <ObservationCell v-for="(value, index) in nodeResult.data.power_sources" :key="index" :value="value" />
          </section>
          <section class="panel" style="padding: 16px">
            <strong>整體就緒（overall_readiness，非 JobState）</strong>
            <p>overall_readiness：{{ nodeResult.data.overall_readiness }} · workload_ready：{{ nodeResult.data.workload_ready }}</p>
            <ul>
              <li v-for="check in nodeResult.data.checks" :key="check.check_id">
                {{ check.check_id }} · required={{ check.required }} · result={{ check.result }} · waiting={{ check.waiting }}
                <span v-if="check.reason_code">（{{ check.reason_code }}）</span>
                <em v-if="check.result === 'unknown' && check.waiting">— unknown＋waiting 不代表就緒，不能視為 job pending</em>
              </li>
            </ul>
          </section>
          <section class="panel" style="padding: 16px">
            <strong>Eligibility（展示提示，不授權執行）</strong>
            <div v-if="eligibilityResult && eligibilityResult.ok">
              <ul>
                <li v-for="op in eligibilityResult.data.operations" :key="op.operation_id">
                  {{ op.operation_id }} · allowed={{ op.allowed }} · {{ op.reason }}
                  <el-tag type="info" size="small">Mock 不執行</el-tag>
                </li>
              </ul>
              <p>ui_execution_enabled={{ eligibilityResult.data.ui_execution_enabled }}：即使 allowed=true 仍不提供任何執行入口。</p>
            </div>
            <el-alert v-else-if="eligibilityResult && !eligibilityResult.ok" :title="eligibilityResult.message" type="warning" :closable="false" />
            <div v-else role="status">載入 eligibility 中…</div>
          </section>
          <section class="panel" style="padding: 16px">
            <strong>Console／KVM</strong>
            <el-alert title="Console 已停用：本版不開任何真實 URL，也不建立 console session。需 Q-02 入口／授權設計與版本化 adapter 證據後才能啟用。" type="info" :closable="false" />
          </section>
          <section class="panel" style="padding: 16px">
            <strong>歷史任務連結</strong>
            <p v-if="nodeResult.data.historical_job_ids.length === 0">{{ dataset === 'snapshot' ? '未匯入可信版本化任務紀錄；不把驗證報告編造成任務。' : '沒有合成歷史任務。' }}</p>
            <ul v-else>
              <li v-for="jobId in nodeResult.data.historical_job_ids" :key="jobId">
                <router-link :to="{ path: '/jobs/' + jobId, query: route.query }">{{ jobId }}</router-link>
              </li>
            </ul>
          </section>
          <p>唯讀 audit 缺口：未提供 actor/action 清單；此處僅顯示來源關聯，不是完整稽核紀錄。</p>
          <EvidencePanel :items="nodeResult.data.evidence" :synthetic="dataset !== 'snapshot'" />
        </el-tab-pane>

        <el-tab-pane label="Hardware">
          <section class="panel" style="padding: 16px">
            <p>{{ nodeResult.data.hardware }}</p>
          </section>
          <FieldObservations :fields="nodeResult.data.hardware_fields" />
        </el-tab-pane>

        <el-tab-pane label="Storage">
          <div v-if="!inventoryResult" role="status" class="state-message">載入 inventory 中…</div>
          <el-alert v-else-if="!inventoryResult.ok" :title="inventoryResult.message" type="warning" :closable="false" />
          <template v-else>
            <section class="panel" style="padding: 16px">
              <strong>{{ dataset === 'snapshot' ? '歷史 inventory（不是目前盤點）' : 'current_inventory（目前盤點）' }}</strong>
              <p>{{ inventoryResult.data.current_inventory }}</p>
            </section>
            <section class="panel" style="padding: 16px">
              <strong>target_raid（目標 RAID 意圖，非目前狀態）</strong>
              <p>{{ inventoryResult.data.target_raid }}</p>
            </section>
            <section class="panel" style="padding: 16px">
              <strong>{{ dataset === 'snapshot' ? '歷史 RAID／同步觀察（不是今天的狀態）' : 'current_raid（目前 RAID，不由其他來源推定完成）' }}</strong>
              <p>{{ inventoryResult.data.current_raid }}</p>
            </section>
            <section class="panel" style="padding: 16px">
              <strong>os_mounts／sync（OS 掛載與同步，獨立於上列 inventory）</strong>
              <p>os_mounts：{{ inventoryResult.data.os_mounts ?? 'unknown（尚無 OS 掛載證據）' }} · sync：{{ inventoryResult.data.sync }}</p>
            </section>
            <FieldObservations :fields="inventoryResult.data.fields" />
            <EvidencePanel :items="inventoryResult.data.evidence" :synthetic="dataset !== 'snapshot'" />
          </template>
        </el-tab-pane>

        <el-tab-pane label="Networking">
          <section class="panel" style="padding: 16px">
            <p>{{ nodeResult.data.network_summary }}</p>
          </section>
          <FieldObservations :fields="nodeResult.data.network_fields" />
        </el-tab-pane>
      </el-tabs>
    </div>

    <p><router-link :to="{ path: '/machines', query: route.query }">返回機器列表（保留篩選）</router-link></p>
  </template>
</template>
