import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { access, realpath, stat, statfs } from 'node:fs/promises'
import { isAbsolute, win32 } from 'node:path'
import { promisify } from 'node:util'
import { createInstallPreflightRunner } from './install-preflight.mjs'
import { validPreflight } from './registry/preflight.mjs'
import { isDeviceId } from './registry/validation.mjs'

const hostOS = new Map([['win32', 'windows'], ['darwin', 'macos'], ['linux', 'linux']])
const arches = ['x64', 'arm64']
const enoughMiB = value => Number.isSafeInteger(value) && value >= 1 && value <= 1048576
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const keys = (value, required, optional = []) => record(value) &&
  required.every(key => Object.hasOwn(value, key)) &&
  Object.keys(value).every(key => required.includes(key) || optional.includes(key))

const recovery = {
  'invalid-input': '단계별 입력 형식과 필수 값을 확인한 뒤 다시 점검하세요.',
  'verify-platform': '현재 운영체제와 아키텍처에 맞는 설치 대상을 선택한 뒤 다시 점검하세요.',
  'verify-directory': '현재 기기의 기존 설치 디렉터리를 절대 경로로 지정한 뒤 다시 점검하세요.',
  'verify-access': '설치에 사용할 계정으로 디렉터리 쓰기 및 탐색 권한을 확인하거나 허용된 디렉터리를 선택한 뒤 다시 점검하세요.',
  'free-install-space': '설치 대상 볼륨에 요구된 여유 공간을 확보한 뒤 다시 점검하세요.',
  'measure-install-space': '설치 대상 볼륨이 연결되어 있고 공간 정보를 조회할 수 있는지 확인한 뒤 다시 점검하세요.',
  'target-changed': '설치 디렉터리나 연결된 볼륨 변경이 끝난 뒤 같은 대상으로 다시 점검하세요.',
  'refresh-preflight-report': '선택한 기기의 현재 등록 세대에서 새 설치 후 보고를 받아 다시 점검하세요.',
  'stale-selection': '현재 조회 범위와 각 기기의 등록 세대를 확인한 뒤 같은 원래 대상으로 다시 점검하세요.',
  'cancelled': '같은 원래 대상으로 다시 점검하세요.',
  'verify-service': '설치 방식과 서비스, 트레이 실행 상태, 활성 로그인 세션을 확인한 뒤 새 보고로 다시 점검하세요.',
  'verify-mac-permissions': '화면 기록과 손쉬운 사용 설정을 확인하세요. 보고에 재시작이 필요하면 앱을 재시작하고 새 보고로 다시 점검하세요.',
  'verify-linux-session': '활성 데스크톱 세션과 화면 캡처 및 입력 상태를 확인한 뒤 새 보고로 다시 점검하세요.',
  'driver-missing': '가상 디스플레이가 필요하면 드라이버 설치 상태를 확인하고 새 보고로 다시 점검하세요.',
  'driver-unknown': '가상 디스플레이가 필요하면 드라이버 상태가 포함된 새 보고로 다시 점검하세요.',
}
const instructions = reasons => reasons.map(code => ({ code, recovery: recovery[code] }))
export const invalidInput = () => ({ status: 'invalid', reasons: instructions(['invalid-input']) })

// Windows uv_fs_access does not evaluate the directory ACL. Request the actual
// directory rights under the current token without creating or modifying an entry.
const windowsAccessScript = `
$ErrorActionPreference = 'Stop'
$name = [Reflection.AssemblyName]::new('ReteDirectoryAccess')
$assembly = [AppDomain]::CurrentDomain.DefineDynamicAssembly($name, 'Run')
$type = $assembly.DefineDynamicModule('Native').DefineType('Native', 'Public')
$flags = [Reflection.MethodAttributes]'Public, Static, PinvokeImpl'
$open = $type.DefinePInvokeMethod('CreateFileW', 'kernel32.dll', $flags, 'Standard',
  [IntPtr], [Type[]]@([string],[uint32],[uint32],[IntPtr],[uint32],[uint32],[IntPtr]), 'Winapi', 'Unicode')
$close = $type.DefinePInvokeMethod('CloseHandle', 'kernel32.dll', $flags, 'Standard',
  [bool], [Type[]]@([IntPtr]), 'Winapi', 'Auto')
$uintRef = [uint32].MakeByRefType()
$volume = $type.DefinePInvokeMethod('GetVolumeInformationByHandleW', 'kernel32.dll', $flags, 'Standard',
  [bool], [Type[]]@([IntPtr],[IntPtr],[uint32],$uintRef,$uintRef,$uintRef,[IntPtr],[uint32]), 'Winapi', 'Unicode')
foreach ($method in @($open, $close, $volume)) {
  $method.SetImplementationFlags($method.GetMethodImplementationFlags() -bor [Reflection.MethodImplAttributes]::PreserveSig)
}
$native = $type.CreateType()
$handle = $native::CreateFileW($env:RETE_READINESS_DIRECTORY, 166, 7, [IntPtr]::Zero, 3, 33554432, [IntPtr]::Zero)
if ($handle.ToInt64() -eq -1) { exit 1 }
$serial = $maxName = $volumeFlags = [uint32]0
try {
  $known = $native::GetVolumeInformationByHandleW($handle, [IntPtr]::Zero, 0,
    [ref]$serial, [ref]$maxName, [ref]$volumeFlags, [IntPtr]::Zero, 0)
} finally {
  $closed = $native::CloseHandle($handle)
}
if (!$known -or !$closed -or ($volumeFlags -band 524288)) { exit 1 }
exit 0
`

