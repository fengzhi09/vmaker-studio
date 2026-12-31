# vmaker v5 工作台 Docker 镜像（纯 Three.js 统一 3D 管线 + Chromium + FFmpeg，跨 ARM64/x86_64 零 Godot/Blender 依赖）
FROM node:24-bookworm-slim AS builder

WORKDIR /app
RUN corepack enable

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json ./
COPY packages/shared/package.json ./packages/shared/
COPY apps/web/package.json ./apps/web/
COPY apps/server/package.json ./apps/server/
COPY apps/relay/package.json ./apps/relay/

ARG NPM_REGISTRY=https://registry.npmmirror.com
RUN pnpm config set registry "$NPM_REGISTRY" && pnpm install --frozen-lockfile

COPY packages/shared ./packages/shared
COPY engines ./engines
COPY apps/web ./apps/web
COPY apps/server ./apps/server

RUN pnpm build

FROM node:24-bookworm-slim AS runtime

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
       ffmpeg chromium fonts-wqy-zenhei ca-certificates curl \
    && rm -rf /var/lib/apt/lists/*

RUN SCULTA_ARCH=$(uname -m) \
    && curl -fsSL --retry 2 "https://github.com/wrong-nebula/sculta/releases/download/v0.5.1/sculta-linux-${SCULTA_ARCH}-musl.tar.gz" \
       | tar -xz -C /usr/local/bin/ \
    && chmod +x /usr/local/bin/sculta /usr/local/bin/sculta-mcp \
    && /usr/local/bin/sculta --version

# Python 3.11 视觉/人脸/几何运行时：独立 venv，pip 依赖与 Debian 系统包隔离，避免 opencv/numpy 冲突。
# apt 层与 pip 层分离，保留上方基础运行层缓存；依赖集合在 linux/arm64 与 x86_64 均提供 cp311 manylinux wheel。
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
       python3 python3-venv libgl1 libglib2.0-0 libsm6 libxext6 libxrender1 libgomp1 libasound2 \
    && rm -rf /var/lib/apt/lists/*

ARG PIP_INDEX_URL=https://pypi.org/simple
RUN python3 -m venv /opt/venv \
    && /opt/venv/bin/pip install --no-cache-dir --index-url "$PIP_INDEX_URL" \
       mediapipe==0.10.18 \
       numpy==1.26.4 \
       scipy==1.14.1 \
       jax==0.4.30 \
       jaxlib==0.4.30 \
       ml-dtypes==0.4.1 \
       opencv-contrib-python==4.11.0.86 \
       pillow==10.4.0 \
       matplotlib==3.9.4 \
       contourpy==1.3.1 \
       kiwisolver==1.4.7 \
       fonttools==4.55.3 \
       python-dateutil==2.9.0.post0 \
       pyparsing==3.2.0 \
       cycler==0.12.1 \
       packaging==24.2 \
       six==1.17.0 \
       opt-einsum==3.4.0 \
       cffi==1.17.1 \
       pycparser==2.22 \
       protobuf==4.25.8 \
       flatbuffers==24.12.23 \
       sentencepiece==0.2.0 \
       sounddevice==0.5.1 \
       absl-py==2.1.0 \
       attrs==24.2.0 \
    && /opt/venv/bin/python -c "import cv2, scipy, scipy.spatial.transform; from PIL import Image; import mediapipe as mp; assert mp.solutions.face_mesh.FaceMesh; print('python ok', mp.__version__, cv2.__version__)"

ENV PATH=/opt/venv/bin:$PATH \
    NODE_ENV=production \
    VMAKER_V5_HOST=0.0.0.0 \
    VMAKER_V5_PORT=5388 \
    VMAKER_V5_HOME=/var/lib/vmaker-v5 \
    VMAKER_CHROME=/usr/bin/chromium \
    VMAKER_RELAY_URL=http://127.0.0.1:5391

WORKDIR /app

COPY LICENSE ./
COPY --from=builder /app/package.json /app/pnpm-workspace.yaml ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/packages/shared ./packages/shared
COPY --from=builder /app/engines ./engines
COPY --from=builder /app/apps/server ./apps/server
COPY --from=builder /app/apps/web/node_modules ./apps/web/node_modules
COPY --from=builder /app/apps/web/dist ./apps/web/dist
COPY --from=builder /app/apps/web/public ./apps/web/public
COPY --from=builder /app/apps/web/models3d.js /app/apps/web/model-renderer.js /app/apps/web/package.json ./apps/web/
COPY doc/llms.txt ./doc/llms.txt

RUN mkdir -p "$VMAKER_V5_HOME" \
    && chown -R node:node "$VMAKER_V5_HOME" \
    && chmod -R a+rX /app/apps/server/demo-assets

USER node

VOLUME ["/var/lib/vmaker-v5"]
EXPOSE 5388

HEALTHCHECK --interval=20s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.VMAKER_V5_PORT || 5388) + '/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "--import", "tsx", "apps/server/src/index.ts"]
