# `@inhuman.tools/env-capability-harness-plugin-storage`

Host-sealed Arrival `EnvCapability` (`harness/plugin-storage`) giving Harness plugins and bots database-backed storage without exposing SQL, DDL, or cross-tenant identifiers:

- Contextual JSON key-value verbs (`storage/session/{read,write,delete,list}`, `storage/project/{read,write,delete,list}`, `storage/global/{read,write,delete,list}`).
- Cited project memory verbs (`storage/memory/{toc,find,read,commit,read-commit}`) supporting hybrid lexical + vector RRF + 1-hop link expansion.
