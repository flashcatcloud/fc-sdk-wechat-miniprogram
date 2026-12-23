const fs = require('fs')
const os = require('os')
const path = require('path')
const { execFileSync, spawnSync } = require('child_process')
const { packages } = require('./packages')
const { NPM_REGISTRY, buildPublishArgs, getExpectedVersion, getNpmDistTag } = require('./publish-options')

const MAX_PUBLISH_ATTEMPTS = 3
const RETRY_DELAY_MS = 5000

// Sigstore TLogClient defaults fetchOnConflict to false, so a timed-out Rekor write that already
// succeeded returns 409 (TLOG_CREATE_ENTRY_ERROR) on its internal retry. Retrying `npm publish`
// mints a fresh ephemeral signing certificate and recovers cleanly.
const TRANSIENT_PUBLISH_ERROR_PATTERN =
  /\b(TLOG_CREATE_ENTRY_ERROR|TLOG_FETCH_ENTRY_ERROR|CA_CREATE_SIGNING_CERTIFICATE_ERROR|TSA_CREATE_TIMESTAMP_ERROR|E408|E429|E50[0234]|E52[0-4]|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ESOCKETTIMEDOUT|EAI_AGAIN|ENOTFOUND|EPIPE)\b|socket hang up/

const NPM_ERROR_LINE_PATTERN = /^\s*npm error\b/

function isTransientPublishError(error) {
  if (!(error instanceof Error)) {
    return false
  }
  // Classify only npm's own error lines when present so earlier non-fatal warnings do not mask a
  // permanent failure such as E403.
  const npmErrorLines = error.message.split('\n').filter((line) => NPM_ERROR_LINE_PATTERN.test(line))
  const textToCheck = npmErrorLines.length > 0 ? npmErrorLines.join('\n') : error.message
  return TRANSIENT_PUBLISH_ERROR_PATTERN.test(textToCheck)
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function publishWithRetry(publishFn, { wait = sleep } = {}) {
  for (let attempt = 1; attempt <= MAX_PUBLISH_ATTEMPTS; attempt += 1) {
    try {
      return await publishFn()
    } catch (error) {
      if (attempt === MAX_PUBLISH_ATTEMPTS || !isTransientPublishError(error)) {
        throw error
      }
      const delayMs = RETRY_DELAY_MS * attempt
      console.error(
        `Transient npm publish error on attempt ${attempt}/${MAX_PUBLISH_ATTEMPTS}; retrying in ${delayMs}ms:\n${error.message}`
      )
      await wait(delayMs)
    }
  }
}

function isVersionPublished(packageName, version, env) {
  const result = spawnSync(
    'npm',
    ['view', `${packageName}@${version}`, 'version', '--registry', NPM_REGISTRY, '--prefer-online'],
    {
      encoding: 'utf8',
      env,
    }
  )
  return result.status === 0 && (result.stdout || '').trim() === version
}

function runInherit(command, args, env) {
  console.log(`$ ${command} ${args.join(' ')}`)
  execFileSync(command, args, {
    cwd: process.cwd(),
    stdio: 'inherit',
    env,
  })
}

function runCapture(command, args, cwd, env) {
  console.log(`$ ${command} ${args.join(' ')}`)
  const result = spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
    env,
  })
  if (result.stdout) {
    process.stdout.write(result.stdout)
  }
  if (result.stderr) {
    process.stderr.write(result.stderr)
  }
  if (result.error) {
    throw result.error
  }
  if (result.status !== 0) {
    const output = `${result.stdout || ''}\n${result.stderr || ''}`.trim()
    throw new Error(output || `${command} ${args.join(' ')} exited with code ${result.status}`)
  }
}

function getArgValue(name) {
  const index = process.argv.indexOf(name)
  return index === -1 ? undefined : process.argv[index + 1]
}

function readPackageVersion(packageDirectory) {
  const packageJsonPath = path.join(packageDirectory, 'package.json')
  return JSON.parse(fs.readFileSync(packageJsonPath, 'utf8')).version
}

async function main() {
  const dryRun = process.argv.includes('--dry-run')
  const expectedVersion = getExpectedVersion(process.env, getArgValue('--expected-version'))
  const npmCache = process.env.NPM_CONFIG_CACHE || path.join(os.tmpdir(), 'fc-sdk-wechat-miniprogram-npm-cache')
  const env = {
    ...process.env,
    NPM_CONFIG_CACHE: npmCache,
  }

  runInherit('yarn', ['build'], env)
  runInherit('node', ['scripts/release/check-release.js', ...(expectedVersion ? [expectedVersion] : [])], env)

  const releaseVersion = expectedVersion || readPackageVersion(packages[0].directory)
  const distTag = getNpmDistTag(releaseVersion)
  const publishArgs = buildPublishArgs({ dryRun, distTag })

  // No token here: npm authenticates each package through npm Trusted Publishing (GitHub OIDC).
  for (const packageInfo of packages) {
    await publishWithRetry(() => {
      // Check before every attempt so a retry after a post-commit network timeout skips the
      // already-published package instead of failing with E403.
      if (!dryRun && isVersionPublished(packageInfo.name, releaseVersion, env)) {
        console.log(`Skipping ${packageInfo.name}@${releaseVersion} (already published)`)
        return
      }
      runCapture('npm', publishArgs, packageInfo.directory, env)
    })
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error)
    process.exit(1)
  })
}

module.exports = {
  isTransientPublishError,
  publishWithRetry,
}
