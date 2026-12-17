FROM node:22-bookworm-slim AS node
FROM python:3.12-slim-bookworm
COPY --from=node /usr/local/bin/node /usr/local/bin/node
RUN apt-get update && apt-get install -y --no-install-recommends git poppler-utils fonts-dejavu-core \
    && rm -rf /var/lib/apt/lists/* \
    && pip install --no-cache-dir matplotlib==3.10.7 pillow==11.3.0 \
    && MPLCONFIGDIR=/opt/mpl-cache python -c "import matplotlib.pyplot as plt;plt.figure()"
ENV MPLBACKEND=Agg MPLCONFIGDIR=/tmp/mpl HOME=/tmp PYTHONDONTWRITEBYTECODE=1 OPENBLAS_NUM_THREADS=1
USER 65534:65534
WORKDIR /work
CMD ["sleep","1200"]
