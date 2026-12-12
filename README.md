# tesla-trends
테슬라 차량 브라우저용 미국 실시간 트렌드 디스플레이. https://badshouter-design.github.io/tesla-trends/

- main: 소스 (index.html, collector/collect.mjs, .github/workflows/collect.yml)
- gh-pages: 15분마다 Actions가 단일 orphan 커밋으로 강제 푸시하는 배포 브랜치 (trends.json, snapshots/, period/). Pages는 이 브랜치를 서빙.
- 일별 집계 snapshots/YYYY-MM-DD.json 은 365일 보관 후 삭제.

소스: Google Trends, X(trends24; 맥미니 launchd → x-data 브랜치), Wikipedia 조회수 TOP, Reddit(맥미니 OAuth 필요, 선택), YouTube 인기(Actions 시크릿 YT_API_KEY, 선택), Hacker News, Google News.
