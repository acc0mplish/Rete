# 조직 콘솔 정적 프리뷰

다른 관리 화면과 시험 어댑터가 통합된 뒤, 저장소 루트에서 빈 출력 폴더를 지정합니다.

```sh
node client/tests/management/preview/build.mjs /tmp/rete-management-preview
python3 -m http.server 4173 --bind 127.0.0.1 --directory /tmp/rete-management-preview
```

브라우저에서 `http://127.0.0.1:4173/#/manage/clients`를 엽니다. 별도 정적 번들이며 브라우저의 연결 요청을 CSP로 차단합니다. 시험 데이터 배지 옆의 시나리오 버튼에서 계정, 범위, 수집 장애, 조회 실패와 지연을 조정할 수 있습니다.

## KLIC 디자인 계약

조직 콘솔은 KLIC Original의 data / flat / light 릴리스 `2879c5f5217f0f69`를 사용합니다. 검증된 원본은 Git에서 제외된 `docs/task-id/klic/`에 있습니다. [KLIC 디자인 시스템](https://design.klic.co.kr)

`ManagementShell.tsx`가 불러오는 `klic.css`는 토큰을 `.rete-ms`와 그 하위 화면에 한정합니다. 채택 범위는 비재질 Component·Semantic 토큰 전체와 이들이 참조하는 Brand·Primitive입니다. DTCG 경로를 하이픈으로 연결해 `--klic-…` 이름을 만들고, `tokens.light.json`의 Component → Semantic → Brand → Primitive 참조를 유지합니다. Primitive 값은 `theme.css` 첫 light 블록의 선언에서 가져옵니다.

화면 CSS는 Component 토큰을 우선 사용하고, 필요한 역할이 빠진 경우 Semantic 토큰을 사용합니다. 카드와 필드 간격은 `card-spacing-default`와 `field-spacing-internal`을 기준으로 계산합니다. 패널 경계의 그림자는 텍스트 토큰을 투명색과 혼합하고 간격 토큰으로 거리를 정합니다. 그리드, 반응형 기준점과 1px 구분선은 구조값입니다. 서체는 공식 KlicPretendard 토큰 뒤에 로컬 Pretendard와 한글 시스템 서체를 지정합니다. 프리뷰는 폰트 파일을 번들에 포함하거나 내려받지 않습니다.
