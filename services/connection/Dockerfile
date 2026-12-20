# The same image Lambda runs, with the Runtime Interface Emulator, so it also runs locally:
#   docker build -t fogmode-connection . && docker run -p 9000:8080 fogmode-connection
FROM public.ecr.aws/lambda/python:3.12
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt
COPY policy.py feed.py watcher.py api.py ./
CMD ["api.handler"]
