export function batchEnabledFromEnv(env = process.env) {
  return env.AIDC_BATCH === '1'
}

export function warnObsoleteFlags(env = process.env, warn = console.warn) {
  const obsolete = [
    ...['DEPLOY','DISPATCH','INSPECT','READY','PREPARE','ERASE','IP','RECYCLE','ACCEPT','CYCLE','READY_WITH_IP','AUTO_DEPLOY'].map(name => 'AIDC_BATCH_' + name),
    'AIDC_CUSTOMER_HOLD', 'AIDC_BURNIN_FROM_MANAGEABLE',
  ].filter(name => Object.hasOwn(env, name))
  if (obsolete.length) warn('已改用 AIDC_BATCH，以下舊變數不再生效：' + obsolete.join('、'))
}
