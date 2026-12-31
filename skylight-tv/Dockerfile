ARG BUILD_FROM=python:3.12-slim
FROM ${BUILD_FROM}

RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY app/ /app/
COPY binaries/ /app/binaries/

# keep only the binary matching the build architecture
RUN ARCH=$(uname -m) \
    && case "$ARCH" in \
         x86_64) KEPT=raop_send-x86_64 ;; \
         aarch64) KEPT=raop_send-aarch64 ;; \
         *) echo "unsupported arch $ARCH" && exit 1 ;; \
       esac \
    && mv /app/binaries/$KEPT /app/binaries/raop_send \
    && rm -f /app/binaries/raop_send-x86_64 /app/binaries/raop_send-aarch64 \
    && chmod +x /app/binaries/raop_send

ENV PYTHONUNBUFFERED=1
CMD ["python3", "/app/daemon.py"]