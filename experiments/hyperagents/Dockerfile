FROM python:3.12-slim@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_DISABLE_PIP_VERSION_CHECK=1 HOME=/tmp PYTHONPATH=/candidate:/upstream:/adapter
RUN apt-get update && apt-get install -y --no-install-recommends git bash ca-certificates && rm -rf /var/lib/apt/lists/*
COPY requirements.txt requirements.lock /adapter/
RUN pip install --no-cache-dir -r /adapter/requirements.lock
COPY --from=upstream /agent /upstream/agent
COPY --from=upstream /utils /upstream/utils
COPY --from=upstream /domains /upstream/domains
COPY --from=upstream /task_agent.py /upstream/task_agent.py
COPY --from=upstream /meta_agent.py /upstream/meta_agent.py
COPY --from=upstream /LICENSE.md /upstream/LICENSE.md
COPY worker.py upstream-manifest.json /adapter/
WORKDIR /candidate
USER 65532:65532
ENTRYPOINT ["python", "/adapter/worker.py"]
