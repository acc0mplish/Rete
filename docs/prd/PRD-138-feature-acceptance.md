# PRD-138 기능 상태 보고 인수 절차 (합성)

운영자가 교체한 합성 파일이 주기 보고와 OIDC 콘솔에 반영되는지 확인한다. 실제 OS 권한이나 기능 실행 여부는 측정하지 않는다.

## 준비

두 터미널 모두 저장소 루트에서 시작한다. 승인된 합성 기기의 mTLS 보고 설정을 `$HOME/rete-test/report.json`에 준비한다. 최초 실행 전 `state` 경로에 순번 파일이 없어야 한다. 기존 상태를 삭제하거나 재초기화하지 않는다.

보고 설정의 `featureSnapshot`에 같은 디렉터리의 `feature-status.json` 절대 경로를 지정한다. `features`, `frontendManifest`, `desktopManifest`는 설정에서 제외한다.

- `id`와 `generation`은 보고 설정에서 가져온다.
- `os`는 보고 기기의 `process.platform`에 따라 `win32`는 `windows`, `darwin`은 `macos`, `linux`는 `linux`로 기록한다.
- `client/package.json`에서는 `version`만 가져온다.

## 최초 보고

운영자는 터미널 B에서 예제의 `schemaVersion` 1과 `controller` 프로필을 유지한 채 기기 정보와 터미널 상태를 채운다. 매번 같은 디렉터리에 임시 파일을 완성한 뒤 원자적으로 교체한다.

```sh
config="$HOME/rete-test/report.json"
publish_snapshot() {
  node - "$config" "$1" <<'NODE'
const fs = require('node:fs')
const [config, status] = process.argv.slice(2)
const { id, generation, featureSnapshot } = JSON.parse(fs.readFileSync(config, 'utf8'))
const os = { win32: 'windows', darwin: 'macos', linux: 'linux' }[process.platform]
const { version } = require('./client/package.json')
const snapshot = require('./integration/management/tests/feature-status.example.json')
Object.assign(snapshot, { id, generation, os, version })
snapshot.features.modules.terminal = status
const tmp = featureSnapshot + '.tmp'
fs.writeFileSync(tmp, status === 'broken' ? '{' : JSON.stringify(snapshot), { flag: 'wx', mode: 0o600 })
fs.renameSync(tmp, featureSnapshot)
NODE
}
publish_snapshot permission-required
```

파일 생성 성공 후 터미널 A에서 새 기기의 첫 보고를 전송한다.

```sh
config="$HOME/rete-test/report.json"
node integration/management/report.mjs "$config" --once --init
```

성공 후 OIDC 관리자 콘솔의 해당 기기 상세에서 터미널이 **현장 권한 필요**(`permission-required`)로 표시되는지 확인한다. 현장에서 필요한 권한을 확인해야 한다는 보고다. 같은 터미널 A에서 기존 순번을 이어 주기 보고를 시작한다.

```sh
node integration/management/report.mjs "$config" --foreground
```

## 실행 중 교체와 합격 기준

터미널 A의 즉시 보고가 성공하면 프로세스를 유지한다. 운영자는 터미널 B에서 아래 명령을 한 단계씩 실행한다. 각 단계에서 다음 주기(55~65초)를 기다리고 콘솔을 새로 고친다.

1. `publish_snapshot available` 실행 후 터미널이 **사용 가능으로 보고됨**(`available`)으로 바뀌어야 한다. 기기가 사용 가능하다고 보고한 상태이며 실제 실행 성공을 보장하지 않는다. 마지막 수락 순번과 로컬 `state`의 `sequence`가 같은 값 N인지 확인한다.
2. `publish_snapshot broken` 실행 후 터미널 A에 “기능 상태 갱신 실패. 다음 주기에 다시 확인합니다.”가 표시돼야 한다. 해당 주기의 전송만 건너뛴다. 순번은 소비하지 않으므로 로컬과 서버 모두 N을 유지하고 콘솔에는 마지막 정상 상태가 남아야 한다.
3. `publish_snapshot permission-required`로 복원한다. 재시작 없이 다음 정상 보고가 **N+1**로 수락되고 콘솔에 **현장 권한 필요**가 다시 표시돼야 한다.

이 절차는 실행 중 갱신 실패를 검증한다. 시작 시점부터 파일이 깨져 있으면 보고 도구가 시작에 실패한다.
