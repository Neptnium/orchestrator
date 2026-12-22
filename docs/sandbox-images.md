# Project sandbox images

Open **Project settings → General → Sandbox image**. The server default
uses the installation's normal image for the selected agent. An image or
Dockerfile selection applies to every new session in that project. Existing
sessions keep the image they started with.

## Use a registry image

The administrator lists the registries under **Settings → Sandboxes →
Project images**: exact registry hosts, including the port when required.
For example, `registry.example.com`, `registry.example.net:5000` and
`docker.io` allow those three registries. Docker Hub names use `docker.io`. An empty list disables
custom registry pulls.

Build and publish the image from the same official sandbox base installed on
the Docker host. Use the agents base from `ORCH_SANDBOX_AGENTS_IMAGE` if
sessions use Claude Code or Codex. The resulting image must keep the official
runner's entrypoint and default user. Choose **Registry image** and enter
its reference, such as `registry.example.com/team/tools:v1`. A digest
reference pins the registry content across launches.

For a private registry, save the reference first, then open **Registry login**.
Enter a username and a pull-only password or token. The server encrypts the
login using `ORCH_ENVIRONMENT_KEY` and sends it to Docker only for that
project's pulls from the selected registry. **Clear login** enables anonymous
pulls again. With `ORCH_ENVIRONMENT_PREVIOUS_KEYS`, a login is re-encrypted
under the current key the next time it is used. Keep the former key until
each saved login has been used or replaced.

At startup the server pulls the reference, checks its layer ancestry and
runner configuration, and checks for the runner file before Docker starts the
container. If the official base changes, rebuild and publish the custom
image from the new base. The session shows the reason for a rejected image.
Docker has two minutes to pull an image. If the limit is reached, the
session reports a pull timeout.
Only use images from publishers you trust to run code in your project's
sandbox.

## Build a repository Dockerfile

Turn on Dockerfile builds under **Settings → Sandboxes → Project images** to
allow administrators to select **Repository Dockerfile** for their projects. Enable it for repositories
you trust to run build steps on the Docker host. The server reads the
Dockerfile and its context from the project's default branch over HTTPS.
Private repositories use a configured source control connection with fetch
access. Repository hosts must resolve to a public address.

This Dockerfile uses the default base tag for the fake driver.

```dockerfile
FROM orch-sandbox:local
USER root
RUN apt-get update && apt-get install -y --no-install-recommends jq
USER agent
```

Use the configured base tag for the agent the project runs. A Dockerfile
uses one stage, starts with the local official base, and supports `RUN`,
local `COPY`, `USER`, `WORKDIR`, `ENV`, `ARG`, and `LABEL`. Use a registry
image for builds that need additional stages or BuildKit features.

Docker receives the committed repository files as a Git archive, up to 64 MiB.
Use Git's `export-ignore` attribute to exclude files from the build context.
The build receives no project environment values or registry logins. Its
`RUN` instructions have the Docker daemon's default build network.

The server reuses the built image when the same project starts with the
same context, Dockerfile path and official base image. Docker also caches
unchanged build steps. Open **Info → Session → Sandbox build log** to see
the result and the last 16,384 characters of retained build output. Docker
has three minutes to build the image after the repository context is ready.
If the limit is reached, the session and build log report the timeout. For
builds that need longer, publish a prebuilt registry image.
