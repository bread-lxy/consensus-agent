FROM python:3.12-slim
RUN apt-get update && apt-get install -y --no-install-recommends util-linux && rm -rf /var/lib/apt/lists/*
WORKDIR /probe
COPY experiments/cloud-runner-probe/probe.py ./probe.py
CMD ["python", "probe.py"]
