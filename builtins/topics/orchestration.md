---
id: orchestration
order: 4
title: "Recursive Delegation, Context Handoff & Graph Queries"
summary: "Multi-level trees, DAG dependencies, reference-first ContextBundle, reports, and SSE wait."
relatedFamilies: ["agent", "assignment", "graph"]
relatedSkills: ["ramulus-orchestration"]
---

# Orchestration & Graph Queries

- Pass compact `ContextBundle` objects with file/diff/report references instead of copying full transcripts across recursive levels.
- Use `ramulus agent wait <ids...> --mode any|all --until settled|attention --timeout 300s --json` instead of polling loops. Timeout (exit 5) never cancels running work.
- Inspect live topology via `ramulus graph tree|dag|lineage|impact` and collect structured outcomes via `ramulus agent reports`.
- Suite packages (`orchestration.yaml`) encode reusable orchestration patterns (e.g. `parallel-fanout`, `pipeline`, `spec-driven`, `council`).
