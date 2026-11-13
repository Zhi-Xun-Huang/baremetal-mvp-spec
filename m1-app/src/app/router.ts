import { createRouter, createWebHistory } from 'vue-router'
import MachinesListPage from '../pages/MachinesListPage.vue'
import MachineDetailPage from '../pages/MachineDetailPage.vue'
import CatalogPage from '../pages/CatalogPage.vue'
import JobDetailPage from '../pages/JobDetailPage.vue'
import PendingPage from '../pages/PendingPage.vue'
export const router = createRouter({ history: createWebHistory(), routes: [
  { path: '/', redirect: '/machines' },
  { path: '/machines', component: MachinesListPage },
  { path: '/machines/:assetId', component: MachineDetailPage },
  { path: '/catalog', component: CatalogPage },
  { path: '/jobs/:jobId', component: JobDetailPage },
  { path: '/offline', component: () => import('../pages/OfflineWorkbenchPage.vue') },
  { path: '/deployments', component: () => import('../offline/DeploymentCenter.vue') },
  { path: '/lifecycles', component: () => import('../offline/LifecycleCenter.vue') },
  { path: '/recipes', component: () => import('../offline/RecipeCenter.vue') },
  { path: '/batches', component: () => import('../offline/BatchCenter.vue') },
  { path: '/evidence', component: () => import('../offline/EvidenceCenter.vue') },
  { path: '/:pathMatch(.*)*', component: PendingPage, props: { title: '沒有可顯示的頁面', slice: '未知路由' } },
] })
