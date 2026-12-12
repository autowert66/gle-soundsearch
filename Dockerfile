FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt yt-dlp

COPY soundsearch.py web.py ./
COPY web ./web

RUN useradd --create-home --uid 10001 app
USER app

EXPOSE 8790

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s \
    CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8790/', timeout=2)"

CMD ["python", "web.py", "--host", "0.0.0.0", "--port", "8790"]
