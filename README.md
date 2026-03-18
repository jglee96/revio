# Revio

Revio는 GitHub Pull Request를 자동과 수동 트리거로 리뷰하는 봇을 목표로 한다.

이 프로젝트의 핵심 관심사는 "리뷰를 한 번 더 자동화한다"가 아니라, 대형 PR에서도 실패율을 낮추고 시간 비용을 통제하면서 리뷰 품질을 유지하는 방법을 설계하는 데 있다.

특히 최근에는 AI를 활용한 코드 작성으로 한 번의 PR에 많은 파일과 변경 라인이 들어오는 경우가 늘었다. 이런 상황에서 전체 PR을 한 번에 모델 컨텍스트에 넣는 단일 패스 방식은 쉽게 불안정해진다. 이 README는 왜 그런 문제가 생기는지, 그리고 이를 줄이기 위해 왜 청킹, 그래프 기반 그룹화, 병렬 리뷰, 최종 병합 같은 구조를 선택하는지를 설명하는 참고 문서다.

## 왜 단일 패스 리뷰가 실패하는가

대규모 diff를 한 번에 모델에 넣는 방식은 구현은 단순하지만, 실제 운영에서는 여러 문제가 동시에 드러난다.

- 컨텍스트 부족: 변경 파일 수와 diff 길이가 커질수록 중요한 부분보다 주변 잡음이 더 많이 들어가고, 모델은 핵심 리스크를 놓치기 쉽다.
- 환각 증가: 충분한 저장소 맥락 없이 넓은 변경을 억지로 해석하면 존재하지 않는 호출 관계나 잘못된 회귀 시나리오를 지어낼 가능성이 커진다.
- 타임아웃과 불안정성: 입력이 커질수록 처리 시간이 길어지고, 외부 모델 호출이 긴 꼬리를 만들면서 전체 리뷰 실패 확률이 올라간다.
- 비용 상승: 변경이 많을수록 입력 토큰과 재시도 비용이 함께 증가한다.

이 문제는 AI 생성 코드가 늘면서 더 자주 나타난다. 예전에는 사람이 직접 잘게 나눠 올리던 수정이, 이제는 한 번에 많은 파일로 생성되고 정리되어 큰 PR로 들어오는 경우가 흔하다. 따라서 리뷰 봇도 "작은 PR만 잘 보는 구조"가 아니라 "큰 PR에서도 망가지지 않는 구조"를 우선해야 한다.

이 프로젝트는 의도적으로 전체 PR을 한 번에 모델에 넣는 방식을 피한다. 대신 먼저 위험한 변경을 찾고, 관련 있는 파일끼리 묶고, 병렬로 검토한 뒤, 마지막에 결과를 합치는 파이프라인을 기본 전략으로 둔다.

## 핵심 리뷰 전략

### 1. Risk-based prioritization

모든 파일을 같은 중요도로 다루지 않는다. 리뷰 자원이 제한되어 있을 때는 다음과 같은 변경을 먼저 본다.

- public API 또는 exported type 변경
- auth, permission, secret handling 관련 변경
- schema, config, migration 변경
- 테스트 삭제 또는 안전장치 제거
- 예외 처리, retry, concurrency, cache invalidation 변경

이 방식의 목적은 "전체를 얕게 훑는 것"보다 "위험이 큰 부분을 먼저 깊게 보는 것"에 있다. 큰 PR일수록 이 우선순위화가 리뷰 품질을 좌우한다.

### 2. Chunking

변경을 안전한 단위로 나눠서 본다. 분할 기준은 보통 다음을 함께 고려한다.

- 파일 수
- diff line 수
- 추정 토큰 수
- 변경 종류의 혼합 정도

청킹의 목적은 단순히 잘게 쪼개는 것이 아니다. 각 단위가 모델이 안정적으로 처리할 수 있는 크기 안에 머물도록 하여 타임아웃과 품질 하락을 줄이는 데 있다.

### 3. Graph-based grouping

청킹만으로는 충분하지 않다. 논리적으로 연결된 파일이 서로 다른 청크로 흩어지면 오히려 더 중요한 문맥을 잃을 수 있다. 그래서 import, call, dependency 관계를 이용해 관련 파일을 함께 묶는 전략을 사용한다.

