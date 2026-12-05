FROM node:24.14.0-bookworm-slim@sha256:d8e448a56fc63242f70026718378bd4b00f8c82e78d20eefb199224a4d8e33d8 AS build-base
RUN apt-get update && apt-get install -y --no-install-recommends git python3 make g++ ca-certificates curl \
    && rm -rf /var/lib/apt/lists/*
RUN corepack enable && corepack prepare pnpm@10.33.2 --activate
WORKDIR /src
COPY . .
ENV ELECTRON_SKIP_BINARY_DOWNLOAD=1
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
ENV NODE_OPTIONS=--max-old-space-size=8192
# hoisted 安装在多个 esbuild 构建后的目录同步中出现临时目录丢失；
# 串行执行依赖构建及同步，避免并发改写嵌套目录，仍保留 prepare 与原生构建脚本。
RUN pnpm install --frozen-lockfile --child-concurrency=1
RUN pnpm typecheck && pnpm lint
# 依赖就绪即可运行的发行包契约与独立 Web/server 回归。
RUN node --test scripts/zcode-distribution.test.mjs scripts/test/dockerfile-install-contract.test.mjs
RUN node --import ./node_modules/tsx/dist/loader.mjs --test packages/server/test/web-push.test.ts packages/web/test/web-notifications-platform.test.ts packages/client/test/reconnectingChannelClient.test.ts packages/web/test/standalone/standalone-local-host.test.ts
RUN TSX_TSCONFIG_PATH=packages/ui/tsconfig.json node --import ./node_modules/tsx/dist/loader.mjs --test packages/ui/test/newTaskDraftMode.test.ts packages/ui/test/v4ReconnectHandshake.test.ts

# ci-deps 是给 CI 复用的依赖层边界：workflow 以 --target ci-deps 构建到这里，
# 在运行期只读挂载 .git（.dockerignore 排除了它）跑 architecture:check --changed，
# 复用同一份已安装依赖，避免在 runner 上再做一次全量 pnpm install。
FROM build-base AS ci-deps

# ci-browser 只服务于定向浏览器回归：在 ci-deps 之上补系统 Chromium 与中文字库。
# 刻意做成 ci-deps 的同级 stage（而非 build 的中间层），正式 build 仍从 ci-deps 出发，
# 不把浏览器依赖带进 build 与最终 runtime 镜像。
FROM ci-deps AS ci-browser
RUN apt-get update && apt-get install -y --no-install-recommends chromium fonts-noto-cjk \
    && rm -rf /var/lib/apt/lists/*
ENV CHROME_EXECUTABLE_PATH=/usr/bin/chromium
# 定向 Provider 详情反馈竞态回归（src 修复随源码进入本 stage）。
# 测试自身用 chromium.launch() 且未开 chromiumSandbox，Playwright 默认即 --no-sandbox，容器 root 可直接跑。
RUN node --test packages/ui/test/standalone/provider-feedback-race.test.mjs
# 系统主题回归：真实入口 HTML + store/applyTheme，在标准与 Firefox Nightly 161+ meta 规则下验证 system 跟随。
RUN node --test packages/ui/test/standalone/system-theme.test.mjs
# Browser Use 需经过真实服务协议与 Chromium，不能只检查二进制版本或插件是否存在。
RUN node scripts/verify-standalone-browser-use.mjs

FROM ci-deps AS build
# 镜像标签、运行时 ZCODE_APP_VERSION 与 server bundle 的 __ZCODE_VERSION__ 必须同源；
# 构建参数和仓库根 package.json 不一致时直接失败，避免部署出“标签 4.0.0、agent 0.18.0”的镜像。
ARG VERSION
RUN test "$VERSION" = "$(node -p "require('./package.json').version")"
RUN pnpm --filter @zcode/server... build
# shared is source-exported and has no build script; the distribution collector
# nevertheless requires its emitted files. Match the other runtime transpilation.
RUN pnpm exec tsc -p packages/shared/tsconfig.json --noCheck \
    && test -f packages/shared/dist/index.js
# Stage the official distribution layout for the runtime image.
RUN pnpm build:zcode --base-url https://github.com/uselessbug/ZCode/releases/download \
    && mkdir /runtime \
    && tar -xzf dist/zcode/releases/*/zcode-*.tar.gz -C /runtime
# CLI 内部跨包单测依赖 build:zcode 已产出的 @zcode/core 与 @zcode/dynamic-workflow 构建产物。
RUN pnpm --dir apps/zcode-cli exec vitest run packages/core/tests/workspace-isolation.test.ts packages/core/tests/runtime-memory.test.ts packages/bootstrap/tests/v4-native-attachments.test.ts packages/core/tests/prompt-attachments.test.ts packages/adapters/tests/browser.test.ts --pool=forks --maxWorkers=1
# 发行包端到端验收：直接用刚生成的 tar 跑一次 TUI/native/web 与内置资产检查（不调用模型）。
# 容器构建阶段无系统 Secret Service，仅为此一次性验收命令传入合成密钥，不写入镜像 ENV。
RUN ZCODE_CREDENTIAL_SECRET=ci-distribution-smoke-synthetic-secret-not-for-prod \
    node scripts/zcode-distribution-smoke.mjs "$(ls dist/zcode/releases/*/zcode-*.tar.gz)"

