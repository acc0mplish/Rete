# PRD-416 · #114 libghostty-vt 대체 가능성 측정

## 범위와 검증

현재 제품의 @xterm/xterm 6.0.0과 [libghostty-vt 1.1.0](https://lib.ghostty.org/vt/installing.html)을 동일한 합성 UTF-8 스트림과 80×24 화면으로 대조한다. [소스 커밋](https://github.com/ghostty-org/ghostty/commit/58deb5fb92503433c9da25047f9e7932b0ef1a2c)은 58deb5fb92503433c9da25047f9e7932b0ef1a2c이다. 별도 작업 디렉터리에서 검증한 공식 소스와 오프라인 의존 묶음을 Zig 0.17.1 ReleaseFast로 빌드한다. 압축 해제한 C 헤더와 라이브러리로만 실험하며 제품 링크·런타임 전환은 하지 않는다.

한글·ANSI·대체 화면·스크롤백·크기 변경과 키보드 지원 범위를 대조한다. 같은 입력 바이트 수, 준비 실행 후 반복된 쓰기 처리시간 중앙값 및 원본·압축 파일 크기를 기록한다. 파서와 실제 화면 그리기 범위를 구분한다. 브라우저·Tauri 공통 렌더러와 IME·접근성·라이선스·CI·메모리 수명 경계가 확보되지 않으면 제품 교체를 기각한다. 기존 terminal의 포함·제외와 런타임 판정은 유지한다.
