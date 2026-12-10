FROM python:3.12-slim
ENV PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1 PIP_DISABLE_PIP_VERSION_CHECK=1
RUN useradd -r -u 10002 agent
WORKDIR /app
COPY requirements.txt .
RUN pip install -r requirements.txt
COPY meet_bot.py test_meet_bot.py ./
USER agent
EXPOSE 8096
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD python -c "import urllib.request,sys; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:8096/healthz',timeout=4).status==200 else 1)"
CMD ["python", "meet_bot.py"]