여기서 그래프는 정적 분석의 완전한 정확성을 전제하지 않는다. 이 프로젝트에서 그래프는 "정답을 증명하는 모델"이 아니라, 관련 파일을 함께 review shard로 묶기 위한 실용적 휴리스틱이다. 지원 언어나 분석 정확도가 낮은 환경에서는 경로 기반 그룹화나 단순 의존 힌트로 폴백할 수 있다.

### 4. Parallel shard review

관련 파일 묶음별로 리뷰를 병렬 실행한다. 이렇게 하면 다음 이점이 있다.

- 전체 리뷰 wall-clock 시간을 줄일 수 있다.
- 일부 shard 실패가 전체 실패로 바로 이어지지 않는다.
- 모델 컨텍스트를 shard 단위로 제한해 안정성을 높일 수 있다.

병렬화의 핵심은 "동시에 많이 돌린다"가 아니라, 각 shard를 독립적으로 실패하고 재시도할 수 있게 만드는 데 있다.

### 5. Cross-shard merge

병렬 리뷰 결과를 곧바로 GitHub에 올리면 중복, 충돌, 과도한 코멘트가 쉽게 생긴다. 그래서 shard 단계의 출력은 바로 댓글이 아니라 구조화된 finding으로 저장한다. 예를 들어 다음과 같은 형태다.

- file/path
- risk category
- confidence
- evidence
- suggested comment body

마지막 merge 단계에서만 finding을 합치고, 중복을 제거하고, 중요도 순으로 정렬한 뒤, 인라인 코멘트와 요약 코멘트를 최종 생성한다. 즉 병렬 shard review는 탐지 단계이고, 게시 단계는 마지막 한 번만 수행한다.

### 6. Graceful degradation

아주 큰 PR에서는 "정확도 100%"를 약속하는 대신, 실패율 감소와 시간 상한 제어를 목표로 해야 한다. 따라서 일정 임계치를 넘으면 summary 중심 모드로 전환한다.

- 작은 PR: 대부분의 변경을 세밀하게 shard review
- 큰 PR: 고위험 변경을 우선 깊게 보고, 나머지는 선택적으로 요약
- 초대형 PR: 인라인 코멘트 수를 제한하고 summary 중심으로 전환

중요한 점은 너무 큰 PR을 만났을 때 아무 결과도 못 남기고 실패하지 않는 것이다. degraded mode는 품질 저하를 감수하는 모드가 아니라, 실패 자체를 피하기 위한 안정성 장치다.

## 대형 PR 처리 원칙

대형 PR 대응에서 중요한 것은 "모든 파일을 다 읽었는가"보다 "제한된 시간과 비용 안에서 어디까지 신뢰할 수 있는 결과를 남길 수 있는가"다.

이 프로젝트는 다음 원칙을 따른다.

- 큰 PR에서도 리뷰 프로세스 자체가 중단되지 않아야 한다.
- 위험도가 높은 변경은 항상 우선 검토해야 한다.
- 관련 파일은 가능한 한 함께 검토하되, shard 하나가 지나치게 커지면 다시 분할해야 한다.
- 일부 shard가 실패하더라도 전체 결과는 summary 형태로라도 남겨야 한다.
- 결과는 인라인 코멘트 수를 제한해 소음보다 우선순위를 드러내야 한다.

이 원칙은 특히 GitHub의 PR 파일 조회 한계, diff position 계산 부담, 리뷰 API rate limit 같은 현실적 제약을 고려한 것이다.

## 정확도와 비용의 균형

대형 PR 리뷰는 정확도만 올리려고 하면 비용과 시간이 폭증하고, 비용만 줄이려고 하면 핵심 리스크를 놓치기 쉽다. 따라서 몇 가지 운영 원칙을 함께 둔다.

- blob SHA 또는 파일 해시 기준 캐시로 동일 파일 분석 재사용
- head SHA 기준 run dedupe로 중복 리뷰 방지
- 새 synchronize 이벤트가 오면 이전 run 취소
- 인라인 코멘트 개수 제한으로 secondary rate limit과 리뷰 소음 완화
- 전체 저장소를 다 읽기보다 localization 이후 집중 검토

