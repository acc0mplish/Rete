# PRD-317 재접속 창 배치 결과 확인 (#86)
네이티브 창 이동과 크기 설정 호출이 성공해도 OS가 실제로 적용하지 않았으면 복원 성공으로 기록하지 않는다.
C1 sol-implement-5는 client/tests/monitor-geometry.test.ts만. 기존 nativeFixture에서 위치와 안쪽 크기가 명령대로 변경되는 정상 모형, 묵살·16 물리 px 허용 경계와 17px 불일치, 잘못된 값, setSize 이후 비활성, 조회 실패를 검증한다. 기존 검증 보존. 실제 OS 변경 금지.
C2 sol-implement-6는 client/src/lib/monitor-layout.ts만. 네이티브 applyWindowPlacement의 setSize 후 active 재확인, outerPosition·innerSize 다시 읽기, 조회 후 active와 validRect 확인. 각 값 차이 16 물리 px 이내만 true. 후속 조회 실패 false. 추가 이동·크기 변경 금지. 브라우저·저장 형식 유지.
C1 RED 후 C2. 실물 혼합 모니터 검증은 별도.
검토 반영. C1은 outerPosition·innerSize 재조회 도중 비활성 전환 시 false도 검증.
