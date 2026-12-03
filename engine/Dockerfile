FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1

WORKDIR /srv/engine

COPY requirements.txt requirements-dev.txt ./
ARG INSTALL_DEV=false
RUN pip install -r requirements.txt \
    && if [ "$INSTALL_DEV" = "true" ]; then pip install -r requirements-dev.txt; fi

COPY . .

RUN useradd --create-home app && mkdir -p /data/uploads /data/reports && chown -R app /data
USER app

EXPOSE 5000
# One gunicorn worker per container (Socket.IO needs sticky sessions); scale with more containers.
CMD ["gunicorn", "-k", "gthread", "-w", "1", "--threads", "50", "-b", "0.0.0.0:5000", "wsgi:app"]
