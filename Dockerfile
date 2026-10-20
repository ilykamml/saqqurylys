FROM node:24-bookworm-slim AS runtime
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates poppler-utils tesseract-ocr tesseract-ocr-rus tesseract-ocr-kaz tesseract-ocr-eng python3 python3-venv \
    && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci
# Install one local PDF engine and its system libraries; the runtime node user must not download browsers.
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/playwright
RUN npx playwright install --with-deps chromium \
    && chmod -R a+rX /opt/playwright \
    && rm -rf /var/lib/apt/lists/*
COPY packages/images/requirements.txt /tmp/saq-image-requirements.txt
RUN python3 -m venv /app/.eve/images-venv \
    && /app/.eve/images-venv/bin/python -m pip install --no-cache-dir -r /tmp/saq-image-requirements.txt
COPY packages/connectors/requirements.txt /tmp/saq-html-requirements.txt
RUN python3 -m venv /app/.eve/html-venv \
    && /app/.eve/html-venv/bin/python -m pip install --no-cache-dir -r /tmp/saq-html-requirements.txt \
    && /app/.eve/html-venv/bin/python -m pip check
COPY packages/pdf-signature/requirements.txt /tmp/saq-pdf-signature-requirements.txt
RUN python3 -m venv /app/.eve/pdf-signature-venv \
    && /app/.eve/pdf-signature-venv/bin/python -m pip install --no-cache-dir -r /tmp/saq-pdf-signature-requirements.txt \
    && /app/.eve/pdf-signature-venv/bin/python -m pip check
COPY tsconfig.json ./
COPY apps ./apps
COPY packages ./packages
COPY scripts ./scripts
RUN npm run build
RUN npm run analysis:eve -- build
RUN mkdir -p /app/storage /app/.eve/codex-proxy /app/apps/analysis/eve/.eve/.workflow-data \
    && chown -R node:node /app
RUN apt-get update \
    && apt-get install -y --no-install-recommends tini \
    && rm -rf /var/lib/apt/lists/*
USER node
EXPOSE 3000
ENTRYPOINT ["/usr/bin/tini", "-g", "--", "/bin/sh", "/app/scripts/container-entrypoint.sh"]
CMD ["npm", "run", "start", "--", "--hostname", "0.0.0.0"]
