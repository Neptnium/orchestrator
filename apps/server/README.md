# @app/server

NestJS API server. Serves the REST API under `/api`, session event streams over
SSE, the runner WebSocket endpoint, and the built web SPA. Talks to Postgres
(source of truth, pg-boss jobs) and to Docker through the socket proxy.

See the repository `ARCHITECTURE.md` for the big picture.
