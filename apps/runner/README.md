# @app/runner

The main process of every sandbox container. Dials out to the server over
WebSocket with a per-sandbox token, drives an `AgentDriver`, numbers and
buffers events on the sandbox volume, and resends unacknowledged events after
a reconnect.
