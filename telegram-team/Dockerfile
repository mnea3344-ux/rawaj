FROM python:3.12-slim
WORKDIR /app
RUN useradd --create-home --shell /usr/sbin/nologin appuser
COPY --chown=appuser:appuser bots.py .
USER appuser
# المفاتيح تمرر بمتغيرات بيئة وقت التشغيل، لا توجد في الصورة أبداً
CMD ["python", "bots.py"]