이 방식의 장점은 "무조건 많은 문맥을 넣는 것"보다 "필요한 문맥을 더 정확하게 가져오는 것"에 있다. 전체를 한 번에 읽는 접근보다, 먼저 위치를 좁히고 그 주변을 깊게 보는 접근이 대형 PR에서 더 안정적이다.

## 왜 GitHub Actions만으로 끝내지 않는가

GitHub Actions는 트리거와 배포 연결에는 매우 적합하지만, 대형 PR의 큐잉, 취소, 캐시, 재시도, 병렬 shard 조정까지 모두 맡기기에는 제약이 있다. 또한 `@mention` 기반 수동 호출은 GitHub App 정체성이 있을 때 사용자 경험이 더 자연스럽다.

그래서 이 프로젝트는 GitHub Actions만으로 모든 문제를 해결하려고 하지 않는다. 현실적인 운영 구조는 보통 다음 조합에 가깝다.

- GitHub App: 멘션과 설치 권한, 저장소 단위 정체성
- Workflow: 저장소에 쉽게 부착되는 트리거 진입점
- External worker/service: 대형 PR 처리, 큐잉, 캐시, 병렬 리뷰, 결과 병합

즉 workflow는 진입점이고, 대형 리뷰 안정성은 외부 워커가 책임지는 구조가 더 유리하다.

## 참고 자료

아래 자료들은 이 프로젝트의 설계를 그대로 복사한 명세가 아니라, 설계 추론의 출발점으로 삼은 근거들이다.

### GitHub 공식 문서

- [Reusing workflows](https://docs.github.com/en/actions/using-workflows/reusing-workflows)
  - reusable workflow를 통해 여러 저장소에 동일한 리뷰 진입점을 붙일 수 있다는 점의 근거다.
- [Events that trigger workflows](https://docs.github.com/en/actions/reference/events-that-trigger-workflows)
  - `issue_comment`, `pull_request_review_comment`, `pull_request_target` 같은 이벤트를 어떻게 조합할지 판단할 때 참고한 문서다.
- [REST API endpoints for pull requests](https://docs.github.com/en/rest/reference/pulls)
  - PR 파일 목록 조회, diff 수집, 대형 PR에서의 파일 수 한계 같은 수집 전략의 근거다.
- [REST API endpoints for pull request reviews](https://docs.github.com/rest/pulls/reviews)
  - 인라인 리뷰 생성 방식과 리뷰 제출 시 secondary rate limit을 고려해야 한다는 점의 근거다.

### 연구 및 논문

- [Prompting and Fine-tuning Large Language Models for Automated Code Review Comment Generation (arXiv:2411.10129)](https://arxiv.org/abs/2411.10129)
  - 함수 호출 그래프와 코드 요약을 프롬프트에 추가했을 때 자동 코드 리뷰 성능이 개선될 수 있음을 보여준다. 이 프로젝트에서 graph-based grouping과 보조 요약을 검토하는 출발점이 된 자료다.
- [GraphCoder: Enhancing Repository-Level Code Completion via Code Context Graph-based Retrieval and Language Model (arXiv:2406.07003)](https://arxiv.org/abs/2406.07003)
  - coarse-to-fine retrieval과 graph 기반 localization이 정확도뿐 아니라 시간·공간 효율에도 도움을 줄 수 있음을 보여준다. 이 프로젝트에서 "전체를 통째로 넣기보다 먼저 좁히고, 그다음 깊게 본다"는 설계 원칙의 출발점이다.

## 정리

이 프로젝트는 코드 리뷰를 모델 한 번 호출로 끝내는 도구가 아니라, 대형 PR 환경에서 실패율을 낮추기 위한 파이프라인을 지향한다. 핵심은 전체 PR 단일 패스가 아니라, 위험도 기반 우선순위화, 그래프를 활용한 관련 파일 그룹화, shard 병렬 리뷰, 구조화 finding 병합, 그리고 너무 큰 PR에서도 실패하지 않는 degraded mode다.

정확도를 과장하지 않고, 실패를 줄이고, 비용과 시간을 통제하면서도 실제로 쓸 수 있는 리뷰를 남기는 것. 이 README에서 설명한 설계는 그 목적을 위한 출발점이다.
