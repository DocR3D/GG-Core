## Résumé simple (pour le relecteur)
<!-- Explique en 2-3 phrases ce que fait cette PR et pourquoi, sans jargon inutile. -->

## Fichiers et zones touchés
- [ ] Backend (`backend/`)
- [ ] Agent Go (`agent/`)
- [ ] Base de données (`backend/prisma/schema.prisma`)
- [ ] API REST / WebSocket (impacte `GGCoreFront`)
- [ ] Documentation uniquement

## Vérifications effectuées avant la PR
- [ ] `make check` ou `npm run typecheck && npm run lint && npm test` (backend)
- [ ] `make test-db` (obligatoire si le schéma Prisma / la persistance change)
- [ ] `make e2e-tournament` (obligatoire si la gestion de tournoi change)
- [ ] `make test-go` (obligatoire si `agent/` change)
- [ ] Aucun contournement ajouté (`eslint-disable`, `any`, `UPDATE_GOLDEN=1`, ou modification de `.github/`)
