# Session Navigation for OMP

Oh My Pi 플러그인 마켓플레이스입니다. 이 저장소에는 OMP 19.2.x 호환 빌드와 카탈로그가 포함되어 있습니다.

## 설치

```sh
omp plugin marketplace add pureliture/session-navigation-omp-marketplace
omp plugin install session-navigation@session-navigation --scope user
omp plugin list
```

설치 후 실행 중인 OMP 세션에는 새 확장이 즉시 로드되지 않을 수 있습니다. 새 세션에서 `/session-navigation` 명령을 확인하세요.

## 릴리스 0.1.1

- OMP 19.2.x에서 레거시 VT 및 Kitty/CSI 원시 Esc/Up/Down 입력을 지원합니다.
- 빌드된 확장과 worker를 포함하므로 marketplace 설치 시 빌드가 필요하지 않습니다.
- 원본 세션 기록은 변경하지 않습니다. Hide는 되돌릴 수 있으며, Summarize는 선택한 원문을 OMP의 모델 경로로 보낼 수 있습니다.

재현용 npm 아카이브는 `artifacts/`에 있으며 SHA-256은 함께 제공된 `.sha256` 파일에 기록되어 있습니다.
