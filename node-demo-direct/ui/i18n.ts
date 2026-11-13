import {computed} from 'vue'
import {createI18n, type MessageContext} from 'vue-i18n'
import zhTw from 'element-plus/es/locale/lang/zh-tw'
import en from 'element-plus/es/locale/lang/en'
import appMessages from './locales/app.en'
import componentMessages from './locales/components.en'

export type UiLocale = 'zh-TW' | 'en'
const storageKey = 'aidc-ui-locale'
function savedLocale(): UiLocale {
  try {return localStorage.getItem(storageKey)==='en'?'en':'zh-TW'} catch {return 'zh-TW'}
}
// Resource keys are independent of punctuation in the original UI string.
// Function messages keep @, pipes and literal JSON out of ICU message parsing.
const translations = {...appMessages,...componentMessages}
const keys = new Map<string,string>()
const zhMessages: Record<string,(ctx:MessageContext)=>string> = {}
const enMessages: Record<string,(ctx:MessageContext)=>string> = {}
function message(text:string) {
  return (ctx:MessageContext) => text.replace(/\{(\w+)\}/g,(_,key:string)=>String(ctx.named(key)??`{${key}}`))
}
Object.entries(translations).forEach(([source,translation],index)=>{
  const key=`ui${index}`;keys.set(source,key)
  zhMessages[key]=message(source);enMessages[key]=message(translation)
})
export const i18n=createI18n({legacy:false,locale:savedLocale(),fallbackLocale:'zh-TW',missingWarn:false,fallbackWarn:false,
  messages:{'zh-TW':zhMessages,en:enMessages}})
export const locale=i18n.global.locale
export const elementLocale=computed(()=>locale.value==='en'?en:zhTw)
export function tr(source:string,params:Record<string,string|number>={}) {
  // Always read locale so a template call remains reactive, including fallbacks.
  void locale.value
  const key=keys.get(source)
  return key?i18n.global.t(key,params):source.replace(/\{(\w+)\}/g,(_,name:string)=>String(params[name]??`{${name}}`))
}
export function setLocale(value:UiLocale) {
  if(value!=='en'&&value!=='zh-TW')return
  locale.value=value;document.documentElement.lang=value
  try {localStorage.setItem(storageKey,value)} catch { /* Restricted storage still allows session switching. */ }
}
document.documentElement.lang=locale.value