async function checkAccess(directory, platform) {
  if (platform !== 'win32') return access(directory, constants.W_OK | constants.X_OK)
  const root = process.env.SystemRoot
  if (!root || !/^[A-Za-z]:\\/.test(root)) throw new Error('Windows system root unavailable')
  await promisify(execFile)(win32.join(root, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(windowsAccessScript, 'utf16le').toString('base64')], {
      env: { ...process.env, RETE_READINESS_DIRECTORY: directory },
      maxBuffer: 8192, timeout: 10000, windowsHide: true,
    })
}

async function directoryIdentity(directory) {
  const path = await realpath(directory)
  const info = await stat(path, { bigint: true })
  return info.isDirectory() && info.ino > 0n ? { path, dev: info.dev, ino: info.ino } : null
}

export async function checkBefore(input, {
  platform = process.platform, arch = process.arch, identify = directoryIdentity,
  verifyAccess = checkAccess, readSpace = statfs,
} = {}) {
  if (!keys(input, ['os', 'arch', 'directory', 'requiredMiB']) || typeof input.os !== 'string' ||
      typeof input.arch !== 'string' || typeof input.directory !== 'string' ||
      !enoughMiB(input.requiredMiB)) return invalidInput()
  const blocked = (...reasons) => ({ status: 'blocked', reasons: instructions(reasons) })
  if (hostOS.get(platform) !== input.os || !arches.includes(arch) || arch !== input.arch) {
    return blocked('verify-platform')
  }
  const { directory, requiredMiB } = input
  if (!isAbsolute(directory) || directory.includes('\0') ||
      (platform === 'win32' && !/^[A-Za-z]:[\\/]/.test(directory))) return blocked('verify-directory')
  const initial = await identify(directory).catch(() => null)
  if (!initial) return blocked('verify-directory')
  if (platform === 'win32' && !/^[A-Za-z]:[\\/]/.test(initial.path)) return blocked('verify-directory')
  const reasons = []
  try {
    await verifyAccess(initial.path, platform)
  } catch {
    reasons.push('verify-access')
  }
  try {
    const { bavail, bsize } = await readSpace(initial.path, { bigint: true })
    if (typeof bavail !== 'bigint' || typeof bsize !== 'bigint' || bavail < 0n || bsize <= 0n) {
      reasons.push('measure-install-space')
    } else if (bavail * bsize < BigInt(requiredMiB) * 1048576n) {
      reasons.push('free-install-space')
    }
  } catch {
    reasons.push('measure-install-space')
  }
  const current = await identify(directory).catch(() => null)
  if (!current || initial.path !== current.path || initial.dev !== current.dev || initial.ino !== current.ino) {
    return blocked('target-changed')
  }
  return reasons.length ? blocked(...reasons) : { status: 'ready', reasons: [] }
}

const scope = value => isDeviceId(value) && !/\s/.test(value)
const targetKeys = ['id', 'generation', 'os', 'requiredMiB']
const validTarget = target => keys(target, targetKeys) && scope(target.id) &&
  Number.isSafeInteger(target.generation) && target.generation > 0 &&
  [...hostOS.values()].includes(target.os) && enoughMiB(target.requiredMiB)

function projectReport(row) {
  const { id, generation, os, status, preflight, optionalDriver } = row
  if (keys(row, ['id', 'generation', 'os', 'status', 'preflight'], ['optionalDriver']) &&
      record(preflight) && (!Object.hasOwn(row, 'optionalDriver') ||
        ['present', 'missing', 'unknown'].includes(optionalDriver))) {
    const { receivedAt, ...evidence } = preflight
    if (typeof receivedAt === 'string' && validPreflight(os, evidence) && status === evidence.space) {
      return { id, generation, os, status, preflight, optionalDriver }
    }
  }
  return { id, generation, versionEvidence: { receivedAt: preflight?.receivedAt } }
}

const platformRecovery = {
  windows: 'verify-service', macos: 'verify-mac-permissions', linux: 'verify-linux-session',
}

export function createAfterCheck({ targets, scopeRevision, readScopedSnapshot }) {
  if (!Array.isArray(targets) || !targets.length || !targets.every(validTarget) ||
      new Set(targets.map(target => target.id)).size !== targets.length ||
      !scope(scopeRevision) || typeof readScopedSnapshot !== 'function') {
    return async () => invalidInput()
  }
  const ids = new Set(targets.map(target => target.id))
  const run = createInstallPreflightRunner({
    targets, scopeRevision,
    readScopedSnapshot() {
      const snapshot = readScopedSnapshot()
      if (!keys(snapshot, ['scopeRevision', 'items']) || !Array.isArray(snapshot.items) ||
          !snapshot.items.every(row => record(row) && scope(row.id))) return null
      return { scopeRevision: snapshot.scopeRevision,
        items: snapshot.items.filter(row => ids.has(row.id)).map(projectReport) }
    },
  })
  return async options => {
    const result = await run(options)
    if (result.status !== 'checked') return {
      status: result.status,
      reasons: instructions([result.status === 'cancelled' ? 'cancelled' : 'stale-selection']),
    }
    return {
      status: 'checked',
      items: result.items.map((item, index) => ({
        target: index + 1,
        status: item.status,
        basicConnection: item.platform === 'supported' ? 'ready' : 'unknown',
        optionalDriver: item.optionalDriver,
        reasons: instructions(item.reasons.map(code => code === 'verify-platform' && item.evidence.arch !== 'other'
          ? platformRecovery[item.os] : code)),
        driverRecovery: instructions(item.optionalDriver === 'present' ? [] : [`driver-${item.optionalDriver}`]),
      })),
    }
  }
}
