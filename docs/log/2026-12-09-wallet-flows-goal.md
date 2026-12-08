# 2026-12-09 — wallet flows goal

## User requests (verbatim, Turkish)
- /goal: "şu dediklerimi kaydet bu uygulama için UI/UX geliştirmeleri ve varolan skilleri mcp'leri kullanabilirsin.
  ayrıca tron için de mcp'leri kullanabilirsin. amacımız verimli hızlı ve olası bütün cüzdan flow'larını ekstraları
  ile beraber geliştir. misal (anomalik tx tespiti (parametreler sende), optimizasyon önerileri, gelen tx'ında
  yakılan fee'ler vs. vs., key migration'lar, pqc standartları vs. vs. sabah aksam calis bakalım durmak yok."
- "paralel geliştirmelere izin ver, önce kararlar çıkarılsın sonra iş yapılsın, bir iş yapılırken diğeri
  bloklanmasın, araştırma vs. için interneti kullan. her konuşmayı bir git history'de tut en mantıklısı bu falan
  gibi kendi kendini de iyi handle et yani"
- "sonnetlere falan yaptır yani"

## Decisions
- Roadmap and per-workstream decisions: `docs/decisions/0001-wallet-flows-roadmap.md`.
- Parallel work: W2 / W3 / W4 run as Sonnet agents in separate git worktrees; the coordinator (this session) does
  W1 and merges.
- Conversation history is kept in `docs/log/` (this file), one file per session/topic.

## Outcome
(updated as workstreams merge)
