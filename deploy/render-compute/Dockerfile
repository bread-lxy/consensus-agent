FROM python:3.12-slim@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016 AS base

FROM base AS nsjail
RUN apt-get update && apt-get install -y --no-install-recommends \
    autoconf bison flex g++ git libprotobuf-dev libnl-route-3-dev \
    libtool make pkg-config protobuf-compiler ca-certificates
RUN git clone https://github.com/google/nsjail.git /src && cd /src \
    && git checkout ec259a3edb34c3b138fbad859c09e0e70259ff8b \
    && git submodule update --init --recursive && make -j2

FROM base AS python
ENV PYTHONDONTWRITEBYTECODE=1 PIP_DISABLE_PIP_VERSION_CHECK=1
COPY deploy/render-compute/python-requirements.txt /python-requirements.txt
RUN pip install --no-cache-dir -r /python-requirements.txt \
    && mkdir -p /work/input /work/output /tmp /dev /proc \
    && find / -xdev -type f -perm /6000 -exec chmod a-s {} + \
    && find / -xdev -type d -perm /022 -exec chmod go-w {} +

FROM base AS service
ARG RELEASE_SHA
LABEL org.opencontainers.image.source="https://github.com/bread-lxy/consensus-agent"
LABEL org.opencontainers.image.revision="${RELEASE_SHA}"
RUN apt-get update && apt-get install -y --no-install-recommends \
    libprotobuf-dev libnl-route-3-200 ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY --from=nsjail /src/nsjail /usr/local/bin/nsjail
COPY --from=nsjail /src/LICENSE /licenses/nsjail.LICENSE
COPY --from=nsjail /src/kafel/LICENSE /licenses/kafel.LICENSE
COPY --from=python / /sandbox/
COPY deploy/render-compute/requirements.txt /runner/requirements.txt
RUN pip install --no-cache-dir -r /runner/requirements.txt \
    && mknod -m 666 /sandbox/dev/null c 1 3 \
    && mknod -m 666 /sandbox/dev/zero c 1 5 \
    && mknod -m 666 /sandbox/dev/urandom c 1 9
COPY deploy/render-compute/ /runner/
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 CONSENSUS_COMPUTE_RELEASE=${RELEASE_SHA}
WORKDIR /runner
CMD ["python", "server.py"]
