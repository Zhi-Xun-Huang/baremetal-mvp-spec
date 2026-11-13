import { createApp, defineComponent, h } from 'vue'
import ElementPlus, {ElConfigProvider} from 'element-plus'
import {i18n,elementLocale} from './i18n'
import 'element-plus/dist/index.css'
import 'element-plus/theme-chalk/dark/css-vars.css'
import './fonts.css'
import './styles.css'
import App from './App.vue'
const Root=defineComponent({setup:()=>()=>h(ElConfigProvider,{locale:elementLocale.value},()=>h(App))})
createApp(Root).use(i18n).use(ElementPlus).mount('#app')