FROM node:24.14.0-bookworm-slim@sha256:d8e448a56fc63242f70026718378bd4b00f8c82e78d20eefb199224a4d8e33d8
ARG VERSION
ARG REVISION=unknown
# 产品版本必须由构建方显式传入（CI 取仓库根 package.json），不能默认成 dev；
# 该值同时写入镜像标签和运行时 ZCODE_APP_VERSION，官方 Start Plan 端点会校验它。
RUN test -n "$VERSION"
LABEL org.opencontainers.image.source="https://github.com/uselessbug/ZCode" \
      org.opencontainers.image.version=$VERSION \
      org.opencontainers.image.revision=$REVISION
RUN apt-get update && apt-get install -y --no-install-recommends \
    git openssh-client bash python3 python3-venv ca-certificates curl ripgrep \
    chromium fonts-noto-cjk unzip zip \
    && rm -rf /var/lib/apt/lists/*

# Install Docker CLI and Compose V2 from Docker's official Debian repository.
# The host Docker daemon is accessed through a mounted socket; do not install Docker Engine.
RUN set -eux; \
    install -m 0755 -d /etc/apt/keyrings; \
    curl -fsSL https://download.docker.com/linux/debian/gpg -o /etc/apt/keyrings/docker.asc; \
    chmod a+r /etc/apt/keyrings/docker.asc; \
    . /etc/os-release; \
    printf 'Types: deb\nURIs: https://download.docker.com/linux/debian\nSuites: %s\nComponents: stable\nArchitectures: %s\nSigned-By: /etc/apt/keyrings/docker.asc\n' \
      "$VERSION_CODENAME" "$(dpkg --print-architecture)" \
      > /etc/apt/sources.list.d/docker.sources; \
    apt-get update; \
    apt-get install -y --no-install-recommends docker-ce-cli docker-compose-plugin; \
    docker --version; \
    docker compose version; \
    rm -rf /var/lib/apt/lists/*
# Install the official latest stable GH CLI whenever release metadata changes.
# Remote ADD checks release metadata so this layer can refresh across builds.
ADD https://api.github.com/repos/cli/cli/releases/latest /tmp/gh-cli-release.json
RUN set -eu \
    && test "$(dpkg --print-architecture)" = arm64 \
    && GH_CLI_VERSION="$(python3 -c 'import json; print(json.load(open("/tmp/gh-cli-release.json"))["tag_name"].removeprefix("v"))')" \
    && curl --fail --location --retry 3 --connect-timeout 15 --max-time 180 --proto '=https' --tlsv1.2 \
        "https://github.com/cli/cli/releases/download/v${GH_CLI_VERSION}/gh_${GH_CLI_VERSION}_linux_arm64.tar.gz" \
        --output "/tmp/gh_${GH_CLI_VERSION}_linux_arm64.tar.gz" \
    && curl --fail --location --retry 3 --connect-timeout 15 --max-time 180 --proto '=https' --tlsv1.2 \
        "https://github.com/cli/cli/releases/download/v${GH_CLI_VERSION}/gh_${GH_CLI_VERSION}_checksums.txt" \
        --output /tmp/gh-cli-checksums.txt \
    && (cd /tmp && sha256sum --check --strict --ignore-missing gh-cli-checksums.txt) \
    && tar --extract --gzip --file "/tmp/gh_${GH_CLI_VERSION}_linux_arm64.tar.gz" --directory /usr/local/bin \
        --strip-components=2 --no-same-owner "gh_${GH_CLI_VERSION}_linux_arm64/bin/gh" \
    && chmod 0755 /usr/local/bin/gh \
    && rm "/tmp/gh_${GH_CLI_VERSION}_linux_arm64.tar.gz" /tmp/gh-cli-checksums.txt /tmp/gh-cli-release.json \
    && gh --version
RUN groupadd --gid 1001 agent && useradd --uid 1001 --gid 1001 --create-home --shell /bin/bash agent
COPY --from=build /runtime/zcode /app/zcode
RUN mkdir /workspace /artifacts && chown agent:agent /workspace /artifacts
USER 1001:1001
ENV HOME=/home/agent \
    ZCODE_SERVER_HOST=0.0.0.0 \
    ZCODE_SERVER_WORKSPACE=/workspace \
    ZCODE_WEB_STATIC_ROOT=/app/zcode/web \
    ZCODE_AGENT_SERVER_COMMAND=/usr/local/bin/node \
    ZCODE_AGENT_SERVER_ARGS_JSON='["/app/zcode/agent/zcode.cjs","app-server","--stdio"]' \
    ZCODE_ENV=production \
    ZCODE_APP_VERSION=${VERSION} \
    ZCODE_BUILD_COMMIT_ID=${REVISION} \
    PORT=3030
WORKDIR /workspace
EXPOSE 3030
ENTRYPOINT ["node", "/app/zcode/server/entry-http.js"]
