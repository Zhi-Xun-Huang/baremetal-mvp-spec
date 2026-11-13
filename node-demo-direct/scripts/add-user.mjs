import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { appRoot } from '../server/pilot-config.mjs'
import { AuthStore } from '../server/auth.mjs'

function parseArgs(argv) {
  const args = argv.slice(2)
  let username = null
  let password = null
  let passwordStdin = false
  let usersFile = process.env.AIDC_USERS_FILE || resolve(appRoot, '.state/users.json')

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--password-stdin') {
      passwordStdin = true
    } else if (arg === '--users-file' && args[i + 1]) {
      usersFile = resolve(args[++i])
    } else if (!username) {
      username = arg
    } else if (!password) {
      password = arg
    }
  }
  if (passwordStdin) {
    password = readFileSync(0, 'utf8').replace(/\r?\n$/, '')
  } else if (!password && process.env.AIDC_USER_PASSWORD) {
    password = process.env.AIDC_USER_PASSWORD
  }
  return { username, password, usersFile }
}

export function runAddUser(argv = process.argv) {
  const { username, password, usersFile } = parseArgs(argv)
  if (!username || !password) {
    console.error('用法: node scripts/add-user.mjs <username> [<password>] [--password-stdin] [--users-file <path>]')
    process.exitCode = 1
    return null
  }
  const store = new AuthStore({ usersFile })
  const res = store.upsertUser(username, password)
  console.log(`已建立／更新本機帳號：${res.username}（儲存於 ${usersFile}）`)
  return res
}

// On a terminal, --password-stdin (or no password argument) prompts twice without echo
// and ends at Enter; piped input still reads until EOF.
function promptHidden(question) {
  return new Promise((resolveAnswer, reject) => {
    const input = process.stdin
    let value = ''
    process.stdout.write(question)
    input.setRawMode(true); input.resume(); input.setEncoding('utf8')
    const onData = chunk => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') { done(); return resolveAnswer(value) }
        if (ch === '\u0003') { done(); return reject(new Error('已取消')) }
        if (ch === '\u007f' || ch === '\b') value = value.slice(0, -1)
        else if (ch >= ' ') value += ch
      }
    }
    const done = () => { input.off('data', onData); input.setRawMode(false); input.pause(); process.stdout.write('\n') }
    input.on('data', onData)
  })
}

async function main(argv) {
  const args = argv.slice(2)
  const positional = args.filter((a, i) => !a.startsWith('--') && args[i - 1] !== '--users-file')
  if (process.stdin.isTTY && positional.length === 1 && !process.env.AIDC_USER_PASSWORD) {
    const first = await promptHidden(`新密碼（${positional[0]}）：`)
    const second = await promptHidden('再輸入一次：')
    if (!first) throw new Error('密碼不可空白')
    if (first !== second) throw new Error('兩次輸入不一致，未變更')
    return runAddUser([argv[0], argv[1], ...args.filter(a => a !== '--password-stdin'), first])
  }
  return runAddUser(argv)
}

if (import.meta.url === new URL(process.argv[1], 'file:').href) {
  main(process.argv).catch(error => {
    console.error(error.message || '建立帳號失敗')
    process.exitCode = 1
  })
}
